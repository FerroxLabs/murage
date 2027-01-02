// P15 (SEAN-RULED n4:20686, ledger P15): R1 of P14 on the mount sets the two Fuigo-section bots carry on an owner turn: 10 owner
// messages within 15 min start 1 engine, and every turn's own tool call still reaches its server through that turn's relay.
// Mount sets (q1026-acpwarm-r20 CHECKLIST, read from a config copy): agents (index.ts:19876), memory (:20245), builtin browser
// (:20004), the owner's two connectors (one command server, one URL server through the remote proxy, :19488), composio (:19481).
// Real ACP core + real relay + real shims + real MCP children; the engine is the fake ACP CLI shaped like Fuigo 1.0.48+ (prompt
// scope advertised, every tools/call stamped with its origin as fuigo-mcp servers.rs stamp_prompt_scope does).
// RED on 672697dc67: core.ts:7156 `poolable = !mounted && poolTerms` (and :7133 `!integrations?.browser`) retire the engine
// after every mounted turn (10 spawns). A7 row: a reused process's call stamped with an earlier prompt, or with none, is refused
// before its server and the process is not handed on.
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
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { HELD_RELAY_PID, holdBotRelay } from "../../testing/held-relay-fixture.ts";
import { CliMountRelay } from "../cli-mount-relay.ts";
import * as processTree from "../process-tree.ts";
import { createAcpDriver, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";

// r22 H1 row: an earlier relay of the bot whose stop never confirms (held-relay-fixture). The stand-in pid is "alive" and never stopped.
const heldPid = vi.hoisted(() => 2_000_000_017);
// r23 SETTLE row: a mount child started with this argument is killed for real, but its tree stop never confirms, so the turn's own
// relay has no settle receipt while its hold still ends by the sweep (the child is gone)
// (on for that row only; at its end the late confirmation arrives, so the provider's own dispose confirms as usual)
// STOPALL row (delayed): its stop confirms only when the row says so (released), so Stop All can run while the receipt is pending
const unsettled = vi.hoisted(() => ({ arg: "fixture-stop-unconfirmed", on: false, delayed: false, released: false, late: [] as Array<() => void> }));
const unconfirmed = (child: { spawnargs?: string[] }) => unsettled.on && child.spawnargs?.includes(unsettled.arg) === true;
vi.mock("../../procs.ts", async original => {
  const actual = await original<typeof import("../../procs.ts")>();
  return {
    ...actual,
    pidAlive: (pid: number) => pid === heldPid || actual.pidAlive(pid),
    killCliTree: (...args: Parameters<typeof actual.killCliTree>) => { if (args[0].pid !== heldPid) actual.killCliTree(...args); },
    awaitCliTreeStopped: (...args: Parameters<typeof actual.awaitCliTreeStopped>) => args[0].pid === heldPid ? Promise.resolve(false)
      : unconfirmed(args[0]) && unsettled.delayed ? (unsettled.released ? Promise.resolve(true) : new Promise<boolean>(resolve => unsettled.late.push(() => resolve(true))))
      : unconfirmed(args[0]) ? Promise.resolve(false) : actual.awaitCliTreeStopped(...args),
    cliTreeStoppedSignal: (...args: Parameters<typeof actual.cliTreeStoppedSignal>) => args[0].pid === heldPid ? new Promise<true>(() => {})
      : unconfirmed(args[0]) ? new Promise<true>(resolve => unsettled.late.push(() => resolve(true))) : actual.cliTreeStoppedSignal(...args),
  };
});
const IDLE_MCP = fixtureFilePath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const SESSION = "fake-acp-session";
/** Fuigo's shipped flags (fuigo.ts: pooledSessions, `_fuigo/mcp_initialized`; no mcpEntryEnvOnly, so c22 never applies). */
const Driver = createAcpDriver({
  driverKind: "fuigoAgent", fluxReach: () => "elsewhere" as const, displayName: "Fuigo Shape", asksBeforeReads: true,
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] }, defaultCli: "fake-fuigo", nativeSource: "acpwarm.acp",
  loginNote: "never reached", spawnArgs: (_config, turn) => ["agent", ...(turn.model ? ["-m", turn.model] : []), "stdio"],
  pickAuthMethod: (methods) => methods[0]?.id ?? null, authFailure: "continue", isAuthenticated: () => true,
  mcpReadyNotification: "_fuigo/mcp_initialized", pooledSessions: true,
} satisfies AcpSupport);
type Mounts = NonNullable<SendTurnInput["integrations"]>;
const server = (extra: Record<string, string> = {}) => ({ command: process.execPath, args: [IDLE_MCP], env: { ...extra } });
const zombie = (pid: number) => { try { return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z"); } catch { try { process.kill(pid, 0); return false; } catch { return true; } } };
const alive = (pid: number) => { try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } return !zombie(pid); };
async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) { if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); }
}

describe.skipIf(process.platform === "win32")("P15 mounted Fuigo reuse (real ACP core + relay, fake Fuigo-shaped engine)", () => {
  let instance: ProviderInstance | undefined; let recorder: EventRecorder; let scratch: string;
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const spawns = () => lines(join(scratch, "spawns.log")).map(Number);
  /** What reached the owner's command connector (fake-idle-mcp fixture-memory-tools appends one line per tools/call it ran). */
  const upstream = () => lines(join(scratch, "upstream.log"));
  /** What the engine saw for each of its calls (FAKE_ACP_PSCOPE_MCP_CALL). */
  const toolRows = () => lines(join(scratch, "tools.log")).map((line) => JSON.parse(line) as { prompt: number; kind: string; held: boolean; ok: boolean; text: string });
  const connector = () => ({ command: process.execPath, args: [IDLE_MCP, "fixture-memory-tools", join(scratch, "upstream.log")], env: {} });
  const scandroid = (): Mounts => ({ agents: server({ MURAGE_COMMS_TOKEN: "fixture-turn-token" }), memory: server({ MURAGE_MEMORY_TOKEN: "fixture-turn-token" }),
    browser: server({ MURAGE_BROWSER_TOKEN: "fixture-turn-token" }), custom: { tvlike: connector(), urllike: server() } }); // a live second connector: one that cannot start is never kept
  const bruce = (): Mounts => ({ ...scandroid(), composio: server({ MURAGE_COMPOSIO_TOKEN: "fixture-turn-token" }) });
  /** MAIN-RULING n4:20700 (4): the browser term is not lifted (its three booted-path proofs are not built), so R1 runs on
   *  Scandroid's set with the built-in browser switched off; the full set is the browser guard row below. */
  const scandroidNoBrowser = (): Mounts => { const { browser: _browser, ...rest } = scandroid(); return rest; };
  beforeEach(() => {
    ensureDirs(); chmodSync(FAKE_CLI, 0o755); scratch = mkdtempSync(join(tmpdir(), "murage-acpwarm-"));
    Object.assign(process.env, { FAKE_ACP_SPAWN_LOG: join(scratch, "spawns.log"), FAKE_ACP_TOOL_LOG: join(scratch, "tools.log"), FAKE_ACP_MCP_READY: "1",
      MURAGE_ACP_POOL: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_PROMPT_SCOPE: "1", FAKE_ACP_PSCOPE_MCP_CALL: "tvlike:memory_search",
      FAKE_ACP_MCP_READY_METHOD: "_fuigo/mcp_initialized" });
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    setWarmS2rSource(() => ({ warmS2r: true }));
  });
  afterEach(async () => {
    for (const name of ["FAKE_ACP_SPAWN_LOG", "FAKE_ACP_TOOL_LOG", "FAKE_ACP_MCP_READY", "FAKE_ACP_MCP_READY_AFTER_LIST", "MURAGE_ACP_POOL", "FAKE_ACP_MCP_CONNECT", "FAKE_ACP_PROMPT_SCOPE",
      "FAKE_ACP_PSCOPE_MCP_CALL", "FAKE_ACP_PSCOPE_ORIGINS", "FAKE_ACP_PSCOPE_STALE_CALL", "FAKE_ACP_PSCOPE_BATCH_CALL", "FAKE_ACP_MCP_READY_METHOD",
      "FAKE_ACP_PROMPT_SERVERS_LOG", "FAKE_ACP_IDLE_CALL"]) delete process.env[name];
    setWarmAcpReuseSource(() => undefined); setWarmS2rSource(() => undefined);
    recorder?.stop(); const pids = spawns(); await instance?.dispose(); instance = undefined;
    await until(() => pids.every((pid) => !alive(pid)), "every engine process to exit"); resetAcpMcpReadinessForTests(); await removeTempDir(scratch);
  });
  const run = async (count: number, mounts: (i: number) => Mounts, audience: "owner" | "non-owner" = "owner", between?: (i: number) => Promise<unknown>, botId = "bot-acpwarm",
    text = (i: number) => `m${i}`, extra: (i: number) => Partial<SendTurnInput> = () => ({})) => {
    instance = await Driver.create({ instanceId: "acpwarm", displayName: "Fuigo", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const oks: boolean[] = [];
    for (let i = 0; i < count; i++) {
      await between?.(i);
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-acpwarm", ...(audience === "owner" ? { hostPowerOwnerTurn: true as const } : {}), text: text(i),
        integrations: mounts(i), warmIdentity: { botId, audience, ...(audience === "owner" ? { decidedOwner: true as const } : {}) }, ...(i ? { resumeCursor: SESSION } : {}), ...extra(i) });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId) as Extract<RuntimeEvent, { type: "turn.completed" }>;
      await instance.adapter.awaitTurnTeardown?.("t-acpwarm", turnId);
      oks.push(done.ok);
    }
    return oks;
  };

  it.each([
    { row: "R1-S Scandroid's owner mount set (browser off)", mounts: () => scandroidNoBrowser() },
    { row: "R1-B Bruce's owner mount set (browser off)", mounts: () => { const { browser: _browser, ...rest } = bruce(); return rest; } },
  ])("$row: 10 owner messages start 1 engine and every turn's tool call reaches its server", async ({ mounts }) => {
    const oks = await run(10, mounts);
    expect(oks).toEqual(Array(10).fill(true));
    // every turn called its connector through its own relay, on the one process: the mounts work on a reused turn
    const current = toolRows().filter((row) => row.kind === "current");
    expect(current.map((row) => [row.held, row.ok])).toEqual(Array(10).fill([true, true]));
    expect(upstream()).toHaveLength(10);
    // P15-R1
    expect(spawns()).toHaveLength(1);
  });

  it("A7: on the reused process, a call stamped with an earlier prompt, or with none, is refused before its server and the process is not handed on", async () => {
    process.env.FAKE_ACP_PSCOPE_STALE_CALL = "1";
    const oks = await run(3, scandroidNoBrowser);
    expect(oks).toEqual([true, true, true]);
    const rows = toolRows();
    // turn 2 runs on turn 1's process (the hand-off happened) and its own call is served
    expect(rows.filter((row) => row.prompt === 2).map((row) => [row.kind, row.ok])).toEqual([["current", true], ["stale", false], ["bare", false]]);
    expect(rows.filter((row) => row.prompt === 2 && !row.ok).map((row) => row.text)).toEqual(Array(2).fill("This tool call belongs to an earlier turn and was not run."));
    // P15-A7: 0 upstream calls for the refused two (1 + 1 + 1 current calls only)
    expect(upstream()).toHaveLength(3);
    // P15-A7-UNFIT: the process that saw a stale call is not handed to turn 3
    expect(spawns()).toHaveLength(2);
  });

  it.each([
    ["owned", true],
    ["missing", false],
    ["null", false],
    ["foreign", false],
    ["finished", false],
  ] as const)("A7 origin authorization: %s", async (row, allowed) => {
    const scopeCalls = CliMountRelay.prototype.scopeCalls;
    const decisions: boolean[] = [];
    const finished: Array<() => boolean> = [];
    const scope = vi.spyOn(CliMountRelay.prototype, "scopeCalls").mockImplementation(function (this: CliMountRelay, current, stale) {
      scopeCalls.call(this, (promptId, origin) => {
        if (typeof origin === "string") {
          // Evaluate synthetic metadata at the registered policy without forwarding it to a tool.
          const sample = { owned: origin, missing: undefined, null: null, foreign: "fixture-foreign-origin", finished: origin };
          const decide = () => current(row === "owned" ? "fixture-nested-prompt" : promptId, sample[row]);
          if (row === "finished") finished.push(decide);
          else decisions.push(decide());
        }
        return current(promptId, origin);
      }, stale);
    });
    try {
      expect(await run(2, scandroidNoBrowser)).toEqual([true, true]);
      expect(upstream()).toHaveLength(2);
      expect(spawns()).toHaveLength(1);
      expect(row === "finished" ? finished.map(decide => decide()) : decisions).toEqual([allowed, allowed]);
    } finally {
      scope.mockRestore();
    }
  });

  // r27 guard BATCH (NEXT r26 #3, 'relay batch/unparseable-line origin check'): the relay's own origin check (cli-mount-relay.ts:388)
  // admits a line with no top-level id, so a JSON-RPC batch (MCP 2025-03-26) passes it; the frame decoder every relayed mount runs
  // first (consuming-turn-ingress.ts:54, via RelayedMount.request :139) refuses a batch and seals the mount, so the turn fails and
  // its process is closed. GREEN on 2e43253748: a guard, not a witness (q1026-acpwarm-r27/SITES.md).
  it("guard A7-BATCH: a stale or unstamped call sent as a JSON-RPC batch never reaches its server and the process is not handed on", async () => {
    process.env.FAKE_ACP_PSCOPE_BATCH_CALL = "1";
    const oks = await run(3, scandroidNoBrowser);
    // P15-A7-BATCH: only the three current calls reached the connector, the batched ones none
    expect(upstream()).toHaveLength(3);
    // the sealed mount fails turn 2, and its process is not handed to turn 3
    expect(oks).toEqual([true, false, true]);
    expect(spawns()).toHaveLength(2);
  });

  // MAIN-RULING n4:21286 (1) build 1 / :20700 (2) "update_mcp_servers before the prompt": GUARD, not a witness (green on 93cd98d179,
  // DECISIONS.md r30). A reused mounted turn already re-applies its own relay shims before the prompt: a mounted turn never takes the
  // unchanged-servers shortcut (core.ts `!boundMounted`; the memory alias is per chat since H104 (1)), so session/load hands the shims and the turn waits for the
  // engine's fresh `_fuigo/mcp_initialized` (Fuigo emits it when the swapped generation finished). A mount switched off between
  // turns changes the spawn contract (mountedOwner mounts), so that turn starts cold. RED when the re-apply is skipped.
  it("guard U1: on the reused process every prompt runs on this turn's own servers and a mount dropped between turns is gone", async () => {
    process.env.FAKE_ACP_PROMPT_SERVERS_LOG = join(scratch, "prompt-servers.log");
    const withoutUrl = (): Mounts => { const mounts = scandroidNoBrowser(); const { urllike: _url, ...custom } = mounts.custom!; return { ...mounts, custom }; };
    const oks = await run(3, (i) => (i === 2 ? withoutUrl() : scandroidNoBrowser()));
    expect(oks).toEqual([true, true, true]);
    const prompts = lines(join(scratch, "prompt-servers.log")).map((line) => JSON.parse(line) as { names: string[]; tickets: string[] });
    expect(prompts).toHaveLength(3);
    // 1.0.29: the connections stay with the engine; the turn's own servers are behind them (turn 1's are stopped before its park), so the
    // reused turn's call is answered by its own
    expect(prompts[1]!.tickets).toEqual(prompts[0]!.tickets);
    expect(toolRows().map((row) => [row.prompt, row.kind, row.ok])).toEqual([[1, "current", true], [2, "current", true], [1, "current", true]]);
    // the mount switched off between turns is not held when that turn's prompt arrives (the memory alias may change on a reset turn)
    const stable = (names: string[]) => names.map((name) => name.replace(/^murage-memory-[a-f0-9]+$/, "murage-memory"));
    expect(stable(prompts[0]!.names).filter((name) => name.includes("urllike"))).toHaveLength(1);
    expect(stable(prompts[2]!.names)).toEqual(stable(prompts[0]!.names).filter((name) => !name.includes("urllike")));
    // turns 1-2 share the engine; a changed mount set is another spawn contract (core.ts mountedOwner mounts), so turn 3 is cold
    expect(spawns()).toHaveLength(2);
  });

  // MAIN-RULING n4:21286 builds 2+3 / :20700 (4): the browser term is lifted only for a mounted prompt-scoped Fuigo owner turn under
  // both flags whose host passes releaseBrowserClaim (index.ts direct owner turn). The browser here logs every call that reaches it.
  describe("browser (MAIN-RULING n4:21286)", () => {
    const browserLog = () => join(scratch, "browser-upstream.log");
    const withBrowser = (): Mounts => ({ ...scandroid(), browser: { command: process.execPath, args: [IDLE_MCP, "fixture-memory-tools", browserLog()], env: { MURAGE_BROWSER_TOKEN: "fixture-turn-token" } } });
    /** The host's hook: when it was called (completions seen so far) and what it answers. */
    const hook = (answer: () => Promise<boolean>) => {
      const calls: number[] = [];
      return { calls, extra: () => ({ releaseBrowserClaim: () => { calls.push(recorder.events.filter((event) => event.type === "turn.completed").length); return answer(); } }) };
    };
    /** The idle call of that prompt was written by the engine (or no engine of the run is alive to write it) and 500 ms passed. */
    const idleSent = async (prompt: number) => {
      await until(() => toolRows().some((row) => row.kind === "idle-sent" && row.prompt === prompt) || !spawns().some(alive), `idle call after prompt ${prompt}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    };

    it("BR-A: 10 owner messages with the built-in browser start 1 engine; each turn's claim is released before its park, on a receipt", async () => {
      const release = hook(async () => true);
      const oks = await run(10, withBrowser, "owner", undefined, "bot-acpwarm", (i) => `m${i}`, release.extra);
      expect(oks).toEqual(Array(10).fill(true));
      // P15-BR-A
      expect(spawns()).toHaveLength(1);
      // the release ran inside each turn's finish, before that turn's completion (the park precedes turn.completed)
      expect(release.calls).toEqual(Array.from({ length: 10 }, (_, i) => i));
      expect(upstream()).toHaveLength(10);
    });

    it("BR-B: a browser call the idle engine sends between turns reaches 0 upstream calls", async () => {
      process.env.FAKE_ACP_IDLE_CALL = "browser:memory_search";
      const release = hook(async () => true);
      const oks = await run(3, withBrowser, "owner", async (i) => { if (i) await idleSent(i); }, "bot-acpwarm", (i) => `m${i}`, release.extra);
      expect(oks).toEqual([true, true, true]);
      // P15-BR-B-IDLE, a P4-GUARD row (MAIN-RULING :21654): no idle call reached the browser. Its fences predate the lane, so base
      // abaa38c381 builds no idle browser engine and is RED at the reuse count below (:218); the tip with the relay fences removed is
      // RED here (idle calls reach the browser); either fence alone stays green (REDUNDANT-PAIR); the hazard is attempted at :221-222.
      expect(lines(browserLog())).toEqual([]);
      // P15-BR-B-CLOSED (1.0.29): the engine keeps its connection between messages, so its idle call is seen: the engine is closed for it
      // and the next message starts its own
      expect(spawns()).toHaveLength(3);
      // not vacuous: each idle engine wrote its browser call over a connection it held, and none was answered with a result
      expect(toolRows().filter((row) => row.kind === "idle-sent").slice(0, 2).map((row) => [row.prompt, row.held])).toEqual([[1, true], [1, true]]);
      expect(toolRows().filter((row) => row.kind === "idle" && row.ok)).toEqual([]);
    });

    it("BR-C: the next turn's browser is its own server behind the kept connection, and with the browser switched off between turns that turn has no browser tool", async () => {
      process.env.FAKE_ACP_PROMPT_SERVERS_LOG = join(scratch, "prompt-servers.log");
      const release = hook(async () => true);
      const { browser: _browser, ...noBrowser } = withBrowser();
      const oks = await run(3, (i) => (i === 2 ? noBrowser : withBrowser()), "owner", undefined, "bot-acpwarm", (i) => `m${i}`, release.extra);
      expect(oks).toEqual([true, true, true]);
      const prompts = lines(join(scratch, "prompt-servers.log")).map((line) => JSON.parse(line) as { names: string[]; tickets: string[] });
      // P15-BR-C-REUSE: turn 2 runs on turn 1's engine
      expect(spawns()).toHaveLength(2);
      // 1.0.29: the engine keeps its connections between messages, and behind them each turn has its own servers
      expect(prompts[1]!.tickets).toEqual(prompts[0]!.tickets);
      expect(toolRows().map((row) => [row.prompt, row.kind, row.ok])).toEqual([[1, "current", true], [2, "current", true], [1, "current", true]]);
      // P15-BR-C-OFF: the browser switched off -> turn 3's engine holds no browser
      expect(prompts[0]!.names.filter((name) => name.includes("browser"))).toHaveLength(1);
      expect(prompts[2]!.names.filter((name) => name.includes("browser"))).toEqual([]);
      expect(release.calls).toHaveLength(2);
    });

    it("BR-PENDING: the next turn arrives while the release receipt is still pending: it never adopts that engine", async () => {
      const answers: Array<(released: boolean) => void> = [];
      const release = hook(() => new Promise<boolean>((resolve) => { answers.push(resolve); }));
      const oks = await run(2, withBrowser, "owner", undefined, "bot-acpwarm", (i) => `m${i}`, release.extra);
      for (const answer of answers) answer(true);
      expect(oks).toEqual([true, true]);
      // P15-BR-PENDING
      expect(spawns()).toHaveLength(2);
      expect(release.calls).toEqual([0, 1]);
    });

    it.each([
      { row: "BR-FAIL-FALSE: the release answers false (its headless close failed)", answer: async () => false },
      { row: "BR-FAIL-REJECT: the release rejects", answer: async () => { throw new Error("fixture release failed"); } },
    ])("$row: the engine is closed and the next turn starts cold", async ({ answer }) => {
      const release = hook(answer);
      // between turns: whether the first engine closed on the failed release (a kept engine is the finding, not a timeout)
      const closed: boolean[] = [];
      const oks = await run(2, withBrowser, "owner", async (i) => { if (i) closed.push(await until(() => !alive(spawns()[0]!), "the first engine to close", 3_000).then(() => true, () => false)); },
        "bot-acpwarm", (i) => `m${i}`, release.extra);
      expect(oks).toEqual([true, true]);
      // P15-BR-FAIL-CLOSED: the engine was closed on the failed release itself, before any next turn took it
      expect(closed).toEqual([true]);
      // P15-BR-FAIL
      expect(spawns()).toHaveLength(2);
      expect(release.calls).toEqual([0, 1]);
    });
  });

  it("guard: a non-owner mounted turn keeps the single-use engine", async () => {
    const oks = await run(3, scandroid, "non-owner");
    expect(oks).toEqual([true, true, true]);
    expect(spawns()).toHaveLength(3);
  });

  // r22 guard rows (MAIN-RULING n4:20700 (2) both flags, (4) browser term kept; FABLE n4:20833 H1/H2, ASTRA n4:20835).
  it("H1: an unconfirmed relay stop on the bot means no adoption: the owner's next mounted turn starts its own engine", async () => {
    expect(HELD_RELAY_PID, "fixture: the mocked pid is the held engine").toBe(heldPid);
    // its own bot: the held relay never confirms, so its quarantine outlives this test and must not reach the other rows
    const oks = await run(2, scandroidNoBrowser, "owner", async (i) => { if (i === 1) await holdBotRelay("bot-acpwarm-held"); }, "bot-acpwarm-held");
    expect(oks).toEqual([true, true]);
    // P15-H1
    expect(spawns()).toHaveLength(2);
  });

  it("SETTLE: no settle receipt = no park: the turn's own relay stop never confirms, so its engine is closed and the next turn starts its own", async () => {
    // the agents mount's stop cannot confirm; its child still exits, so the bot hold ends by the sweep and relayHeld reads false
    const mounts = (): Mounts => ({ ...scandroidNoBrowser(), agents: { command: process.execPath, args: [IDLE_MCP, unsettled.arg], env: { MURAGE_COMMS_TOKEN: "fixture-turn-token" } } });
    let closedBeforeNext: boolean | undefined;
    unsettled.on = true;
    const oks = await run(2, mounts, "owner", async (i) => {
      if (i !== 1) return;
      const first = spawns()[0]!;
      await until(() => !alive(first), "the unsettled engine to exit").catch(() => undefined);
      closedBeforeNext = !alive(first);
    }, "bot-acpwarm-unsettled").finally(() => { unsettled.on = false; for (const confirm of unsettled.late.splice(0)) confirm(); });
    expect(oks).toEqual([true, true]);
    // P15-SETTLE-CLOSED: before any other turn runs, the engine without a settle receipt is closed, not left parked
    expect(closedBeforeNext, "the first engine is closed before the next turn").toBe(true);
    // P15-SETTLE
    expect(spawns()).toHaveLength(2);
  });

  it("STOPALL: Stop All while the engine waits on its relay's settle receipt closes it; the receipt arriving later never parks it", async () => {
    const mounts = (): Mounts => ({ ...scandroidNoBrowser(), agents: { command: process.execPath, args: [IDLE_MCP, unsettled.arg], env: { MURAGE_COMMS_TOKEN: "fixture-turn-token" } } });
    Object.assign(unsettled, { on: true, delayed: true, released: false });
    try {
      instance = await Driver.create({ instanceId: "acpwarm", displayName: "Fuigo", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
      recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-acpwarm", hostPowerOwnerTurn: true, text: "m0", integrations: mounts(),
        warmIdentity: { botId: "bot-acpwarm-stopall", audience: "owner", decidedOwner: true } });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId) as Extract<RuntimeEvent, { type: "turn.completed" }>;
      expect(done.ok).toBe(true);
      const first = spawns()[0]!;
      // Stop All lands while the receipt is still pending; then the relay's stop confirms
      const stopped = instance.adapter.stopAll().then(() => "confirmed", () => "unconfirmed");
      unsettled.released = true; for (const confirm of unsettled.late.splice(0)) confirm();
      await stopped;
      await until(() => !alive(first), "the stopped engine to exit").catch(() => undefined);
      // P15-STOPALL
      expect(alive(first), "Stop All closed the engine").toBe(false);
    } finally { Object.assign(unsettled, { on: false, delayed: false, released: false }); for (const confirm of unsettled.late.splice(0)) confirm(); }
  });

  // r25 ASTRA n4:21028 High 1: the parked engine is rejected in the next turn's setup (core.ts replaceReused) after it connected
  // that turn's relay; a call it still sends, stamped with its turn-1 prompt (background work), must be refused like any other.
  it("FALLBACK: a call the rejected engine sends after its load failed is refused before its server", async () => {
    // (set before the first spawn: the engine reads its own environment; turn 1 is a session/new, so only the reuse is refused)
    const env = { FAKE_ACP_LOAD_ERROR: JSON.stringify({ code: -32603, message: "load failed" }), FAKE_ACP_LOAD_ERROR_LATE_CALL: "tvlike:memory_search" };
    Object.assign(process.env, env);
    const oks = await run(2, scandroidNoBrowser, "owner", undefined, "bot-acpwarm-fallback")
      .finally(() => { for (const name of Object.keys(env)) delete process.env[name]; });
    // P15-FALLBACK: 0 upstream calls for the rejected engine's late call (its arguments are { late: true })
    expect(upstream().filter((line) => JSON.parse(line).arguments?.late === true), "the rejected engine's late call never reached the connector").toEqual([]);
    expect(spawns(), "the rejected engine was replaced in turn 2").toHaveLength(2);
    expect(oks).toEqual([true, true]);
    expect(toolRows().filter((row) => row.kind === "current").map((row) => row.ok), "each turn's own call").toEqual([true, true]);
    expect(upstream()).toHaveLength(2);
  });

  it("FALLBACK-RELAY: the rejected engine connected the turn's relay and its load failed; the replacement's own call reaches the connector", async () => {
    // the rejected engine's shims connect this turn's relay, then close with it: the replacement must not run on that relay
    const env = { FAKE_ACP_LOAD_ERROR: JSON.stringify({ code: -32603, message: "load failed" }), FAKE_ACP_LOAD_ERROR_LATE_CALL: "tvlike:" };
    Object.assign(process.env, env);
    const oks = await run(2, scandroidNoBrowser, "owner", undefined, "bot-acpwarm-fallback-relay")
      .finally(() => { for (const name of Object.keys(env)) delete process.env[name]; });
    // P15-FALLBACK-RELAY: turn 1's call and the replacement's own call both ran on the connector
    expect(upstream(), "the replacement's own call reached the connector").toHaveLength(2);
    expect(spawns(), "the rejected engine was replaced in turn 2").toHaveLength(2);
    expect(oks).toEqual([true, true]);
  });

  // r26 GUARD (not a witness: green on 3ced9a034d) for the second replaceReused site (core.ts pre-prompt leftover): the parked
  // engine started a child after its park check passed, so the next turn's pre-prompt listing rejects it and the replacement
  // runs on its own relay (retryOnFreshRelay). On base this site was safe: the rejected engine had finished connecting, its whole
  // group stops before anything else leaves it, and the old relay took the replacement. Deleting the site's retry turns it RED
  // at the spawn count below (the turn ends without an engine; r26 runs/mut-LEFTOVER-RETRY-DROP.log).
  it("LEFTOVER-RELAY: a child the parked engine started after its park check rejects it before the prompt; the replacement's own call reaches the connector", async () => {
    const childPid = join(scratch, "later.pid");
    const releaseChild = join(scratch, "start-later-child");
    const env = { FAKE_ACP_CHILD_PID_FILE: childPid, FAKE_ACP_CHILD_START_GATE: releaseChild };
    Object.assign(process.env, env);
    const info: string[] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { info.push(args.map(String).join(" ")); });
    const parkProbe = vi.spyOn(processTree, "untrackedIdentified");
    const oks = await run(2, scandroidNoBrowser, "owner", async (i) => {
      if (i !== 1) return;
      await until(() => parkProbe.mock.settledResults.some(result =>
        result.type === "fulfilled" && result.value?.fresh.size === 0), "the parked engine's tree check");
      // Let the driver publish the probe result before the child's gate opens.
      await new Promise<void>(resolve => setImmediate(resolve));
      writeFileSync(releaseChild, "");
      await until(() => lines(childPid).length > 0, "the late child to start");
    },
      "bot-acpwarm-leftover", (i) => (i ? `m${i}` : "m0 __fixture_child_later__"))
      .finally(() => { parkProbe.mockRestore(); spy.mockRestore(); for (const name of Object.keys(env)) delete process.env[name]; });
    // the site was reached: the reused engine was closed for the leftover in turn 2's setup, not by the park check
    expect(info.some((line) => line.includes("reason=pre-prompt-leftover")), "closed for the pre-prompt leftover").toBe(true);
    expect(info.some((line) => line.includes("reason=post-turn-descendant")), "not caught by the park check").toBe(false);
    expect(spawns(), "the rejected engine was replaced in turn 2").toHaveLength(2);
    // P15-LEFTOVER-RELAY: turn 1's call and the replacement's own call both ran on the connector
    expect(upstream(), "the replacement's own call reached the connector").toHaveLength(2);
    expect(oks).toEqual([true, true]);
  });

  it("browser kept: Scandroid's full set with the built-in browser keeps the single-use engine", async () => {
    const oks = await run(3, scandroid);
    expect(oks).toEqual([true, true, true]);
    // P15-BROWSER
    expect(spawns()).toHaveLength(3);
  });

  it("both flags: with warm.s2r off a mounted owner turn keeps the single-use engine", async () => {
    setWarmS2rSource(() => ({ warmS2r: false }));
    const oks = await run(3, scandroidNoBrowser);
    expect(oks).toEqual([true, true, true]);
    // P15-S2R
    expect(spawns()).toHaveLength(3);
  });

  it.each([
    ["s2r off", "plain"],
    ["s2r off", "escaped"],
    ["non-owner", "plain"],
    ["provider route", "plain"],
  ] as const)("A7 single-use: %s, %s method", async (reason, encoding) => {
    setWarmS2rSource(() => ({ warmS2r: reason !== "s2r off" }));
    process.env.FAKE_ACP_PSCOPE_ORIGINS = encoding;
    const extra = (): Partial<SendTurnInput> => reason === "provider route" ? { providerRoute: {
      connectionId: "fixture", preset: "openai", protocol: "openai", baseUrl: "https://example.invalid", apiKey: "unused", model: "fixture", revision: "1",
    } } : {};
    const oks = await run(2, scandroidNoBrowser, reason === "non-owner" ? "non-owner" : "owner", undefined, undefined, undefined, extra);
    const denied = "This tool call belongs to an earlier turn and was not run.";
    const expected = [["current", true], ["nested", true], ["missing", denied], ["null", denied], ["foreign", denied], ["bare", denied]];
    expect(toolRows().map(row => [row.kind, row.ok || row.text])).toEqual([...expected, ...expected]);
    expect(upstream()).toHaveLength(4);
    expect(oks).toEqual([true, true]);
    expect(spawns()).toHaveLength(2);
  });
});
