// q1025-c22 (fd-deleteaudit-1025.md section 7.3 row c22, SIMPLIFY-AUDIT-1024 row 5): the cut's named witness. An owner turn with a
// connector is served from a pooled engine with no cold start; a room / outside audience keeps the relay and its single-use engine.
// Real ACP core, real relay, real fake-ACP processes counted by FAKE_ACP_SPAWN_LOG (the warm-acp-retire-1022.test.ts harness).
// C22-W1 and C22-W5h are RED on v6b 210d955c29 (two spawns: `!mounted` at core.ts:7107 retires the engine; the engine is handed a
// relay shim). The build (designs/C22-OWNER-PASS-THROUGH-1025.md phase 1, core.ts ownerConnectorPassThrough) turns them GREEN.
import { fileURLToPath as fixtureFilePath } from "node:url";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { chatMcpChildEnv } from "../chat-mcp-client.ts";
import { createAcpDriver, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";

const IDLE_MCP = fixtureFilePath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const SESSION = "fake-acp-session";
const SUPPORT: AcpSupport = {
  driverKind: "poolTest",
  fluxReach: () => "elsewhere" as const,
  displayName: "Pool Test",
  asksBeforeReads: true,
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-pool",
  nativeSource: "pool.acp",
  loginNote: "never reached",
  spawnArgs: (_config, turn) => ["agent", ...(turn.model ? ["-m", turn.model] : []), "stdio"],
  pickAuthMethod: (methods) => methods[0]?.id ?? null,
  authFailure: "continue",
  isAuthenticated: () => true,
  mcpReadyNotification: "_fuigo/mcp_initialized",
  pooledSessions: true,
  // fixture setting: the fake engine stands in for an engine proven by C22-W5(i); no production engine sets it yet
  mcpEntryEnvOnly: true,
};
const Driver = createAcpDriver(SUPPORT);
// the same engine on a Flux host (a kind that carries Flux headers): Murage puts Flux env on the engine, so the owner's connector must stay on the relay (design s3)
const FluxDriver = createAcpDriver({ ...SUPPORT, driverKind: "qwenAgent", fluxReach: () => "flux" as const, applyFluxMemory: (env) => { env.C22_FLUX_APPLIED = "1"; } });
// an engine whose host is not known (no fluxReach = "unknown"): Murage gives it Flux env late (core.ts finalFluxReach)
const UnknownHostDriver = createAcpDriver({ ...SUPPORT, driverKind: "qwenAgent", fluxReach: undefined, applyFluxMemory: (env) => { env.C22_FLUX_APPLIED = "1"; } });
// a bring-your-own ACP command whose host is not known and no Murage Flux key: the late Flux branch is skipped (core.ts
// customWithoutFlux), so only the early reach gate keeps its connector on the relay
const CustomUnknownDriver = createAcpDriver({ ...SUPPORT, driverKind: "customAcp", fluxReach: undefined });
// the same engine as a kind that takes an OpenAI provider route (shared/provider-engine.ts), host known not Flux
const RouteDriver = createAcpDriver({ ...SUPPORT, driverKind: "qwenAgent" });
// an engine whose host reads not Flux when the connector leaves the relay, but Flux in the env the engine is finally given
// (finishTurnEnv, core.ts finalFluxReach): the late Flux branch must put the connector back on the relay
const LateFluxDriver = createAcpDriver({ ...SUPPORT, driverKind: "qwenAgent", fluxReach: (env) => env.C22_LATE_HOST === "flux" ? "flux" as const : "elsewhere" as const,
  finishTurnEnv: (env) => { env.C22_LATE_HOST = "flux"; }, applyFluxMemory: (env) => { env.C22_FLUX_APPLIED = "1"; } });
const ROUTE = { connectionId: "fixture", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "synthetic-unused-key", model: "fixture", revision: "1" } as const;
const zombie = (pid: number) => {
  try { return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { windowsHide: true, encoding: "utf8" }).trim().startsWith("Z"); }
  catch { try { process.kill(pid, 0); return false; } catch { return true; } }
};
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  return !zombie(pid);
};
async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(process.platform === "win32")("c22 owner connector turns pass through (fake ACP CLI, real relay)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;
  let scratch: string;
  let spawnLog: string;
  let infoLines: string[] = [];
  let infoSpy: ReturnType<typeof vi.spyOn> | undefined;
  const spawns = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map(Number) : []);
  /** One line per start of the connector process (fake-idle-mcp.mjs:7): proves the connector was really mounted, not dropped. */
  const connectorStarts = () => (existsSync(join(scratch, "connector.jsonl")) ? readFileSync(join(scratch, "connector.jsonl"), "utf8").split("\n").filter(Boolean).length : 0);
  const dispatchLines = () => infoLines.filter((line) => line.startsWith("acp dispatch thread=t-c22"));
  /** The owner's own connector (Settings > Connectors): a command server, mounted as `custom`. */
  const connectorEnv = (revision = "1") => ({ FIXTURE_REVISION_RECEIPT: join(scratch, "connector.jsonl"), FIXTURE_REVISION: revision });
  const connector = (revision = "1"): NonNullable<SendTurnInput["integrations"]> => ({
    custom: { notes: { command: process.execPath, args: [IDLE_MCP], env: connectorEnv(revision) } },
  });
  /** The servers the engine was handed at its newest session/new (fake-acp-cli.ts FAKE_ACP_DUMP `.mcp.json`). */
  const handed = () => JSON.parse(readFileSync(`${join(scratch, "dump.json")}.mcp.json`, "utf8")) as Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
  const revisions = () => (existsSync(join(scratch, "connector.jsonl")) ? readFileSync(join(scratch, "connector.jsonl"), "utf8").split("\n").filter(Boolean).map(line => (JSON.parse(line) as { revision?: string }).revision) : []);
  const create = async (driver = Driver, fullAuto = false) => {
    // an engine-side variable the relay never gives a connector (stands in for the owner's captured shell env)
    instance = await driver.create({ instanceId: "c22-owner-pool", displayName: "C22 Pool", environment: { C22_ENGINE_ONLY: "engine-side" }, enabled: true, config: { cli: FAKE_CLI, fullAuto } });
    recorder = recordEvents(instance.adapter);
  };
  const turn = async ({ threadId = "t-c22", ...input }: Omit<SendTurnInput, "threadId" | "cwd"> & { threadId?: string }) => {
    // every row is a host-power owner turn (server/harness/power-owner-adapter.ts:40), the design's pass-through precondition, so
    // the rows differ only by warmIdentity: the owner fact the cut keys on
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, hostPowerOwnerTurn: true, ...input });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    await instance!.adapter.awaitTurnTeardown?.(threadId, turnId);
    return done as Extract<RuntimeEvent, { type: "turn.completed" }>;
  };
  const owner = { botId: "bot-c22", audience: "owner" as const, decidedOwner: true };
  const room = { botId: "bot-c22", audience: "non-owner" as const };
  // index.ts:24793 stamps audience "owner" with decidedOwner false for an owner not yet decided: not the owner's pass-through.
  const undecided = { botId: "bot-c22", audience: "owner" as const, decidedOwner: false };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-c22-"));
    spawnLog = join(scratch, "spawns.log");
    process.env.FAKE_ACP_SPAWN_LOG = spawnLog;
    process.env.FAKE_ACP_MCP_READY = "1";
    process.env.MURAGE_ACP_POOL = "1";
    // the fake engine starts every server it is handed, as a real engine does (fake-acp-cli.ts FAKE_ACP_MCP_CONNECT): on v6b that is
    // the relay shim; after the build it is the pass-through connector itself, so the connector-start row stays meaningful
    process.env.FAKE_ACP_MCP_CONNECT = "1";
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    infoLines = [];
    infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
  });
  afterEach(async () => {
    for (const name of ["FAKE_ACP_SPAWN_LOG", "FAKE_ACP_MCP_READY", "MURAGE_ACP_POOL", "FAKE_ACP_MCP_CONNECT", "FAKE_ACP_DUMP", "FAKE_ACP_MCP_READY_AFTER_LIST", "MURAGE_MCP_RECOVERY_MS", "FAKE_ACP_MCP_NO_REAP", "MURAGE_ACP_CROSS_THREAD_SPARE", "FAKE_ACP_NAMED_UPDATES", "FAKE_ACP_REQUEST_GATE"]) delete process.env[name];
    infoSpy?.mockRestore();
    recorder?.stop();
    const pids = spawns();
    await instance?.dispose();
    instance = undefined;
    await until(() => pids.every((pid) => !alive(pid)), "every engine process to exit");
    resetAcpMcpReadinessForTests();
    await removeTempDir(scratch);
  });

  // C22-W1 (the cut's named witness): the owner's second connector turn takes the parked engine; no cold start.
  it("C22-W1 an owner turn with a connector is served from the pooled engine (one spawn for two turns)", async () => {
    process.env.FAKE_ACP_MCP_READY_AFTER_LIST = "1";
    await create();
    const first = await turn({ text: "one", integrations: connector(), warmIdentity: owner });
    const second = await turn({ text: "two", integrations: connector(), warmIdentity: owner, resumeCursor: SESSION });
    expect([first.ok, second.ok]).toEqual([true, true]);
    // the connector really ran (DROP: a build that pools the turn by leaving the connector out stays RED here)
    await until(() => connectorStarts() >= 1, "the connector to start");
    expect(connectorStarts()).toBeGreaterThanOrEqual(1);
    // C22-W1-SPAWNS
    expect(spawns(), `dispatch: ${JSON.stringify(dispatchLines())}`).toHaveLength(1);
  });

  // C22-W5h (design s3 step 1): the engine is handed the connector itself (its own command, no relay shim) with only the relay's
  // allowlisted child env over the entry's env, exactly (what the engine does with its own env is C22-W5(i), on a real binary).
  it("C22-W5h the owner's connector is handed to the engine as itself, with only the allowlisted entry env", async () => {
    await create();
    const done = await turn({ text: "one", integrations: connector(), warmIdentity: owner });
    expect(done.ok).toBe(true);
    const entry = handed().find((server) => server.name === "notes");
    expect(entry && { command: entry.command, args: entry.args }).toEqual({ command: process.execPath, args: [IDLE_MCP] });
    expect(Object.fromEntries(entry!.env.map(({ name, value }) => [name, value]))).toEqual(chatMcpChildEnv(connectorEnv()));
  });

  // C22-W4 (design s3 step 2): the process contract holds the audience and the connector set, so a pass-through engine is never
  // taken by a turn of another audience, nor by the owner with a changed connector (which starts its new revision).
  it("C22-W4a a changed connector set starts a new engine that runs the new connector", async () => {
    await create();
    await turn({ text: "one", integrations: connector("1"), warmIdentity: owner });
    const second = await turn({ text: "two", integrations: connector("2"), warmIdentity: owner, resumeCursor: SESSION });
    expect(second.ok).toBe(true);
    expect(new Set(spawns()).size).toBe(2);
    // DROP: the new engine really runs the new connector (its start line lands after the turn, so wait for it)
    await until(() => revisions().includes("2"), "the changed connector to start").catch(() => undefined);
    expect(revisions()).toContain("2");
  });
  it("C22-W4b a non-owner turn on the same thread never takes the owner's pass-through engine", async () => {
    await create();
    await turn({ text: "one", integrations: connector(), warmIdentity: owner });
    const second = await turn({ text: "two", warmIdentity: room, resumeCursor: SESSION });
    expect(second.ok).toBe(true);
    expect(new Set(spawns()).size).toBe(2);
  });

  // C22-W2 (P4): Stop on an owner pass-through turn still ends the connector process the turn started (engine tree). The engine
  // dies without stopping its servers (FAKE_ACP_MCP_NO_REAP) and the connector outlives its transport (FIXTURE_OUTLIVE_TRANSPORT),
  // so only Murage's process-group stop of the engine (procs.ts stopOwnedCli) can end it; a connector outside that tree stays RED.
  it("C22-W2 Stop on an owner connector turn ends the connector process", async () => {
    process.env.FAKE_ACP_MODE = "hang";
    process.env.FAKE_ACP_MCP_NO_REAP = "1";
    let pid = 0;
    try {
      await create();
      const integrations = connector();
      integrations.custom!.notes!.env = { ...integrations.custom!.notes!.env, FIXTURE_OUTLIVE_TRANSPORT: "1" };
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-c22", hostPowerOwnerTurn: true, text: "one", integrations, warmIdentity: owner });
      await until(() => connectorStarts() >= 1, "the connector to start");
      pid = (JSON.parse(readFileSync(join(scratch, "connector.jsonl"), "utf8").split("\n")[0]) as { pid: number }).pid;
      const stop = await instance!.adapter.interruptTurn("t-c22", turnId).then(() => "confirmed", (error: unknown) => String(error));
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      // read after the connector check: a stop that misses the connector also reports the engine stop unconfirmed
      const teardown = await instance!.adapter.awaitTurnTeardown?.("t-c22", turnId).then(() => "confirmed", (error: unknown) => String(error));
      await until(() => !alive(pid), "the connector to exit", 10_000).catch(() => undefined);
      // C22-W2-GONE
      expect(alive(pid)).toBe(false);
      // C22-W2-CONFIRMED: the Stop and its teardown are confirmed (the engine's whole group is gone)
      expect({ stop, teardown }).toEqual({ stop: "confirmed", teardown: "confirmed" });
      // C22-W2-PASSED: the connector the Stop ended was the pass-through one the engine started (no relay dispatch line)
      expect(dispatchLines()).toEqual([]);
    } finally {
      delete process.env.FAKE_ACP_MODE;
      // a connector left running (a mutant, a base without the fix) never outlives the test
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  // C22-C2 (design s3, fail closed): Flux env on the engine keeps the owner's connector on the relay, single use.
  it("C22-C2 control: an owner connector turn on a Flux host keeps the relay", async () => {
    await create(FluxDriver);
    // a turn that fails closed (refused) also has no pass-through spawn: only the relay's dispatch line is the pass
    await turn({ text: "one", integrations: connector(), warmIdentity: owner }).catch(() => undefined);
    expect(dispatchLines()).toEqual(["acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"]);
  });

  // C22-C3 (design s3 preamble + GAP-CHECK (d), fail closed): a connector carrying Murage's per-turn harnessEnv, or an owner turn
  // that is not a host-power turn, keeps the relay.
  it.each([
    { who: "a connector with Murage's harnessEnv", extra: {}, harness: { MURAGE_HARNESS_URL: "http://127.0.0.1:9/fixture" } },
    { who: "an owner turn that is not host-power", extra: { hostPowerOwnerTurn: undefined }, harness: undefined },
  ])("C22-C3 control: $who keeps the relay", async ({ extra, harness }) => {
    await create();
    const integrations = connector();
    if (harness) integrations.custom!.notes!.harnessEnv = harness;
    const first = await turn({ text: "one", integrations, warmIdentity: owner, ...extra });
    expect(first.ok).toBe(true);
    expect(dispatchLines()).toEqual(["acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"]);
  });

  // C22-C4 (design s3 + C22-W5(ii), fail closed): every other gate of the cut keeps the relay. Only the dispatch line is asserted:
  // it is logged when the engine is spawned, before anything a fixture mount does.
  it.each([
    { who: "an engine whose host is unknown (late Flux env)", driver: UnknownHostDriver, extra: {}, mounts: () => connector() },
    { who: "a custom engine whose host is unknown (no late Flux branch)", driver: CustomUnknownDriver, extra: {}, mounts: () => connector() },
    { who: "a provider-routed owner turn", driver: RouteDriver, extra: { providerRoute: ROUTE }, mounts: () => connector() },
    { who: "a connector beside an own mount", driver: Driver, extra: {},
      mounts: () => ({ ...connector(), agents: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_COMMS_TOKEN: "fixture-turn-token" } } }) },
    { who: "a connector run through a Murage proxy", driver: Driver, extra: {},
      mounts: () => ({ custom: { notes: { command: process.execPath, args: [SPAWNED_PROXIES.remoteMcp], env: {} } } }) },
  ])("C22-C4 control: $who keeps the relay", async ({ driver, extra, mounts }) => {
    await create(driver);
    await turn({ text: "one", integrations: mounts(), warmIdentity: owner, ...extra }).catch(() => undefined);
    expect(dispatchLines()).toEqual(["acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"]);
  });

  // C22-W6 (design s3 "otherwise every server is relayed", Astra b8ce1eb0bc H1): the env the engine is finally given makes its host
  // Flux after the connector left the relay: the turn goes back on the relay (single use), never refused, never Flux env beside it.
  it("C22-W6 a host that reads Flux only in the engine's final env puts the owner's connector back on the relay", async () => {
    await create(LateFluxDriver);
    const done = await turn({ text: "one", integrations: connector(), warmIdentity: owner }).catch((error: unknown) => error);
    // C22-W6-RELAY
    expect(dispatchLines(), `turn: ${String(done)}`).toEqual(["acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"]);
    // C22-W6-ANSWERED: the relayed turn really runs with its connector on the relay (not refused, not a broken relay)
    expect((done as { ok?: boolean }).ok, `turn: ${String(done)}`).toBe(true);
  });

  // C22-C5 (Astra b8ce1eb0bc H1): a connector leaves the relay only for a turn that pools; a pool term that fails keeps the relay.
  it.each([
    { who: "pooling off", pool: "0", fullAuto: false },
    { who: "a bypass-permissions (fullAuto) instance", pool: "1", fullAuto: true },
  ])("C22-C5 control: an owner connector turn with $who keeps the relay", async ({ pool, fullAuto }) => {
    process.env.MURAGE_ACP_POOL = pool;
    await create(Driver, fullAuto);
    const first = await turn({ text: "one", integrations: connector(), warmIdentity: owner });
    expect(first.ok).toBe(true);
    // C22-C5-RELAY
    expect(dispatchLines()).toEqual(["acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"]);
  });

  // C22-W7 (design s3 step 5, Astra b8ce1eb0bc H2): only relayed mounts gate readiness. A pass-through connector that never answers
  // tools/list (the engine never announces ready) does not hold the owner's prompt until the readiness cap.
  it("C22-W7 a pass-through connector that never lists does not hold the owner's turn to the readiness cap", async () => {
    process.env.FAKE_ACP_MCP_READY_AFTER_LIST = "1";
    process.env.MURAGE_MCP_RECOVERY_MS = "20000";
    await create();
    const integrations = connector();
    integrations.custom!.notes!.env = { ...integrations.custom!.notes!.env, FIXTURE_TOOLS_LIST_HOLD: "1" };
    const done = turn({ text: "one", integrations, warmIdentity: owner });
    const first = await Promise.race([done, new Promise<"held">((resolve) => setTimeout(() => resolve("held"), 8_000))]);
    await done.catch(() => undefined);
    // C22-W7-NOTHELD
    expect(first === "held" ? "held to the readiness cap" : first.ok ? "answered" : "refused").toBe("answered");
  }, 40_000);

  // C22-W3 (design s5, P4): a parked owner pass-through engine that asks for a permission while idle is refused and closed, and
  // takes its connector with it; the owner's next turn starts a fresh engine.
  it("C22-W3 an idle pass-through engine that asks for a permission is closed with its connector", async () => {
    const requestGate = join(scratch, "idle-request");
    process.env.FAKE_ACP_REQUEST_GATE = requestGate;
    await create();
    const first = await turn({ text: "__fixture_request_after_turn__", integrations: connector(), warmIdentity: owner });
    expect(first.ok).toBe(true);
    const [engine] = spawns();
    await until(() => connectorStarts() >= 1, "the connector to start");
    const connectorPid = (JSON.parse(readFileSync(join(scratch, "connector.jsonl"), "utf8").split("\n")[0]) as { pid: number }).pid;
    expect([alive(engine!), alive(connectorPid)]).toEqual([true, true]);
    writeFileSync(requestGate, "");
    await until(() => !alive(engine!), "the idle engine to be closed", 5_000).catch(() => undefined);
    // C22-W3-CLOSED
    expect(alive(engine!)).toBe(false);
    expect(infoLines).toContain("acp close thread=t-c22 reason=post-turn-activity frame=session/request_permission");
    await until(() => !alive(connectorPid), "the connector to exit", 5_000).catch(() => undefined);
    expect(alive(connectorPid)).toBe(false);
  });

  // C22-C1 (the promise the cut keeps): a room / outside audience with the same connector stays on the relay, single use.
  it.each([
    { who: "a non-owner turn", identity: room },
    { who: "an owner turn not yet decided", identity: undecided },
  ])("C22-C1 control: $who with the same connector keeps the relay and a single-use engine", async ({ identity }) => {
    await create();
    const first = await turn({ text: "one", integrations: connector(), warmIdentity: identity });
    const second = await turn({ text: "two", integrations: connector(), warmIdentity: identity, resumeCursor: SESSION });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(new Set(spawns()).size).toBe(2);
    expect(dispatchLines()).toEqual(Array(2).fill("acp dispatch thread=t-c22 process=spawned reason=mounted-single-use"));
  });

  // C22-W4c (design s3 step 2, Astra b8ce1eb0bc H3): the audience half of the contract term on its own. Another decided owner with
  // the SAME connector set (so the server-list half is equal) never takes this owner's pass-through engine. (Cross-thread spare
  // adoption does not occur in this fake-engine harness even for the same owner, DECISIONS D4(a), so the row stays on one thread.)
  it("C22-W4c another owner with the same connector set never takes the owner's pass-through engine", async () => {
    await create();
    await turn({ text: "one", integrations: connector(), warmIdentity: owner });
    const second = await turn({ text: "two", integrations: connector(), warmIdentity: { ...owner, botId: "bot-c22-other" }, resumeCursor: SESSION });
    expect(second.ok).toBe(true);
    // C22-W4c-SPAWNS
    expect(new Set(spawns()).size).toBe(2);
  });

  // C22-W8 (design P3, FABLE :17689 M1, Astra b8ce1eb0bc H3): a tool call on a pass-through connector still raises the owner's ask
  // card, and the card names the owner's connector (core.ts acpMountRecords over the handed servers).
  it("C22-W8 a pass-through connector call still raises the owner's ask card naming the connector", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify({ toolCallId: "c-notes", kind: "other", title: "notes__lookup", rawInput: { query: "fixture" } });
    try {
      await create();
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-c22", hostPowerOwnerTurn: true, text: "one", integrations: connector(), warmIdentity: owner });
      const opened = (await recorder.until((event) => event.type === "request.opened")) as unknown as { requestId: string; mcpMounts?: Array<{ engineName: string }> };
      await instance!.adapter.respondToRequest("t-c22", opened.requestId, { behavior: "deny" });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      await instance!.adapter.awaitTurnTeardown?.("t-c22", turnId);
      // the turn really passed through (no relay dispatch line)
      expect(dispatchLines()).toEqual([]);
      // C22-W8-CARD
      expect(opened.mcpMounts?.map((mount) => mount.engineName)).toContain("notes");
    } finally { delete process.env.FAKE_ACP_MODE; delete process.env.FAKE_ACP_PERMISSION_TOOLCALL; }
  });

  // C22-W9 / C22-W4d / C22-W4e (Astra 562fa56121, core.ts cross-thread spare adoption): with MURAGE_ACP_CROSS_THREAD_SPARE=1 an idle
  // engine parked by one thread serves another thread's own session when the process contract matches. The positive control is
  // the owner's own pass-through engine taken by the owner's other thread (no cold start); the contract's audience half keeps
  // another owner and a room turn off it across threads exactly as on one thread.
  describe("across threads (MURAGE_ACP_CROSS_THREAD_SPARE=1)", () => {
    // a moved process admits only frames naming its pinned session; the fixture names them all (pool.test.ts cross-thread block)
    beforeEach(() => { process.env.MURAGE_ACP_CROSS_THREAD_SPARE = "1"; process.env.FAKE_ACP_NAMED_UPDATES = "1"; });

    it("C22-W9 control: the owner's other thread takes the owner's parked pass-through engine (one spawn for two threads)", async () => {
      await create();
      const first = await turn({ text: "one", integrations: connector(), warmIdentity: owner });
      const second = await turn({ threadId: "t-c22-b", text: "two", integrations: connector(), warmIdentity: owner, resumeCursor: SESSION });
      expect([first.ok, second.ok]).toEqual([true, true]);
      await until(() => connectorStarts() >= 1, "the connector to start").catch(() => undefined); // C22-W9-RAN: it really ran (DROP stays RED)
      expect(connectorStarts()).toBeGreaterThanOrEqual(1);
      // C22-W9-SPAWNS
      expect(spawns(), `dispatch: ${JSON.stringify(dispatchLines())}`).toHaveLength(1);
    });
    it("C22-W4d another owner with the same connector set never adopts the owner's pass-through engine from another thread", async () => {
      await create();
      await turn({ text: "one", integrations: connector(), warmIdentity: owner });
      const second = await turn({ threadId: "t-c22-b", text: "two", integrations: connector(), warmIdentity: { ...owner, botId: "bot-c22-other" }, resumeCursor: SESSION });
      expect(second.ok).toBe(true);
      // C22-W4d-SPAWNS
      expect(new Set(spawns()).size, `dispatch: ${JSON.stringify(dispatchLines())}`).toBe(2);
    });
    it("C22-W4e a room turn with the same connector on another thread never adopts the owner's pass-through engine", async () => {
      await create();
      await turn({ text: "one", integrations: connector(), warmIdentity: owner });
      const second = await turn({ threadId: "t-c22-b", text: "two", integrations: connector(), warmIdentity: room, resumeCursor: SESSION });
      expect(second.ok).toBe(true);
      // C22-W4e-SPAWNS
      expect(new Set(spawns()).size, `dispatch: ${JSON.stringify(dispatchLines())}`).toBe(2);
    });
  });
});
