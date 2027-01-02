import { withClaudeFixtureCwd } from "../testing/claude-s2-wire-receipt.ts";
import { confirmFixtureTurnClosed } from "../testing/turn-close-fixture.ts";
import { assertConsumingBinding } from "../consuming-turn-response.ts";
import { randomUUID } from "node:crypto";
import { fencedRefusals as ringRefusals, type FencedRefusal } from "./engine-input.ts";
const fencedRefusals = () => ringRefusals() as readonly unknown[] as readonly FencedRefusal[];
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { W3, W4 } from "../testing/sr11-words.ts";
import { describeTurnError } from "../../shared/turn-error-code.ts";
import { HELD_RELAY_PID, holdBotRelay } from "../testing/held-relay-fixture.ts";
import { decorateOwnerTurnInstance, setOwnerTurnResolver } from "../harness/power-owner-adapter.ts";
import { relayHeld } from "./cli-mount-relay.ts";
// Hot engine instance, step 1: one warm `claude` process per conversation
// thread, reused while every spawn input is unchanged, recycled otherwise, with
// the per-turn capability token delivered through a per-process 0600 file that
// is emptied at every settle and unlinked when the process goes away.
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";

import { createServer, type Server } from "node:http";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput, SteerDelivery } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { CLI_CALLER_DEADLINE_MS } from "../procs.ts";
import { execFileSync } from "node:child_process";
import { ClaudeDriver, claudeGitRoots, claudeSettingsRevision, managedClaudeSettingsPaths, observeClaudeWarmKeyForTests, overrideManagedClaudeSettingsPathsForTests, type ClaudeConfig } from "./claude.ts";
import { credentialDigest, diffWarmKey, warmKey, type WarmKey } from "./warm-key.ts";
import { cacheEnvFromProcess, markMountIncomplete, markMountReady } from "../connector-cache.ts";
import { PrewarmRefused, warmPool } from "./warm-pool.ts";
import { reuseStats } from "./reuse-stats.ts";
import { bindFixtureAdapter, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { claudeMountConfiguration } from "../testing/claude-mount-configuration.ts";
import * as credentialApi from "./turn-credentials.ts";
import { createTurnCredentialStore, connectorScopeOf, connectorMountRefsOf, anyMountHoldsStandIn, anyMountIncomplete, clearMountsIncomplete, type TurnCredentialStore } from "./turn-credentials.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
// S04: mounted reuse is the warm.s2r flag (MAIN flips it); these suites exercise the reuse path, so it is ON here.
setWarmS2rSource(() => ({ warmS2r: true }));

// The process probe, replaceable per test: `probe.override` answers instead of `ps`.
const probe = vi.hoisted(() => ({
  override: null as null | ((pid: number) => Promise<Set<number> | null>),
  /** answers the init-time baseline instead of `ps` (default: nothing started by init) */
  baselineOverride: null as null | ((pid: number, initAt: number) => Promise<Set<number> | null>),
  /** true: use the real `ps` for baseline and settle probes (one test only) */
  real: false,
  /** holds the driver's tree-stop confirmations until it resolves (one test only) */
  treeGate: null as null | Promise<void>,
  /** tree-stop confirmations that reached the gate (proof the CLI's "close" fired) */
  treeGated: 0,
  /** true: the forced stop reports "not confirmed" without touching the process (one test only) */
  forceFails: false,
  /** true: the forced stop answers nothing until far past any caller's cap (one test only) */
  forceHangs: false,
  /** a pid whose forced stop reports "not confirmed" while every other tree is really stopped (one test only) */
  forceFailPid: null as number | null,
  spawnedEngine: null as { threadId: string; pid: number } | null,
  /** true: every tree-stop confirmation reports "not confirmed" (one test only) */
  stopFails: false,
  /** true: the lifecycle proves every tree stopped while each caller-facing confirmation says "not confirmed", and every call is counted (one test only) */
  disagree: false,
  calls: { await: 0, force: 0, outcome: 0 },
  signalPids: [] as Array<number | undefined>,
  /** per-pid override of the durable stop signal (a late confirmation the test controls) */
  signalByPid: new Map<number, Promise<true>>(),
  /** one signal for every tree (a late confirmation the test controls) */
  lateSignal: null as null | Promise<true>,
  releaseStops: async () => {},
}));
// q1024-steerquar: the held relay's stand-in engine (testing/held-relay-fixture.ts HELD_RELAY_PID; a literal, as a mock factory may not import procs' importers).
const heldRelayPid = vi.hoisted(() => 2_000_000_017);
vi.mock("../procs.ts", async (original) => {
  const actual = await original<typeof import("../procs.ts")>();
  const { SPAWNED_PROXIES } = await import("../proxy-paths.ts");
  const pending = new Set<() => Promise<void>>();
  const held = new Set<Parameters<typeof actual.killCliTree>[0]>();
  const waitAtGate = (...args: Parameters<typeof actual.awaitCliTreeStopped>) => {
    probe.treeGated++;
    const gate = probe.treeGate!;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), args[2] ?? actual.CLI_CALLER_DEADLINE_MS);
      timer.unref();
      void gate.then(() => actual.awaitCliTreeStopped(...args)).then(confirmed => {
        clearTimeout(timer); resolve(confirmed);
      });
    });
  };
  probe.releaseStops = async () => {
    const released = [...held].filter(child => !probe.stopFails && !probe.forceFails && child.pid !== probe.forceFailPid);
    for (const child of released) { held.delete(child); actual.killCliTree(child); }
    await Promise.all(released.map(child => actual.cliTreeStoppedSignal(child)));
    await Promise.all([...pending].map(release => release()));
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return {
    ...actual,
    // q1024-relayquar: the stand-in pid names no process, so it is "alive" here, or its hold would clear at once (cli-mount-relay.ts childGone).
    pidAlive: (pid: number) => pid === heldRelayPid || actual.pidAlive(pid),
    spawnCli: (...args: Parameters<typeof actual.spawnCli>) => {
      // S1 launches the real broker proxy server-side. Inject its outage at
      // that boundary, not by corrupting the CLI shim's mount-name argument.
      const lost = process.env.FAKE_CLAUDE_PERM_SOCKET;
      if (lost && args[1][0] === SPAWNED_PROXIES.permission) args[1] = [args[1][0], lost, ...args[1].slice(2)];
      const child = actual.spawnCli(...args);
      if (args[5] && child.pid !== undefined) probe.spawnedEngine = { threadId: args[5].threadId, pid: child.pid };
      return child;
    },
    killCliTree: (...args: Parameters<typeof actual.killCliTree>) => {
      if (args[0].pid === heldRelayPid) return;
      if (probe.stopFails || probe.forceFails || args[0].pid === probe.forceFailPid) held.add(args[0]);
      else actual.killCliTree(...args);
    },
    cliTreeStoppedSignal: (...args: Parameters<typeof actual.cliTreeStoppedSignal>) => {
      if (args[0].pid === heldRelayPid) return new Promise<true>(() => {});
      probe.calls.outcome++;
      probe.signalPids.push(args[0].pid);
      if (probe.disagree) return Promise.resolve(true as const);
      const forced = args[0].pid === undefined ? undefined : probe.signalByPid.get(args[0].pid);
      if (forced || probe.lateSignal) return (forced ?? probe.lateSignal!).then(async () => {
        actual.killCliTree(args[0]);
        return actual.cliTreeStoppedSignal(...args);
      });
      // a simulated unconfirmable stop must never notify success through the durable signal either
      if (probe.stopFails || probe.forceFails || (probe.forceFailPid !== null && args[0].pid === probe.forceFailPid)) return new Promise<true>(resolve => {
        const release = async () => {
          if (probe.stopFails || probe.forceFails || args[0].pid === probe.forceFailPid) return;
          pending.delete(release);
          // Removing the injected failure is not proof of death. End the real
          // fixture tree and forward only its durable positive confirmation.
          actual.killCliTree(args[0]);
          resolve(await actual.cliTreeStoppedSignal(...args));
        };
        pending.add(release);
      });
      const real = actual.cliTreeStoppedSignal(...args);
      return probe.treeGate ? probe.treeGate.then(() => real) : real;
    },
    cliTreeConfirmedStopped: (...args: Parameters<typeof actual.cliTreeConfirmedStopped>) => (probe.disagree || probe.stopFails || probe.forceFails || (probe.forceFailPid !== null && args[0].pid === probe.forceFailPid)
      ? false
      : actual.cliTreeConfirmedStopped(...args)),
    awaitCliTreeStopped: (...args: Parameters<typeof actual.awaitCliTreeStopped>) => (args[0].pid === heldRelayPid ? Promise.resolve(false) : probe.disagree
      ? (probe.calls.await++, Promise.resolve(false))
      : probe.stopFails || probe.forceFails || args[0].pid === probe.forceFailPid
      ? Promise.resolve(false)
      : probe.treeGate
      ? waitAtGate(...args)
      : actual.awaitCliTreeStopped(...args)),
    forceCliTreeStopped: (...args: Parameters<typeof actual.forceCliTreeStopped>) => (probe.forceHangs
      ? new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 30_000).unref(); })
      : probe.disagree
      ? (probe.calls.force++, Promise.resolve(false))
      : probe.forceFails || (probe.forceFailPid !== null && args[0].pid === probe.forceFailPid)
      ? Promise.resolve(false)
      : actual.forceCliTreeStopped(...args)),
  };
});
vi.mock("./process-tree.ts", async (original) => {
  const actual = await original<typeof import("./process-tree.ts")>();
  return {
    ...actual,
    descendantBaseline: (pid: number, initAt: number) => (probe.baselineOverride
      ? probe.baselineOverride(pid, initAt)
      : probe.real ? actual.descendantBaseline(pid, initAt) : Promise.resolve(new Set<number>())),
    // The override answers a flat set, so "untracked" is what it adds over the baseline.
    // By default nothing is alive: no test here depends on how fast `ps` is.
    untrackedDescendants: (pid: number, baseline: ReadonlySet<number>) => (probe.override
      ? probe.override(pid).then((now) => (now ? new Set([...now].filter((p) => !baseline.has(p))) : null))
      : probe.real ? actual.untrackedDescendants(pid, baseline) : Promise.resolve(new Set<number>())),
  };
});

// os.tmpdir() reads TMPDIR on POSIX but TEMP/TMP on Windows, so redirecting the
// temp directory for a test has to set all three.
const TMP_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;
const originalTmp = Object.fromEntries(TMP_KEYS.map((key) => [key, process.env[key]]));
const useTmp = (dir: string) => { for (const key of TMP_KEYS) process.env[key] = dir; };
const restoreTmp = () => { for (const key of TMP_KEYS) { const value = originalTmp[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; } };

// Explicit receipt injection for the scripted executable's identity I/O
// edge; native qualification and environment handling remain production code.
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

describe("ClaudeDriver warm process (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let dump: string;
  let traces: string[];
  let info: ReturnType<typeof vi.spyOn>;
  const sessions = new Map<string, string>();

  const create = async (config: Partial<ClaudeConfig> = {}) => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-warm-test", displayName: "Claude Warm Test", environment: { FAKE_CLAUDE_MCP_STATUS: "error" }, enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits", ...config },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };
  const agents = (token: string, bot = "b1") => ({
    agents: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: { MURAGE_BOT_ID: bot, MURAGE_COMMS_TOKEN: token } },
  });
  let botNamespace = "";
  const identity = (botId = "b1", audience: "owner" | "non-owner" = "owner") => ({ botId: `${botNamespace}:${botId}`, audience });
  /** One whole turn; returns what the fake CLI saw at the start of it. */
  const run = async (threadId: string, text: string, extra: Partial<SendTurnInput> = {}) => {
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, ...(sessions.has(threadId) ? { resumeCursor: sessions.get(threadId) } : {}), ...extra });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const started = [...recorder.events].reverse().find((e) => e.type === "session.started" && e.threadId === threadId) as { sessionId?: string } | undefined;
    if (started?.sessionId) sessions.set(threadId, started.sessionId);
    expect(existsSync(dump), JSON.stringify(recorder.events.filter(e => e.type === "runtime.error" || e.type === "turn.completed"))).toBe(true);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    return { seen, pid: seen.pid as number, cred: seen.credFile as { path: string; content: Record<string, Record<string, string>> }, trace: traces.at(-1) ?? "" };
  };
  const base = { integrations: agents("tok-1"), warmIdentity: identity() } satisfies Partial<SendTurnInput>;
  /** Reset/stop tests need a live mounted turn: S1 has already killed a
   * successfully settled one. Hold the fake at its normal in-flight state. */
  const runOpen = async (threadId: string) => {
    const previous = process.env.FAKE_CLAUDE_MODE;
    process.env.FAKE_CLAUDE_MODE = "hang";
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one", ...base });
      await recorder.until(e => e.type === "session.started" && e.turnId === sent.turnId);
      await vi.waitFor(() => expect(existsSync(dump)).toBe(true));
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return { seen, pid: seen.pid as number };
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_MODE;
      else process.env.FAKE_CLAUDE_MODE = previous;
    }
  };
  // red-at-4df086541; design 397: external admission precedes cold/reused
  // launch. Independent credential/configuration controls remain real.
  const refusedMount = async (threadId: string, text: string, extra: Partial<SendTurnInput>, credential?: TurnCredentialStore) => {
    const input = { threadId, text, ...extra };
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(input), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(recorder.events).toEqual([]); expect(traces).toEqual([]);
    expect(instance.adapter.hasSession(threadId)).toBe(false);
    expect(existsSync(dump)).toBe(false);
    return claudeMountConfiguration(input, credential);
  };

  beforeEach(() => {
    const started = Date.now();
    probe.spawnedEngine = null;
    onTestFailed(() => {
      const phases = recorder?.events
        .filter(e => Date.parse(e.createdAt) >= started && (e.type === "session.started" || e.type === "turn.completed"))
        .map(e => `${e.threadId} ${e.type} +${Date.parse(e.createdAt) - started}ms`);
      console.info("Claude fixture phases", phases);
    });
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    sessions.clear();
    // Quarantine is bot-wide and survives a fixture whose stop was intentionally unconfirmed.
    botNamespace = randomUUID(); base.warmIdentity = identity();
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-warm-"));
    // hermetic: the revision stats the CLI's global settings, which a real
    // ~/.claude (or %USERPROFILE%\\.claude, which a temp HOME does not move) can change mid-test
    process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config-default");
    dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    process.env.FAKE_CLAUDE_CHILD_PID = join(scratch, "child.pid");
    traces = [];
    info = vi.spyOn(console, "info").mockImplementation((line: unknown) => {
      if (typeof line === "string" && line.startsWith("claude dispatch")) traces.push(line);
    });
  });
  afterEach(async () => {
    for (const key of ["FAKE_CLAUDE_DUMP", "FAKE_CLAUDE_DUMP_EACH_TURN", "FAKE_CLAUDE_CHILD_PID", "FAKE_CLAUDE_BG_HOLD", "FAKE_CLAUDE_BG_ASKS", "MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS", "FAKE_CLAUDE_FINISH_GATE_DIR"]) delete process.env[key];
    probe.override = null;
    probe.baselineOverride = null;
    probe.real = false;
    probe.treeGate = null;
    probe.treeGated = 0;
    probe.forceFails = false; probe.forceHangs = false; probe.forceFailPid = null; probe.stopFails = false; probe.disagree = false;
    await probe.releaseStops();
    probe.signalByPid.clear(); probe.lateSignal = null;
    for (const key of ["FAKE_CLAUDE_AUTH", "FAKE_CLAUDE_HOLD_MARKER", "FAKE_CLAUDE_HOLD_GATE", "FAKE_CLAUDE_HOLD_SEEN", "FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS", "FAKE_CLAUDE_STATE", "FAKE_CLAUDE_RETRY_SCALE", "CLAUDE_CONFIG_DIR", "FAKE_CLAUDE_MODE"]) delete process.env[key];
    restoreTmp();
    info.mockRestore();
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("two mounted turns on one thread with unchanged inputs each spawn a fresh process", async () => {
    await create();
    const first = await run("t-hot", "one", base);
    const second = await run("t-hot", "two", { ...base, integrations: agents("tok-2") });
    expect(second.pid).not.toBe(first.pid);
    expect(traces).toHaveLength(2);
    expect(traces[0]).toContain("process=spawned reason=no-process");
    expect(traces[1]).toContain("process=spawned reason=no-process");
  });

  it.each([true, false])("M304 Claude room history follows the native session with draftOnly=%s", async draft => {
    await create();
    const config = draft ? { draftOnly: true as const, warmIdentity: identity() } : base;
    const room = { ...config, roomMember: true as const };
    const first = await run("t-room", "earlier row", room);
    const second = await run("t-room", "earlier row\npeer reply", { ...room, roomResumeText: "peer reply" });
    if (draft) expect(second.pid).toBe(first.pid);
    else expect(second.seen.argv).toContain("--resume");
    expect(JSON.stringify(second.seen.prompt)).not.toContain("earlier row");
    expect(JSON.stringify(second.seen.prompt)).toContain("peer reply");
  });

  it("a settle check that outlives its session never closes the replacement process", async () => {
    // Turn one's baseline is held back; the thread's process is replaced
    // (resetSession) while the check waits; the late probe then reports a
    // leftover child for the OLD pid. Only the old session may be closed.
    let release: (baseline: Set<number>) => void = () => {};
    let calls = 0;
    probe.baselineOverride = () => (++calls === 1 ? new Promise<Set<number>>((resolve) => { release = resolve; }) : Promise.resolve(new Set<number>()));
    await create();
    const first = await run("t-late-check", "one", base);
    await instance.adapter.resetSession!("t-late-check");
    const second = await run("t-late-check", "two", base);
    expect(second.pid).not.toBe(first.pid);
    probe.override = async (pid) => new Set(pid === first.pid ? [999_999] : []);
    release(new Set());
    await new Promise((r) => setTimeout(r, 300));
    const third = await run("t-late-check", "three", base);
    expect(third.pid).not.toBe(second.pid);
    expect(traces.at(-1)).toContain("process=spawned reason=no-process");
  });

  // control: the former configuration-only control cleared its own store,
  // so it never proved driver settlement. This lifecycle case must reach real
  // admission; external-admission refusal is not a green lifecycle result.
  it("writes each turn's token to the file at its start and disposes it at settle; turn N's token is absent in N+1", async () => {
    await create();
    const first = await run("t-tok", "one", base);
    expect(first.cred.content.agents.MURAGE_COMMS_TOKEN).toBe("tok-1");
    expect(existsSync(first.cred.path)).toBe(false);
    const second = await run("t-tok", "two", { ...base, integrations: agents("tok-2") });
    expect(second.pid).not.toBe(first.pid);
    expect(second.cred.path).not.toBe(first.cred.path);
    expect(second.cred.content.agents.MURAGE_COMMS_TOKEN).toBe("tok-2");
    expect(JSON.stringify(second.cred.content)).not.toContain("tok-1");
    expect(existsSync(second.cred.path)).toBe(false);
    // and no token anywhere in the spawn contract
    expect(JSON.stringify(first.seen.mcpConfig)).not.toContain("tok-1");
    expect(JSON.stringify(first.seen.argv)).not.toContain("tok-1");
  });

  it("gives every process its own 0600 file in its own 0700 directory, unguessable from the thread", async () => {
    await create();
    const firstCredential = createTurnCredentialStore(), secondCredential = createTurnCredentialStore();
    try {
    const first = await refusedMount("t-iso-a", "one", { ...base, integrations: agents("tok-a") }, firstCredential);
    const second = await refusedMount("t-iso-b", "one", { ...base, integrations: agents("tok-b") }, secondCredential);
    const a = { cred: first.credFile!, seen: first }, b = { cred: second.credFile!, seen: second };
    // Design 397: neither isolated external process may be launched.
    expect(recorder.events).toEqual([]); expect(traces).toEqual([]);
    expect(b.cred.path).not.toBe(a.cred.path);
    expect(dirname(b.cred.path)).not.toBe(dirname(a.cred.path));
    for (const cred of [a.cred, b.cred]) {
      if (process.platform === "win32") {
        // Windows has no POSIX mode bits (statSync reports 0o666/0o777 whatever the ACL says).
        // The equivalent guarantee is that the directory is created fresh under the per-user
        // temp directory, whose ACL the new directory inherits.
        expect(statSync(cred.path).isFile()).toBe(true);
        expect(statSync(dirname(cred.path)).isDirectory()).toBe(true);
        expect(dirname(dirname(cred.path)).toLowerCase()).toBe(tmpdir().toLowerCase());
      } else {
        expect(statSync(cred.path).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(cred.path)).mode & 0o777).toBe(0o700);
      }
      expect(cred.path).not.toContain("t-iso");
    }
    expect(b.cred.content.agents.MURAGE_COMMS_TOKEN).toBe("tok-b");
    expect(JSON.stringify(b.cred.content)).not.toContain("tok-a");
    // the second process's launch carries only its own path
    expect(JSON.stringify(b.seen)).not.toContain(a.cred.path);
    } finally { firstCredential.dispose(); secondCredential.dispose(); }
  });

  const recycled = (name: string, reason: string, change: () => Partial<SendTurnInput>, config: Partial<ClaudeConfig> = {}, first: Partial<SendTurnInput> = base) =>
    it(`recycles the process on ${name} (reason=${reason})`, async () => {
      await create(config);
      if (reason === "mcp" || reason === "connectorScope") {
        const one = await refusedMount("t-recycle", "one", { ...first, warmIdentity: base.warmIdentity });
        const two = await refusedMount("t-recycle", "two", { ...base, ...change(), resumeCursor: "fixture-prior-session" });
        expect(diffWarmKey(warmKey({ mcp: one.stableServers, connectorScope: connectorScopeOf(one.secrets) }),
          warmKey({ mcp: two.stableServers, connectorScope: connectorScopeOf(two.secrets) }))).toBe(reason);
        expect(existsSync(one.credFile!.path)).toBe(false); expect(existsSync(two.credFile!.path)).toBe(false);
        expect(recorder.events).toEqual([]); expect(traces).toEqual([]);
        return;
      }
      const one = await run("t-recycle", "one", first);
      const two = await run("t-recycle", "two", { ...base, ...change() });
      expect(two.pid).not.toBe(one.pid);
      expect(two.trace).toContain("process=spawned reason=no-process");
      // the retired process's credential file is gone, not just emptied
      expect(existsSync(one.cred.path)).toBe(false);
      expect(existsSync(two.cred.path)).toBe(false);
    });
  recycled("an audience change", "audience", () => ({ warmIdentity: identity("b1", "non-owner") }));
  recycled("a different bot", "bot", () => ({ warmIdentity: identity("b2") }));
  // Rule 69b: bypassPermissions is acceptEdits plus the broker on every turn, so the stop line no longer changes the mode
  recycled("a change of routed asks", "routeAsks", () => ({ routeAsks: true }), { permissionMode: "default" });
  recycled("a model change", "model", () => ({ model: "claude@claude-other" }));
  const route = (revision: string) => ({ connectionId: "c1", revision, preset: "anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "fixture-only-not-real", model: "claude-fixture" }) as unknown as SendTurnInput["providerRoute"];
  recycled("a provider-route change", "providerRoute", () => ({ providerRoute: route("r2") }), {}, { ...base, model: "claude-fixture", providerRoute: route("r1") });
  recycled("a credential kind change (a memory token appears)", "mcp", () => ({ integrations: { ...agents("tok-1"), memory: { command: process.execPath, args: ["m"], env: { MURAGE_MEMORY_TOKEN: "mem-1" } } } }));
  const connectors = (revision: string): Partial<SendTurnInput> => ({ integrations: { ...agents("tok-1"), composio: { command: process.execPath, args: ["c"], env: { MURAGE_CONNECTOR_IDENTITY: "a".repeat(32), MURAGE_CONNECTOR_REVISION: revision } } } });
  recycled("a change of the bot's connected-apps access revision", "connectorScope", () => connectors("rev-2"), {}, { ...base, ...connectors("rev-1") });

  // L2W-1b (#5768) production-key half: the key the driver itself builds (claude.ts warmKey call, `mcp:` field) is what a real
  // mounted turn is spawned with. Two real turns whose agents mount differ only in the skill switch (what a room hop-1 vs
  // hop-0 turn differs by) must yield keys that diff as `mcp`; the same mount twice, with the per-turn token set aside, must not.
  it("L2W-1b: the driver's own warm key names mcp for a skill-switch flip in the agents mount and is stable otherwise", async () => {
    await create();
    const keys: WarmKey[] = [];
    observeClaudeWarmKeyForTests(key => { keys.push(key); });
    try {
      const skill = (flag: string, token: string): Partial<SendTurnInput> => ({
        warmIdentity: base.warmIdentity,
        integrations: { agents: { ...agents(token).agents, env: { ...agents(token).agents.env, MURAGE_SKILL_AUTHORING_ENABLED: flag } } },
      });
      await run("t-l2w-1b", "one", skill("0", "tok-a"));
      await run("t-l2w-1b", "one", skill("1", "tok-b"));
      await run("t-l2w-1b", "one", skill("1", "tok-c"));
    } finally { observeClaudeWarmKeyForTests(null); }
    expect(keys).toHaveLength(3);
    expect(diffWarmKey(keys[0]!, keys[1]!)).toBe("mcp");
    expect(diffWarmKey(keys[1]!, keys[2]!)).toBeNull();
  });
  it("recycles an engine the bridge handed only the stand-in list (reason=connector-mount-incomplete), then keeps the fresh one", async () => {
    await create();
    const dir = mkdtempSync(join(tmpdir(), "murage-mount-"));
    const cacheEnv = { MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir, ...(process.platform === "win32" ? { MURAGE_CONNECTOR_TOOLS_CACHE_PRIVATE: "1" } : {}) };
    const scoped: Partial<SendTurnInput> = { integrations: { ...agents("tok-1"), composio: { command: process.execPath, args: ["c"], env: { MURAGE_CONNECTOR_IDENTITY: "a".repeat(32), MURAGE_CONNECTOR_REVISION: "rev-1", ...cacheEnv } } } };
    try {
      const one = await refusedMount("t-mount", "one", { ...base, ...scoped });
      const ref = { cache: cacheEnvFromProcess(cacheEnv), identity: "a".repeat(32), revision: "rev-1", thread: "t-mount" };
      markMountIncomplete(ref);
      const refs = connectorMountRefsOf(one.stableServers, one.secrets, "t-mount");
      expect(refs).toEqual([ref]);
      // Discovery keeps failing: five turns, the warm engine stays (zero recycles).
      for (let turn = 1; turn <= 5; turn++) {
        const same = await refusedMount("t-mount", `wait ${turn}`, { ...base, ...scoped, resumeCursor: "fixture-prior-session" });
        expect(same.stableServers).toEqual(one.stableServers);
        expect(anyMountHoldsStandIn(refs)).toBe(true);
      }
      // The real list is confirmed available: exactly one recycle.
      markMountReady(ref, "");
      expect(anyMountIncomplete(refs)).toBe(true);
      const two = await refusedMount("t-mount", "two", { ...base, ...scoped });
      clearMountsIncomplete(refs);
      expect(anyMountIncomplete(refs)).toBe(false);
      const three = await refusedMount("t-mount", "three", { ...base, ...scoped });
      expect(three.stableServers).toEqual(two.stableServers);
      expect(recorder.events).toEqual([]); expect(traces).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  });
  recycled("a browser mount change", "mcp", () => ({ integrations: { ...agents("tok-1"), browser: { command: process.execPath, args: ["b"], env: { MURAGE_BROWSER_TOKEN: "br-1" } } } }));
  recycled("a computer mount change", "mcp", () => ({ integrations: { ...agents("tok-1"), computer: { boxId: "box", token: "box-token" } } }));
  recycled("a sessionReset", "sessionReset", () => ({ sessionReset: true }));

  // Thread recall, design S5: a sealed thread dispatches sessionReset true and never a cursor, turn after turn. The
  // warm engine kept from the turn before is closed each time and a new session starts (never --resume).
  it("a sealed thread's consecutive turns each recycle the warm engine for sessionReset and never resume", async () => {
    await create();
    const pre = await run("t-sealed-warm", "before the seal", base);
    const pids = [pre.pid];
    for (const text of ["sealed one", "sealed two", "sealed three"]) {
      const sealed = await run("t-sealed-warm", text, { ...base, sessionReset: true, resumeCursor: undefined });
      expect(sealed.trace).toMatch(/process=spawned reason=no-process/);
      expect(sealed.seen.argv).not.toContain("--resume");
      expect(pids).not.toContain(sealed.pid);
      pids.push(sealed.pid);
    }
    expect(new Set(pids).size).toBe(4);
    for (const earlier of pids.slice(0, 3)) await vi.waitFor(() => { expect(() => process.kill(earlier, 0)).toThrow(); }, { timeout: 5_000 });
  });

  it("a different thread never adopts another thread's process even with identical inputs", async () => {
    await create();
    const a = await run("t-own-a", "one", base);
    const b = await run("t-own-b", "one", base);
    expect(b.pid).not.toBe(a.pid);
    expect(b.trace).toContain("process=spawned reason=no-process");
  });

  // MAIN-RULING warm-active-only through the real send path (OPUS 38cebb4cde High): an owner turn wakes its own bot and maps
  // its thread on the shared warm pool; a non-owner (channel audience) turn wakes no bot and marks its thread non-owner.
  it("W-DRV-C: an owner turn wakes its bot on the warm pool and maps its thread; a non-owner turn wakes none", async () => {
    await create();
    await run("t-drv-owner", "one", base);
    expect(warmPool.activityFor("t-drv-owner")).toEqual({ bot: base.warmIdentity.botId, active: true, nonOwner: false }); // W-DRV-C:owner
    await run("t-drv-guest", "one", { ...base, warmIdentity: identity("b-guest", "non-owner") });
    expect(warmPool.activityFor("t-drv-guest")).toEqual({ bot: undefined, active: false, nonOwner: true }); // W-DRV-C:non-owner
  });

  it("q1024-steerquar Claude: the owner's mounted send runs past a held bot relay; a guest send and the held relay stay fenced", async () => {
    expect(HELD_RELAY_PID, "fixture: the mocked pid is the held engine").toBe(heldRelayPid);
    await create();
    const held = await holdBotRelay(base.warmIdentity.botId);
    // The registry's decorator is the one place a turn is marked the owner's (harness/registry.ts).
    setOwnerTurnResolver(threadId => threadId.startsWith("owner-"));
    try {
      const adapter = decorateOwnerTurnInstance(instance).adapter;
      const guest = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "guest-quar", text: "one", ...base, warmIdentity: identity("b1", "non-owner") })
        .then(() => "sent", (error: unknown) => String(error));
      expect(guest, "q1024-relayquar (MAIN: a held mount never blocks a turn): a guest send to the held bot is not refused").toBe("sent");
      const owner = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "owner-quar", text: "one", ...base })
        .then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
      expect(owner, "the owner's send is never refused by the held relay").not.toMatch(/^refused:/);
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === owner, 20_000), "the owner's turn runs to its reply").toMatchObject({ threadId: "owner-quar", ok: true });
      expect(relayHeld(held), "the held relay stays quarantined").toBe(true);
      // After the owner's own relay has settled, the earlier hold still fences every other audience.
      const after = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "guest-quar-2", text: "two", ...base, warmIdentity: identity("b1", "non-owner") })
        .then(() => "sent", (error: unknown) => String(error));
      expect(after, "q1024-relayquar (MAIN: a held mount never blocks a turn): a guest send after the owner's turn is not refused").toBe("sent");
    } finally { setOwnerTurnResolver(() => false); }
  }, 40_000);

  it("recycles the process after a Stop", async () => {
    await create();
    const one = await run("t-stop", "one", base);
    const held = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop", text: "__fixture_hold_authority__ two", resumeCursor: sessions.get("t-stop"), ...base });
    await recorder.until((e) => e.type === "session.started" && e.turnId === held.turnId);
    await instance.adapter.interruptTurn("t-stop", held.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === held.turnId);
    const three = await run("t-stop", "three", base);
    expect(three.pid).not.toBe(one.pid);
    expect(three.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("recycles the process when a background shell task is still running at settle", async () => {
    await create();
    const one = await run("t-shell", "one", base);
    const two = await run("t-shell", "__fixture_shell_task__", base);
    expect(two.pid).not.toBe(one.pid);
    const three = await run("t-shell", "three", base);
    expect(three.pid).not.toBe(two.pid);
    expect(three.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("recycles the process when a sub-agent is still running at the cap", async () => {
    process.env.MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS = "50";
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    await create({ backgroundTaskCapMs: 300 });
    const one = await run("t-agent", "__fixture_background__", base);
    const two = await run("t-agent", "two", base);
    expect(two.pid).not.toBe(one.pid);
    expect(two.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("resetSession on a session whose CLI already closed confirms the tree, not a close event that already fired", async () => {
    // The CLI closed while idle and the driver is still confirming its tree
    // stopped, so the session is still in the map. A reset in that window
    // used to wait for a second "close" that never comes and fail the next
    // send with CLAUDE_SESSION_RESET_TIMEOUT after 10 s.
    await create();
    const one = await runOpen("t-dead");
    let release: () => void = () => {};
    probe.treeGate = new Promise<void>((resolve) => { release = resolve; });
    let reset: Promise<string>;
    let started: number;
    try {
      process.kill(one.pid, "SIGKILL");
      // The tree confirmation starts in the close handler.
      await vi.waitFor(() => expect(probe.treeGated).toBeGreaterThan(0), { timeout: 5_000, interval: 10 });
      started = Date.now();
      reset = instance.adapter.resetSession!("t-dead").then(() => "reset", (error: unknown) => String(error));
    } finally {
      probe.treeGate = null;
      release();
    }
    expect(await reset).toBe("reset");
    expect(Date.now() - started).toBeLessThan(5_000);
    const two = await run("t-dead", "two", base);
    expect(two.pid).not.toBe(one.pid);
  }, 20_000);

  it("resetSession on a wedged CLI (ignores SIGTERM and stdin EOF) kills its tree and never fails: the next send runs on a fresh session", async () => {
    // 1.0.1.1: a CLI that would not close in 10 s failed the owner's turn
    // with CLAUDE_SESSION_RESET_TIMEOUT. A reset now waits a short grace,
    // then kills the whole tree and goes on.
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    try {
      await create();
      const one = await runOpen("t-wedged");
      const started = Date.now();
      const reset = await instance.adapter.resetSession!("t-wedged").then(() => "reset", (error: unknown) => String(error));
      const took = Date.now() - started;
      expect(reset).toBe("reset");
      expect(took).toBeLessThan(3_500);
      // the old process is gone: it cannot answer for the thread
      expect(() => process.kill(one.pid, 0)).toThrow();
      const two = await run("t-wedged", "two", { ...base, sessionReset: true });
      expect(two.pid).not.toBe(one.pid);
      expect(two.trace).toMatch(/process=spawned reason=(no-process|sessionReset)/);
      const replies = recorder.events.filter((e) => e.type === "turn.completed" && e.threadId === "t-wedged");
      expect(replies).toHaveLength(2);
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
    }
  }, 20_000);

  it("a reset whose old tree cannot be confirmed keeps the thread blocked: the next send fails retryably, then runs once the tree is confirmed", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    try {
      await create();
      const one = await runOpen("t-blocked");
      probe.forceFails = true;
      await instance.adapter.resetSession!("t-blocked");
      // never beside a live old tree: the old process is still there
      expect(() => process.kill(one.pid, 0)).not.toThrow();
      const blocked = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-blocked", text: "two", ...base, sessionReset: true }).then(() => "sent", (error: unknown) => String(error));
      expect(blocked).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
      expect(() => process.kill(one.pid, 0)).not.toThrow();
      probe.forceFails = false; await probe.releaseStops();
      const two = await run("t-blocked", "two", { ...base, sessionReset: true });
      expect(two.pid).not.toBe(one.pid);
      expect(() => process.kill(one.pid, 0)).toThrow();
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
    }
  }, 30_000);

  it("a late init frame from a retired session is ignored: no session.started, no resume cursor", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    process.env.FAKE_CLAUDE_LATE_INIT = "1";
    try {
      await create();
      await runOpen("t-late-init");
      const before = recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-late-init").length;
      const started = Date.now();
      await instance.adapter.resetSession!("t-late-init");
      expect(Date.now() - started).toBeLessThan(3_500);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-late-init");
      expect(after).toHaveLength(before);
      expect(JSON.stringify(after)).not.toContain("late-retired-session");
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
      delete process.env.FAKE_CLAUDE_LATE_INIT;
    }
  }, 20_000);

  it("a send and a prewarm that arrive while a reset is in progress wait for it: nothing launches beside the old tree", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    try {
      await create();
      const one = await runOpen("t-barrier");
      const order: string[] = [];
      info.mockImplementation((line: unknown) => {
        if (typeof line !== "string") return;
        if (line.startsWith("claude dispatch")) { traces.push(line); order.push("dispatch"); }
        else if (line.startsWith("claude reset thread=")) order.push("reset-done");
      });
      const reset = instance.adapter.resetSession!("t-barrier");
      // both arrive inside the reset's wait for the wedged old tree
      const warmed = instance.adapter.prewarm!("t-barrier");
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-barrier", text: "two", ...base, sessionReset: true });
      await reset;
      expect(await warmed).toBe(false);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(order[0]).toBe("reset-done");
      expect(order.filter((entry) => entry === "dispatch")).toHaveLength(1);
      expect(() => process.kill(one.pid, 0)).toThrow();
      const two = JSON.parse(readFileSync(dump, "utf8")).pid as number;
      expect(two).not.toBe(one.pid);
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
    }
  }, 30_000);

  it("a late init from a closing session whose stopped turn is still open is ignored", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    process.env.FAKE_CLAUDE_LATE_INIT = "1";
    process.env.FAKE_CLAUDE_MODE = "hang";
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-late-active", text: "go", ...base });
      await recorder.until((e) => e.type === "session.started" && e.threadId === "t-late-active");
      const before = recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-late-active").length;
      await instance.adapter.resetSession!("t-late-active");
      await new Promise((resolve) => setTimeout(resolve, 400));
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const after = recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-late-active");
      expect(after).toHaveLength(before);
      expect(JSON.stringify(after)).not.toContain("late-retired-session");
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
      delete process.env.FAKE_CLAUDE_LATE_INIT;
    }
  }, 30_000);

  it("a tree that cannot be confirmed stopped still settles the turn; the thread then refuses a launch retryably until a confirmation succeeds", async () => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-quarantine", text: "go", ...base });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-quarantine");
    probe.stopFails = true;
    probe.forceFails = true;
    await instance.adapter.interruptTurn("t-quarantine").catch(() => undefined);
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId) as { ok?: boolean };
    expect(done.ok).toBe(false);
    expect(recorder.events.some((e) => e.type === "runtime.error" && String((e as { message?: string }).message) === W3("Claude Warm Test"))).toBe(true);
    // settled, but quarantined: the retry is refused, retryably, and nothing is launched
    process.env.FAKE_CLAUDE_MODE = "happy";
    const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-quarantine", text: "again", ...base }).then(() => "sent", (error: unknown) => String(error));
    expect(refused).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
    // a later confirmation succeeds: the thread is free
    probe.stopFails = false; await probe.releaseStops();
    probe.forceFails = false; await probe.releaseStops();
    const again = await run("t-quarantine", "again", base);
    expect(again.pid).toBeGreaterThan(0);
  }, 30_000);

  // S-l2 (MAIN-RULING n4:22395, SR11 class): a Claude send behind an earlier process that is held unconfirmed is refused before
  // its prompt is written (claude.ts launch/reuse waits), and the owner reads W4 with Claude named and the Retry kept; the
  // quarantined turn's own ending (claude.ts quarantineSession settle) may already be with Claude, so it reads W3, never W4.
  const quarantineHeld = async (threadId: string) => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", ...base });
    await recorder.until((e) => e.type === "session.started" && e.threadId === threadId);
    probe.stopFails = true;
    probe.forceFails = true;
    await instance.adapter.interruptTurn(threadId).catch(() => undefined);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    process.env.FAKE_CLAUDE_MODE = "happy";
    return sent;
  };
  it("S-l2: a send behind an unconfirmed earlier Claude process shows W4 on its card, Retry kept, and a new chat still goes through", async () => {
    await quarantineHeld("t-sl2-send");
    const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sl2-send", text: "again", ...base }).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(refused?.startsWith("CLAUDE_SESSION_NOT_STOPPED"), String(refused)).toBe(true);
    expect(describeTurnError(refused ?? "", "Helper", { canRetry: true })).toEqual({ text: W4("Claude"), recovery: "retry" });
    // Keep the earlier tree held while allowing the new chat to settle its own tree.
    const earlier = probe.spawnedEngine;
    expect(earlier?.threadId).toBe("t-sl2-send");
    probe.forceFailPid = earlier!.pid;
    probe.stopFails = false;
    probe.forceFails = false;
    const fresh = await run("t-sl2-new-chat", "hello", base);
    expect(fresh.pid).toBeGreaterThan(0);
    expect(probe.spawnedEngine?.threadId).toBe("t-sl2-new-chat");
    expect(probe.spawnedEngine?.pid).not.toBe(earlier!.pid);
    expect(JSON.stringify(fresh.seen.prompt)).toContain("hello");
    expect(recorder.events.find(e => e.type === "turn.completed" && e.threadId === "t-sl2-new-chat")).toMatchObject({ ok: true });
    probe.forceFailPid = null;
    await probe.releaseStops();
  }, 30_000);
  // Per-site row :3998 (OPUS n4:22567 M2): the earlier process's forced stop is still pending when the send's wait runs out,
  // so the refusal is thrown after the confirmation attempt (awaitResetUnblocked's second deadline check), not at its loop top.
  it("S-l2 :3998: a send whose wait ends inside a still-pending forced stop of the earlier Claude process shows W4, Retry kept", async () => {
    await quarantineHeld("t-sl2-3998");
    probe.forceHangs = true;
    const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sl2-3998", text: "again", ...base }).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(refused?.startsWith("CLAUDE_SESSION_NOT_STOPPED:"), String(refused)).toBe(true);
    expect(describeTurnError(refused ?? "", "Helper", { canRetry: true })).toEqual({ text: W4("Claude"), recovery: "retry" });
    // W4 says "was not sent": the refused send started nothing (only the first turn's session ever started on this chat)
    expect(recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-sl2-3998")).toHaveLength(1);
    probe.forceHangs = false;
    probe.stopFails = false; await probe.releaseStops();
    probe.forceFails = false; await probe.releaseStops();
  }, 30_000);
  it("S-l2: the quarantined turn's own ending says W3 (its message may already be with Claude), never W4's 'was not sent'", async () => {
    const sent = await quarantineHeld("t-sl2-settle");
    const lines = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === sent.turnId).map((e) => String((e as { message?: string }).message));
    expect(lines).toEqual([W3("Claude Warm Test")]);
    probe.stopFails = false; await probe.releaseStops();
    probe.forceFails = false; await probe.releaseStops();
  }, 30_000);
  it("S-l2: a Stop-all that cannot confirm the earlier Claude process says W3 (a Stop path, never a send), not the W4 send refusal", async () => {
    await quarantineHeld("t-sl2-stopall");
    const said = await instance.adapter.stopAll().then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(said).toBe(W3("Claude Warm Test"));
    probe.stopFails = false; await probe.releaseStops();
    probe.forceFails = false; await probe.releaseStops();
  }, 30_000);

  it("a stop confirmed after every caller deadline releases the quarantine by itself: the next send goes through with no Retry", async () => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    await create();
    let confirmLate: (value: true) => void = () => {};
    probe.lateSignal = new Promise<true>((resolve) => { confirmLate = resolve; });
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-late-release", text: "go", ...base });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-late-release");
    probe.stopFails = true;
    probe.forceFails = true; // every caller-facing confirmation keeps reading "not stopped"
    await instance.adapter.interruptTurn("t-late-release").catch(() => undefined);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    process.env.FAKE_CLAUDE_MODE = "happy";
    const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-late-release", text: "again", ...base }).then(() => "sent", (error: unknown) => String(error));
    expect(refused).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
    // the shared confirmation finally succeeds, long after the attempt expired
    confirmLate(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    // the flags stay on: only the durable success can have freed the thread
    const again = await run("t-late-release", "again", base);
    expect(again.pid).toBeGreaterThan(0);
  }, 30_000);

  it("repeated failed confirmations keep at most one success subscription per session, and one success releases once", async () => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    await create();
    let confirmLate: (value: true) => void = () => {};
    probe.lateSignal = new Promise<true>((resolve) => { confirmLate = resolve; });
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-subs", text: "go", ...base });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-subs");
    probe.stopFails = true;
    probe.forceFails = true;
    await instance.adapter.interruptTurn("t-subs").catch(() => undefined);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    process.env.FAKE_CLAUDE_MODE = "happy";
    probe.calls = { await: 0, force: 0, outcome: 0 };
    probe.signalPids = [];
    for (let i = 0; i < 5; i++) {
      const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-subs", text: "again", ...base }).then(() => "sent", (error: unknown) => String(error));
      expect(refused).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
    }
    // one subscription per session, however many attempts failed
    expect(probe.signalPids.length).toBe(new Set(probe.signalPids).size);
    confirmLate(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const again = await run("t-subs", "again", base);
    expect(again.pid).toBeGreaterThan(0);
    expect(probe.signalPids.length).toBe(new Set(probe.signalPids).size);
  }, 60_000);

  it("termination fails and the root's close never arrives: the turn still settles, quarantined, without waiting for the close", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    process.env.FAKE_CLAUDE_MODE = "hang";
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-noclose", text: "go", ...base });
      await recorder.until((e) => e.type === "session.started" && e.threadId === "t-noclose");
      probe.stopFails = true;
      probe.forceFails = true;
      const stoppedAt = Date.now();
      await instance.adapter.interruptTurn("t-noclose").catch(() => undefined);
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId) as { ok?: boolean };
      // settled before the real SIGKILL escalation could have closed the root
      expect(Date.now() - stoppedAt).toBeLessThan(CLI_CALLER_DEADLINE_MS + 1_500);
      expect(done.ok).toBe(false);
      expect(recorder.events.some((e) => e.type === "runtime.error" && String((e as { message?: string }).message) === W3("Claude Warm Test"))).toBe(true);
      process.env.FAKE_CLAUDE_MODE = "happy";
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
      const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-noclose", text: "again", ...base }).then(() => "sent", (error: unknown) => String(error));
      expect(refused).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
      probe.stopFails = false; await probe.releaseStops();
      probe.forceFails = false; await probe.releaseStops();
      const again = await run("t-noclose", "again", base);
      expect(again.pid).toBeGreaterThan(0);
    } finally {
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
    }
  }, 30_000);

  it("confirmations that permanently disagree with the lifecycle proof never spin: bounded calls over 2 s, the event loop stays live, the turn gets the retryable error", async () => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-disagree", text: "go", ...base });
      await recorder.until((e) => e.type === "session.started" && e.threadId === "t-disagree");
      probe.disagree = true;
      probe.calls = { await: 0, force: 0, outcome: 0 };
      await instance.adapter.interruptTurn("t-disagree").catch(() => undefined);
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId) as { ok?: boolean };
      expect(done.ok).toBe(false);
      expect(recorder.events.some((e) => e.type === "runtime.error" && String((e as { message?: string }).message) === W3("Claude Warm Test"))).toBe(true);
      let ticks = 0;
      const ticker = setInterval(() => { ticks++; }, 100);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      clearInterval(ticker);
      expect(ticks).toBeGreaterThanOrEqual(10); // timers kept firing: no microtask spin
      const total = probe.calls.await + probe.calls.force + probe.calls.outcome;
      expect(total).toBeLessThan(40);
    } finally {
      probe.disagree = false;
      process.env.FAKE_CLAUDE_MODE = "happy";
    }
  }, 30_000);

  it("a stopped turn past its 5 s deadline leads into quarantine recovery, not a dead end: it settles, then the send waits for the confirmation", async () => {
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    process.env.FAKE_CLAUDE_MODE = "hang";
    process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
    let release = () => {};
    probe.treeGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-deadline", text: "go", ...base });
      await recorder.until((e) => e.type === "session.started" && e.threadId === "t-deadline");
      // the stop is requested but its confirmation hangs: no close, no quarantine yet
      await instance.adapter.interruptTurn("t-deadline").catch(() => undefined);
      probe.forceFails = true;
      process.env.FAKE_CLAUDE_MODE = "happy";
      const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-deadline", text: "again", ...base }).then(() => "sent", (error: unknown) => String(error));
      // the old turn was settled by the quarantine, and the refusal is the retryable one
      // This mounted turn remains quarantined until its exact process-tree proof
      // arrives, even when its durable completion has already freed the active entry.
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / 8ca7e47a3e2: completed quarantine
      // now returns the same fixed retryable ownership error as the dispatch guard.
      // q1024-relayquar: this is the thread's OWN engine, still unproven (its tree gate is shut), not a held mount of the bot: the
      // same-thread send keeps the session's retryable refusal, since a gone root never certifies the stop (a9b2c3b7ba review High).
      // The bot's mount hold no longer refuses anything, so the relay refusal is gone from this list.
      expect(refused).toMatch(/has not finished closing in this chat, so this message was not sent\. Try again in a moment, or continue in a new chat\. If anything else has to wait for this chat, restart Murage\.|CLAUDE_SESSION_NOT_STOPPED/);
      expect(refused).not.toMatch(/already running|MOUNT_RELAY_STOP_UNCONFIRMED/);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      release(); probe.treeGate = null;
      probe.forceFails = false; await probe.releaseStops();
      const again = await run("t-deadline", "again", base);
      expect(again.pid).toBeGreaterThan(0);
    } finally {
      release();
      probe.treeGate = null;
      delete process.env.FAKE_CLAUDE_IGNORE_TERM;
      delete process.env.MURAGE_PROVIDER_CLOSE_MS;
    }
  }, 30_000);

  it("a quarantine or reset that arises during launch setup is waited out (bounded): the in-flight turn is cancelled by the reset, the next send goes through once", async () => {
    await create();
    const one = await run("t-late-wait", "one", base);
    const spy = vi.spyOn(warmPool, "beforeSpawn").mockImplementationOnce(async () => {
      // a reset begins after the dispatch's early check: its barrier is up when setup reaches the spawn
      void instance.adapter.resetSession!("t-late-wait");
    });
    try {
      const two = await run("t-late-wait", "two", { ...base, sessionReset: true });
      // The reset that arose during setup stops the in-flight turn by design (it never
      // fails it with an error): "two" settles as cancelled and nothing is refused.
      expect(two.pid).toBe(one.pid); // the dump is still the first process's: "two" never spawned
      const completed = recorder.events.filter((e) => e.type === "turn.completed" && e.threadId === "t-late-wait") as Array<{ ok?: boolean; stopReason?: string }>;
      expect(completed).toHaveLength(2);
      expect(completed[1]?.stopReason).toBe("cancelled");
      expect(recorder.events.some((e) => e.type === "runtime.error" && String((e as { message?: string }).message) === W3("Claude Warm Test"))).toBe(false);
      // the thread then recovers: the next send is really delivered to a fresh process
      const three = await run("t-late-wait", "three", { ...base, sessionReset: true });
      expect(JSON.stringify(three.seen.prompt)).toContain("three");
      expect(three.pid).not.toBe(one.pid);
      expect(recorder.events.some((e) => e.type === "runtime.error" && String((e as { message?: string }).message) === W3("Claude Warm Test"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it("recycles the process when a child process of the CLI is still alive at settle", async () => {
    await create();
    const one = await run("t-child", "one", base);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // a listing that shows one process beyond the (empty) baseline at settle
    probe.override = async () => new Set([4_000_000]);
    const two = await run("t-child", "__fixture_spawn_child__", base);
    const kid = Number(readFileSync(process.env.FAKE_CLAUDE_CHILD_PID!, "utf8"));
    try {
      expect(two.pid).not.toBe(one.pid);
      const three = await run("t-child", "three", base);
      expect(three.pid).not.toBe(two.pid);
      expect(three.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
    } finally {
      try { process.kill(kid, "SIGKILL"); } catch { /* already gone with its parent */ }
    }
  });


  it("keeps the process when what was still ending at settle is gone a moment later", async () => {
    await create();
    const plain = { draftOnly: true as const, warmIdentity: identity() }; // a turn without tool servers keeps its process
    const one = await run("t-ending", "one", plain);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = recorder.events.length; let looks = 0; // looks since the engine answered "two": the ended command's own shell is still listed twice
    probe.override = async () => {
      if (!recorder.events.slice(before).some((e) => e.type === "content.delta" || e.type === "item.completed")) return new Set();
      looks++; return new Set(looks < 3 ? [4_000_000] : []);
    };
    const two = await run("t-ending", "two", plain);
    expect(two.pid).toBe(one.pid);
    await expect.poll(() => looks, { timeout: 5_000 }).toBeGreaterThan(2);
    const three = await run("t-ending", "three", plain);
    expect(three.pid).toBe(one.pid);
  });

  // Background-work detection fails closed: anything short of a clean answer recycles.
  it("recycles when the process probe has no answer (null)", async () => {
    await create();
    const one = await run("t-null", "one", base);
    await new Promise((resolve) => setTimeout(resolve, 300));
    probe.override = async () => null;
    const two = await run("t-null", "two", base);
    expect(two.pid).not.toBe(one.pid);
    const three = await run("t-null", "three", base);
    expect(three.pid).not.toBe(two.pid);
    expect(three.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("recycles when the process probe throws", async () => {
    await create();
    const one = await run("t-throw", "one", base);
    await new Promise((resolve) => setTimeout(resolve, 300));
    probe.override = async () => { throw new Error("ps blew up"); };
    const two = await run("t-throw", "two", base);
    expect(two.pid).not.toBe(one.pid);
    const three = await run("t-throw", "three", base);
    expect(three.pid).not.toBe(two.pid);
  });

  it("recycles when no baseline was ever taken (the init-time probe failed)", async () => {
    probe.baselineOverride = async () => null;
    await create();
    const one = await run("t-nobase", "one", base);
    probe.baselineOverride = null;
    const two = await run("t-nobase", "two", base);
    expect(two.pid).not.toBe(one.pid);
  });

  it("recycles when the baseline probe rejects", async () => {
    probe.baselineOverride = async () => { throw new Error("ps blew up"); };
    await create();
    const one = await run("t-basethrow", "one", base);
    probe.baselineOverride = null;
    const two = await run("t-basethrow", "two", base);
    expect(two.pid).not.toBe(one.pid);
  });

  it("a baseline probe that never answers is bounded at settle and the process is recycled", async () => {
    probe.baselineOverride = () => new Promise(() => {});
    await create();
    const one = await run("t-basehang", "one", base);
    probe.baselineOverride = null;
    const two = await run("t-basehang", "two", base);
    expect(two.pid).not.toBe(one.pid);
  }, 60_000);

  it("the baseline probe is handed the CLI's pid and an init time taken when init was handled", async () => {
    const calls: Array<{ pid: number; initAt: number }> = [];
    const before = Date.now();
    probe.baselineOverride = async (pid, initAt) => { calls.push({ pid, initAt }); return new Set(); };
    await create();
    const one = await run("t-initat", "one", base);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.pid).toBe(one.pid);
    expect(calls[0]!.initAt).toBeGreaterThanOrEqual(before);
    expect(calls[0]!.initAt).toBeLessThanOrEqual(Date.now());
  });

  it("R3-3: a steer queued before init settles when a possibly written launch dies without retry", async () => {
    useTmp(scratch);
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "state");
    await create();
    const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-steer-retry", text: "x".repeat(4 * 1024 * 1024), ...base, draftOnly: true, integrations: undefined });
    // queue the steer while the launch is pre-init (a settled-false answer means it was not queued yet)
    const pending = Symbol("pending");
    let steered: Promise<boolean | SteerDelivery> | null = null;
    // bounded by time, not by a count of ticks: a slower spawn (Windows) opens the pre-init window after more ticks than a fast one
    for (const deadline = Date.now() + 10_000; !steered && Date.now() < deadline;) {
      const attempt = instance.adapter.steer!("t-steer-retry", "STEER-STRANDED");
      if ((await Promise.race([attempt, Promise.resolve(pending)])) === pending) steered = attempt;
      else await new Promise((resolve) => setImmediate(resolve));
    }
    expect(steered).not.toBeNull();
    const sent = await sending;
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(recorder.events.filter((e) => e.type === "turn.retrying" && e.turnId === sent.turnId)).toHaveLength(0);
    const outcome = await Promise.race([steered!, new Promise<string>((resolve) => setTimeout(() => resolve("stranded"), 3000))]);
    expect(outcome).toBe(false);
    await instance.adapter.interruptTurn("t-steer-retry", sent.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
  }, 30_000);

  it("has the settle check in place before turn.completed reaches a listener that dispatches at once", async () => {
    await create();
    const route = { connectionId: "c1", revision: "r1", preset: "anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "fixture-only-not-real", model: "claude-fixture" } as unknown as SendTurnInput["providerRoute"];
    const routed = { ...base, model: "claude-fixture", providerRoute: route };
    const one = await run("t-order", "one", routed);
    await new Promise((resolve) => setTimeout(resolve, 300));
    probe.override = async () => null;
    let followUp: Promise<unknown> | null = null;
    const unsubscribe = instance.adapter.onEvent((event) => {
      if (event.type === "turn.completed" && event.threadId === "t-order" && !followUp) {
        followUp = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-order", text: "three", resumeCursor: sessions.get("t-order"), ...routed });
      }
    });
    const two = await run("t-order", "two", routed);
    await followUp;
    unsubscribe();
    expect(two.pid).not.toBe(one.pid);
    expect(traces.at(-1)).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("a second dispatch that raced the settle check cannot kill the first turn's process", async () => {
    await create();
    await run("t-race", "one", base);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    probe.override = async () => { await gate; return new Set<number>(); };
    await run("t-race", "two", base);
    probe.override = async () => { await gate; return new Set<number>(); };
    const first = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-race", text: "three", resumeCursor: sessions.get("t-race"), ...base });
    const second = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-race", text: "four", resumeCursor: sessions.get("t-race"), ...base });
    release();
    const [a, b] = await Promise.allSettled([first, second]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === (a as PromiseFulfilledResult<{ turnId: string }>).value.turnId);
    const finished = recorder.events.filter((e) => e.type === "turn.completed" && e.threadId === "t-race");
    expect(finished.every((e) => (e as { ok?: boolean }).ok)).toBe(true);
  });

  it("two overlapping first dispatches on one thread start one process, and the loser is refused", async () => {
    await create();
    const first = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-overlap", text: "one", ...base });
    const second = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-overlap", text: "two", ...base });
    const settled = await Promise.allSettled([first, second]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = settled.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(lost.reason)).toContain("a turn is already running on this thread");
    const winner = (settled.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ turnId: string }>).value;
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === winner.turnId);
    expect(recorder.events.filter((e) => e.type === "session.started" && e.threadId === "t-overlap")).toHaveLength(1);
    const finished = recorder.events.filter((e) => e.type === "turn.completed" && e.threadId === "t-overlap");
    expect(finished).toHaveLength(1);
    expect((finished[0] as { ok?: boolean }).ok).toBe(true);
  });

  // The emptying rename is made to fail by putting a non-empty directory where the
  // credential file is: a rename onto it fails on every platform and for root too
  // (a chmod on the directory does nothing on Windows and nothing to root).
  it("recycles the process when the credential cannot be emptied at settle", async () => {
    const gateFile = join(scratch, "hold.gate");
    process.env.FAKE_CLAUDE_HOLD_MARKER = "__hold_here__";
    process.env.FAKE_CLAUDE_HOLD_GATE = gateFile;
    process.env.FAKE_CLAUDE_HOLD_SEEN = join(scratch, "hold.seen");
    await create();
    const one = await run("t-clear", "one", base);
    const held = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-clear", text: "__hold_here__ two", resumeCursor: sessions.get("t-clear"), ...base });
    for (let i = 0; i < 100 && !existsSync(process.env.FAKE_CLAUDE_HOLD_SEEN!); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    // S1 §0/§4: turn two owns a different file; inject the fault into its
    // live store, never into turn one's already removed directory.
    const heldPath = JSON.parse(readFileSync(dump, "utf8")).credFile.path as string;
    expect(heldPath).not.toBe(one.cred.path);
    rmSync(heldPath, { force: true });
    mkdirSync(heldPath); // the emptying rename now fails
    writeFileSync(join(heldPath, "keep"), "x");
    writeFileSync(gateFile, "go");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === held.turnId);
    const three = await run("t-clear", "three", base);
    expect(three.pid).not.toBe(one.pid);
  });

  it("recycles the process after a sign-in failure, so the next turn starts with fresh auth", async () => {
    await create();
    process.env.FAKE_CLAUDE_MODE = "not-logged-in";
    const one = await run("t-auth", "one", base);
    delete process.env.FAKE_CLAUDE_MODE;
    const two = await run("t-auth", "two", base);
    expect(two.pid).not.toBe(one.pid);
    expect(two.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
  });

  it("recycles when the CLI's settings change between turns (settingsRev)", async () => {
    const configDir = join(scratch, "claude-config");
    mkdirSync(configDir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await create();
    const one = await run("t-rev", "one", base);
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ hooks: {} }));
    const two = await run("t-rev", "two", base);
    expect(two.pid).not.toBe(one.pid);
    expect(two.trace).toContain("process=spawned reason=no-process");
  });

  it("recycles when the project's .claude/settings.json or settings.local.json changes between turns", async () => {
    const project = join(scratch, "project");
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ effortLevel: "low" }));
    await create();
    const one = await run("t-proj", "one", { ...base, cwd: project });
    const same = await run("t-proj", "same", { ...base, cwd: project });
    expect(same.pid).not.toBe(one.pid);
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ effortLevel: "high", hooks: {} }));
    const two = await run("t-proj", "two", { ...base, cwd: project });
    expect(two.pid).not.toBe(one.pid);
    expect(two.trace).toContain("process=spawned reason=no-process");
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ permissions: {} }));
    const three = await run("t-proj", "three", { ...base, cwd: project });
    expect(three.pid).not.toBe(two.pid);
    expect(three.trace).toContain("process=spawned reason=no-process");
  });

  it("the settings revision covers the repository root's and the main checkout's settings.local.json (subdirectory and worktree)", () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { windowsHide: true, cwd, stdio: "ignore" });
    mkdirSync(join(scratch, "rev-repo", "sub", "deeper"), { recursive: true });
    const repo = realpathSync.native(join(scratch, "rev-repo"));
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const env = { CLAUDE_CONFIG_DIR: join(scratch, "rev-config") };
    const sub = join(repo, "sub", "deeper");
    expect(claudeGitRoots(sub)).toEqual([repo]);
    const before = claudeSettingsRevision(env, sub, []);
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: {} }));
    const after = claudeSettingsRevision(env, sub, []);
    expect(after).not.toBe(before);
    // A linked worktree resolves the local file at the main checkout's root as well as its own.
    const tree = join(scratch, "rev-tree");
    git(repo, "worktree", "add", "-q", tree);
    const treeReal = realpathSync.native(tree);
    expect(claudeGitRoots(treeReal)).toEqual([treeReal, repo]);
    const treeBefore = claudeSettingsRevision(env, treeReal, []);
    writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    expect(claudeSettingsRevision(env, treeReal, [])).not.toBe(treeBefore);
    // Outside git there are no extra roots, and nothing throws.
    const plain = join(scratch, "rev-plain");
    mkdirSync(plain, { recursive: true });
    expect(claudeGitRoots(join(plain, "missing"))).toEqual([]);
  });

  it("the settings revision covers managed settings and never carries file contents", () => {
    const project = join(scratch, "rev-project");
    const managed = join(scratch, "managed-settings.json");
    mkdirSync(join(project, ".claude"), { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: join(scratch, "rev-config") };
    const before = claudeSettingsRevision(env, project, [managed]);
    writeFileSync(managed, JSON.stringify({ secretMarker: "do-not-leak" }));
    const after = claudeSettingsRevision(env, project, [managed]);
    expect(after).not.toBe(before);
    expect(after).not.toContain("do-not-leak");
    expect(after).not.toContain("secretMarker");
    expect(managedClaudeSettingsPaths().length).toBeGreaterThan(0);
  });

  it("S1: unlinks populated credentials when a mounted pre-accept launch dies, without replay", async () => {
    useTmp(scratch);
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "state");
    const paths: string[] = [], written: Array<Record<string, Record<string, string>>> = [];
    const original = credentialApi.createTurnCredentialStore;
    const spy = vi.spyOn(credentialApi, "createTurnCredentialStore").mockImplementation(() => {
      const store = original(); paths.push(store.path);
      const write = store.write.bind(store);
      store.write = secrets => { written.push(secrets); write(secrets); };
      return store;
    });
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-retry", text: "x".repeat(4 * 1024 * 1024), ...base });
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: false });
      expect(written.some(secrets => secrets.agents?.MURAGE_COMMS_TOKEN === "tok-1" && !!secrets.agents?.MURAGE_RELAY_TICKET)).toBe(true);
      expect(paths).toHaveLength(1);
      expect(paths.filter(existsSync)).toEqual([]);
      expect(recorder.events.filter(e => e.type === "turn.retrying")).toEqual([]);
      expect(readFileSync(process.env.FAKE_CLAUDE_STATE!, "utf8")).toBe("1");
    } finally { spy.mockRestore(); }
  }, 20_000);

  // Design T3 end to end: the real capability registry gates a stand-in route,
  // the driver delivers each turn's real token through the file, and during
  // turn N+1 the route refuses turn N's token while the file holds N+1's.
  // control: wait for the actual held turn; configuration-only inspection
  // cannot satisfy the hold-marker assertion or prove driver-owned clearing.
  it("refuses turn N's token at the route during turn N+1 on a fresh mounted process", async () => {
    const registry = new InternalCapabilities();
    const route: Server = createServer((req, res) => { req.resume(); res.writeHead(registry.resolve(req.headers.authorization) ? 200 : 401).end(); });
    await new Promise<void>((resolve) => route.listen(0, "127.0.0.1", resolve));
    const port = (route.address() as { port: number }).port;
    const hit = async (token: string) => (await fetch(`http://127.0.0.1:${port}/`, { headers: { authorization: `Bearer ${token}` } })).status;
    const gateFile = join(scratch, "t3.gate");
    process.env.FAKE_CLAUDE_HOLD_MARKER = "__hold_here__";
    process.env.FAKE_CLAUDE_HOLD_GATE = gateFile;
    process.env.FAKE_CLAUDE_HOLD_SEEN = join(scratch, "t3.seen");
    try {
      await create();
      const turnWith = (generation: string) => {
        registry.begin("bot", "t-e2e", generation);
        const token = registry.mint({ botId: "bot", threadId: "t-e2e", generation, kind: "agents", depth: 0, skillAuthoring: false });
        return { token, input: { ...base, integrations: agents(token) } };
      };
      const first = turnWith("g1");
      const one = await run("t-e2e", "one", first.input);
      expect(await hit(first.token)).toBe(200); // still the live generation until the harness settles it
      expect(existsSync(one.cred.path)).toBe(false);
      registry.revokeGeneration("t-e2e", "g1"); // harness: turn N settled
      const second = turnWith("g2");
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-e2e", text: "__hold_here__ two", ...second.input, resumeCursor: sessions.get("t-e2e") });
      for (let i = 0; i < 100 && !existsSync(process.env.FAKE_CLAUDE_HOLD_SEEN!); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(process.env.FAKE_CLAUDE_HOLD_SEEN!)).toBe(true);
      const two = JSON.parse(readFileSync(dump, "utf8"));
      expect(two.pid).not.toBe(one.pid);
      expect(two.credFile.path).not.toBe(one.cred.path);
      const inFile = JSON.parse(readFileSync(two.credFile.path, "utf8")) as Record<string, Record<string, string>>;
      expect(JSON.stringify(inFile)).toContain(second.token);
      expect(JSON.stringify(inFile)).not.toContain(first.token);
      expect(await hit(first.token)).toBe(401);
      expect(await hit(second.token)).toBe(200);
      writeFileSync(gateFile, "go");
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(existsSync(two.credFile.path)).toBe(false);
    } finally {
      writeFileSync(gateFile, "go");
      registry.revokeAll(); route.closeAllConnections();
      await new Promise<void>((resolve) => route.close(() => resolve()));
    }
  });

  it("unlinks the credential file when the instance is disposed", async () => {
    await create();
    const one = await run("t-dispose", "one", base);
    expect(existsSync(one.cred.path)).toBe(false);
    await instance.dispose();
    expect(existsSync(one.cred.path)).toBe(false);
    expect(existsSync(dirname(one.cred.path))).toBe(false);
  });
  it("A: a Stop during the settle-check wait reaches the dispatch, and nothing is launched for it", async () => {
    await create();
    // S1:10: a retained settle probe belongs to a mount-free draft.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await run("t-stopwait", "one", base);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    probe.override = async () => { await gate; return new Set<number>(); };
    const two = await run("t-stopwait", "two", base);
    const dispatched = traces.length;
    const third = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stopwait", text: "three", resumeCursor: sessions.get("t-stopwait"), ...base });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(instance.adapter.hasSession("t-stopwait")).toBe(true);
    await instance.adapter.interruptTurn("t-stopwait");
    // the Stop ends the waiting dispatch without the probe ever answering
    const outcome = await Promise.race([third, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2_000))]);
    expect(outcome).not.toBe("hung");
    const stopped = outcome as { turnId: string };
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === stopped.turnId);
    expect((done as { stopReason?: string }).stopReason).toBe("cancelled");
    expect(traces).toHaveLength(dispatched);
    // A message sent after Stop runs on its own fresh process.
    const fourth = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stopwait", text: "four", resumeCursor: sessions.get("t-stopwait"), ...base });
    release();
    const sent = await fourth;
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).not.toBe(two.pid);
    expect(traces).toHaveLength(dispatched + 1);
  });

  it("C: a rotated credential with the same model, URL and connection respawns with reason=credentials", async () => {
    await create();
    const keyed = (apiKey: string) => ({ ...route("r1"), apiKey }) as unknown as SendTurnInput["providerRoute"];
    const one = await run("t-rotate", "one", { ...base, model: "claude-fixture", providerRoute: keyed("fixture-key-one") });
    const same = await run("t-rotate", "same", { ...base, model: "claude-fixture", providerRoute: keyed("fixture-key-one") });
    expect(same.pid).not.toBe(one.pid);
    const rotated = await run("t-rotate", "rotated", { ...base, model: "claude-fixture", providerRoute: keyed("fixture-key-two") });
    expect(rotated.pid).not.toBe(one.pid);
    expect(rotated.trace).toContain("process=spawned reason=no-process");
    expect(rotated.trace).not.toContain("fixture-key");
  });

  it("R1: the baseline is taken at init, so a first-turn child is leftover work and MCP-style children are not (real ps)", async () => {
    const seen: number[] = [];
    probe.real = true;
    const real = await vi.importActual<typeof import("./process-tree.ts")>("./process-tree.ts");
    probe.baselineOverride = (pid, initAt) => { seen.push(pid); return real.descendantBaseline(pid, initAt); };
    await create();
    const one = await run("t-base", "__fixture_spawn_child__ one", base);
    const kid = Number(readFileSync(process.env.FAKE_CLAUDE_CHILD_PID!, "utf8"));
    try {
      // taken exactly once, with the CLI's own pid, for the init message
      expect(seen).toEqual([one.pid]);
      probe.baselineOverride = null;
      const two = await run("t-base", "two", base);
      expect(two.pid).not.toBe(one.pid);
      expect(two.trace).toMatch(/process=spawned reason=(no-process|process-exited)/);
    } finally {
      try { process.kill(kid, "SIGKILL"); } catch { /* gone with its parent */ }
    }
  }, 60_000);

  it("the event loop is not blocked while the baseline probe is pending", async () => {
    probe.baselineOverride = () => new Promise((resolve) => { setTimeout(() => resolve(new Set()), 1_000); });
    await create();
    const sending = run("t-loop", "one", base);
    // a timer scheduled while the probe is outstanding fires on time
    const lag = await new Promise<number>((resolve) => { const at = Date.now(); setTimeout(() => resolve(Date.now() - at - 100), 100); });
    expect(lag).toBeLessThan(400);
    await sending;
  }, 60_000);

  it("R3: a Stop raised while turn.started is delivered writes nothing, cold and warm, and settles cancelled", async () => {
    await create();
    const stopOnStart = (threadId: string) => instance.adapter.onEvent((event) => {
      if (event.type === "turn.started" && event.threadId === threadId) void instance.adapter.interruptTurn(threadId);
    });
    // cold: no process exists yet
    let off = stopOnStart("t-r3-cold");
    const cold = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-r3-cold", text: "never written", ...base });
    const coldDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === cold.turnId);
    off();
    expect((coldDone as { stopReason?: string }).stopReason).toBe("cancelled");
    expect(existsSync(dump)).toBe(false);
    // warm: the process exists and is idle
    await run("t-r3-warm", "one", base);
    rmSync(dump, { force: true });
    off = stopOnStart("t-r3-warm");
    const warm = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-r3-warm", text: "never written either", resumeCursor: sessions.get("t-r3-warm"), ...base });
    const warmDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === warm.turnId);
    off();
    expect((warmDone as { stopReason?: string }).stopReason).toBe("cancelled");
    expect(existsSync(dump)).toBe(false);
  });

});

describe("warm key", () => {
  it("names the first differing field, in declared order", () => {
    const a = warmKey({ bot: "b1", audience: "owner", args: ["--x"] });
    expect(diffWarmKey(a, warmKey({ bot: "b1", audience: "owner", args: ["--x"] }))).toBeNull();
    expect(diffWarmKey(a, warmKey({ bot: "b1", audience: "non-owner", args: ["--y"] }))).toBe("audience");
  });

  it("D: keeps no plaintext secret, only digests and field names", () => {
    const secret = "box-token-SECRET-123";
    const key = warmKey({
      bot: "bot-identity-xyz",
      mcp: { computer: { command: "node", args: ["--token", secret], env: { MURAGEBOX_BOX_TOKEN: secret }, headers: { Authorization: `Bearer ${secret}` } } },
      args: ["--x"],
    });
    expect(JSON.stringify(key)).not.toContain(secret);
    expect(JSON.stringify(key)).not.toContain("MURAGEBOX_BOX_TOKEN");
    expect(JSON.stringify(key)).not.toContain("bot-identity-xyz");
    // the reason is still the field's name
    const rotated = warmKey({ bot: "bot-identity-xyz", mcp: { computer: { command: "node", args: ["--token", "other"], env: { MURAGEBOX_BOX_TOKEN: "other" } } }, args: ["--x"] });
    expect(diffWarmKey(key, rotated)).toBe("mcp");
    expect(diffWarmKey(key, key)).toBeNull();
  });

  it("C: a credential digest changes with the value and never contains it", () => {
    const one = credentialDigest({ ANTHROPIC_AUTH_TOKEN: "sk-one", ANTHROPIC_BASE_URL: "http://h" });
    expect(credentialDigest({ ANTHROPIC_AUTH_TOKEN: "sk-one", ANTHROPIC_BASE_URL: "http://h" })).toBe(one);
    expect(credentialDigest({ ANTHROPIC_AUTH_TOKEN: "sk-two", ANTHROPIC_BASE_URL: "http://h" })).not.toBe(one);
    expect(one).not.toContain("sk-one");
  });
});

// A minimal stand-in CLI for what the full fake cannot do: frames nobody asked
// for, an earlier turn's task notices inside the next turn, and a process that
// ignores both stdin EOF and SIGTERM (only SIGKILL ends it).
const MINI_CLI_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
if (process.argv[2] === "--version") { process.stdout.write("2.1.295 (Claude Code)\\n"); process.exit(0); }
if (process.env.MINI_PIDS) fs.appendFileSync(process.env.MINI_PIDS, process.pid + "\\n");
const mcpConfig = (() => { const at = process.argv.indexOf("--mcp-config"); try { return at < 0 ? {} : JSON.parse(fs.readFileSync(process.argv[at + 1], "utf8")); } catch { return {}; } })();
const mcp = import(${JSON.stringify(new URL("../testing/fake-mcp-client.mjs", import.meta.url).href)}).then(({ createFixtureMcpClient }) => createFixtureMcpClient(mcpConfig.mcpServers ?? {}));
if (process.env.MINI_STUBBORN === "1") {
  process.on("SIGTERM", () => {});
  process.on("SIGHUP", () => {});
  setInterval(() => {}, 1000);
}
const stream = (text) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
const result = (origin) => out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, ...(origin ? { origin: { kind: origin } } : {}) });
let turns = 0;
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "control_request") {
      void mcp.then(async client => {
        const subtype = msg.request?.subtype;
        if (subtype === "mcp_reconnect") await client.reconnect(msg.request.serverName);
        const response = subtype === "mcp_status" ? { mcpServers: client.status() } : {};
        out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } });
      }).catch(error => out({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: error.message } }));
      continue;
    }
    if (msg.type !== "user") continue;
    const text = typeof msg.message.content === "string" ? msg.message.content : "";
    const log = (line) => { if (process.env.MINI_LOG) fs.appendFileSync(process.env.MINI_LOG, line + "\\n"); };
    log("recv:" + text);
    if (text.startsWith("STEER")) continue;
    turns += 1;
    if (text.includes("SLOW_INIT")) {
      setTimeout(() => { log("init"); out({ type: "system", subtype: "init", session_id: "mini-session", model: "mini" }); stream("OWN-" + turns); out({ type: "assistant", message: { content: [{ type: "text", text: "OWN-" + turns }] } }); result(); }, 300);
      continue;
    }
    log("init");
    out({ type: "system", subtype: "init", session_id: "mini-session", model: "mini" });
    if (text.includes("BG_OWN_FOREIGN")) {
      out({ type: "system", subtype: "task_started", task_id: "own1", description: "own agent", task_type: "local_agent", subagent_type: "Explore", is_backgrounded: true });
      result();
      out({ type: "system", subtype: "task_notification", task_id: "own1", status: "completed" });
      out({ type: "system", subtype: "task_notification", task_id: "ghost", status: "completed" });
      stream("FOREIGN-TEXT");
      out({ type: "assistant", message: { content: [{ type: "text", text: "FOREIGN-TEXT" }] } });
      result("task-notification");
      stream("OWN-FINAL");
      out({ type: "assistant", message: { content: [{ type: "text", text: "OWN-FINAL" }] } });
      result("task-notification");
      continue;
    }
    if (text.includes("STALE_SETUP")) {
      out({ type: "system", subtype: "task_started", task_id: "bg1", description: "old shell", task_type: "local_bash" });
      out({ type: "system", subtype: "task_notification", task_id: "bg1", status: "completed" });
    }
    if (text.includes("FOREIGN")) {
      out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg1", description: "old shell", task_type: "local_bash" }] });
      out({ type: "system", subtype: "task_notification", task_id: "ghost", status: "completed" });
      stream("FOREIGN-TEXT");
      out({ type: "assistant", message: { content: [{ type: "text", text: "FOREIGN-TEXT" }] } });
      result("task-notification");
    }
    stream("OWN-" + turns);
    out({ type: "assistant", message: { content: [{ type: "text", text: "OWN-" + turns }] } });
    result();
    if (text.includes("LATE_IDLE")) {
      setTimeout(() => {
        stream("LATE-IDLE-TEXT");
        out({ type: "assistant", message: { content: [{ type: "text", text: "LATE-IDLE-TEXT" }] } });
        result("task-notification");
      }, 250);
    }
  }
});
`;

describe("ClaudeDriver warm process (stale frames and shutdown)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let cli: string;
  let pids: string;
  let closes: string[];
  let info: ReturnType<typeof vi.spyOn>;
  const cursors = new Map<string, string>();
  const mine = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : []);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const identity = { botId: "b1", audience: "owner" as const };

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-mini-test", displayName: "Claude Mini Test", environment: {}, enabled: true,
      config: { cli, permissionMode: "acceptEdits" },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    // Retained-process stale-frame controls use a mount-free draft; S1 ordinary
    // turns own a broker mount and deliberately close their process at settle.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    recorder = recordEvents(instance.adapter);
  };
  const turn = async (threadId: string, text: string, extra: Partial<SendTurnInput> = {}) => {
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, warmIdentity: identity, ...(cursors.has(threadId) ? { resumeCursor: cursors.get(threadId) } : {}), ...extra });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    cursors.set(threadId, "mini-session");
    return sent.turnId;
  };
  /** A message whose changed spawn contract replaces the thread's engine: it waits, starting nothing, until that one is gone (1.0.27). Resolves
   * once it waits; `sent` is how its own send ends. */
  const replacing = async (threadId: string, text: string): Promise<{ sent: Promise<string> }> => {
    const before = mine(), replaced = () => closes.filter(line => line.includes("reason=spawn contract changed")).length, earlier = replaced();
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, warmIdentity: identity, resumeCursor: "mini-session", model: "claude@claude-other" }).then(() => "sent", (error: Error) => error.message);
    await vi.waitFor(() => expect(replaced()).toBe(earlier + 1), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(mine()).toEqual(before);
    return { sent };
  };
  const eventsOf = (turnId: string) => recorder.events.filter((e) => e.turnId === turnId);
  const deltas = (turnId: string) => eventsOf(turnId).filter((e) => e.type === "content.delta").map((e) => (e as { delta: string }).delta).join("|");

  beforeEach(() => {
    ensureDirs();
    cursors.clear();
    identity.botId = randomUUID();
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-mini-"));
    cli = join(scratch, "mini-claude");
    writeFileSync(cli, MINI_CLI_SOURCE, { mode: 0o755 });
    pids = join(scratch, "pids");
    process.env.MINI_PIDS = pids;
    process.env.MINI_LOG = join(scratch, "mini.log");
    closes = [];
    info = vi.spyOn(console, "info").mockImplementation((line: unknown) => {
      if (typeof line === "string" && line.startsWith("claude close")) closes.push(line);
    });
  });
  afterEach(async () => {
    delete process.env.MINI_PIDS;
    delete process.env.MINI_STUBBORN;
    delete process.env.MINI_LOG;
    probe.stopFails = false; probe.forceFails = false; probe.forceFailPid = null;
    probe.disagree = false; probe.treeGate = null; probe.lateSignal = null;
    probe.signalByPid.clear();
    await probe.releaseStops();
    info.mockRestore();
    recorder?.stop();
    try { await instance?.dispose(); } catch { /* a stubborn fixture is ended below */ }
    for (const pid of mine()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    await removeTempDir(scratch);
  });

  it("F: frames that arrive while the process is idle belong to no turn: dropped, and the process is recycled", async () => {
    await create();
    const first = await turn("t-late", "one LATE_IDLE");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(recorder.events.some((e) => e.type === "content.delta" && (e as { delta: string }).delta.includes("LATE-IDLE-TEXT"))).toBe(false);
    expect(closes.some((line) => line.includes("reason=late frames while idle"))).toBe(true);
    const second = await turn("t-late", "two");
    expect(deltas(second)).toBe("OWN-1");
    expect(mine()).toHaveLength(2);
    expect(eventsOf(first).some((e) => e.type === "content.delta" && (e as { delta: string }).delta.includes("LATE"))).toBe(false);
  });

  it("F: another turn's task frames and follow-up never attach to the next turn, which then recycles", async () => {
    await create();
    await turn("t-foreign", "one STALE_SETUP");
    expect(mine()).toHaveLength(1);
    const second = await turn("t-foreign", "two FOREIGN");
    // no subtask card for the old shell or the ghost, and none of the earlier continuation's text
    expect(eventsOf(second).filter((e) => e.type === "turn.subtask")).toEqual([]);
    expect(deltas(second)).toBe("OWN-2");
    expect(eventsOf(second).some((e) => e.type === "item.completed" && (e as { text?: string }).text === "FOREIGN-TEXT")).toBe(false);
    expect((eventsOf(second).find((e) => e.type === "turn.completed") as { ok?: boolean }).ok).toBe(true);
    expect(closes.some((line) => line.includes("reason=late task notification"))).toBe(true);
    await turn("t-foreign", "three");
    expect(mine()).toHaveLength(2);
  });

  const miniLog = () => (existsSync(process.env.MINI_LOG!) ? readFileSync(process.env.MINI_LOG!, "utf8").split("\n").filter(Boolean) : []);

  it("R4: a steer sent right after a cold dispatch is written only after init has been handled", async () => {
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-steer-cold", text: "one SLOW_INIT", warmIdentity: identity });
    const steered = instance.adapter.steer!("t-steer-cold", "STEER-ME");
    // the CLI has the first prompt; its init is 300 ms away, so the steer has not been written
    for (let i = 0; i < 100 && miniLog().length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(miniLog()).toEqual(["recv:one SLOW_INIT"]);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    await expect(steered).resolves.toBe(true);
    for (let i = 0; i < 50 && miniLog().length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(miniLog()).toEqual(["recv:one SLOW_INIT", "init", "recv:STEER-ME"]);
  });

  it("R4: a steer queued before init is dropped, not written, when the turn is stopped first", async () => {
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-steer-stop", text: "one SLOW_INIT", warmIdentity: identity });
    const steered = instance.adapter.steer!("t-steer-stop", "STEER-LATE");
    await instance.adapter.interruptTurn("t-steer-stop");
    await expect(steered).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(miniLog().some((line) => line.includes("STEER-LATE"))).toBe(false);
  });

  it("memory r3: a submission fence that refuses during adapter setup writes nothing, on a cold launch and on a reused process", async () => {
    await create();
    const revoked = () => { throw new Error("MEMORY_CONTEXT_REVOKED"); };
    // cold: the fence runs after setup, right before the spawn and first write
    const refused = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId: "t-fence", text: "COLD-REFUSED", warmIdentity: identity, beforeSubmit: revoked });
    await expect(instance.adapter.sendTurn(refused)).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
    // Unwritten-prompt cleanup must not invent a terminal retained refusal.
    expect(() => assertConsumingBinding(refused.releaseBinding!)).not.toThrow();
    expect(mine()).toHaveLength(0);
    expect(instance.adapter.hasSession("t-fence")).toBe(false);
    // warm: a live idle process is not written to either
    await turn("t-fence", "one");
    let calls = 0;
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fence", text: "WARM-REFUSED", warmIdentity: identity, resumeCursor: "mini-session", beforeSubmit: () => { calls++; revoked(); } })).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
    expect(calls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(miniLog().some((line) => line.includes("REFUSED"))).toBe(false);
    // the fence runs on every write, and a passing one lets the next turn through
    let passes = 0;
    await turn("t-fence", "three", { beforeSubmit: () => { passes++; } });
    // Once on a kept process; twice when the process is replaced first (a build learned not
    // to answer mcp_status is respawned with the CLI's own start-up hold, then fenced again).
    expect(passes).toBeGreaterThanOrEqual(1);
    expect(passes).toBeLessThanOrEqual(2);
    expect(miniLog().filter((line) => line.startsWith("recv:"))).toEqual(["recv:one", "recv:three"]);
  });

  // CLSUB (reuse): a fenced (coded) refusal at the reused process's write fence is ONE submission record (driver-closed: the captured
  // process is retired and confirmed gone, no lookup), no bytes are written, and the caller gets the refusal itself.
  it("CLSUB reuse: a coded fence refusal on a reused process records one submission refusal at claude.prompt.reuse", async () => {
    await create();
    await turn("t-sub-reuse", "one");
    const revoked = Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" });
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sub-reuse", text: "WARM-REFUSED", warmIdentity: identity, resumeCursor: "mini-session", beforeSubmit: () => { throw revoked; } })).rejects.toBe(revoked);
    const rec = fencedRefusals().filter((r) => r.threadId === "t-sub-reuse");
    expect(rec.map((r) => [r.site, r.kind, r.closer])).toEqual([["claude.prompt.reuse", "submission", "driver"]]);
    expect(instance.adapter.hasSession("t-sub-reuse"), "the captured process is retired").toBe(false);
    expect(miniLog().some((line) => line.includes("REFUSED"))).toBe(false);
  });

  it("memory r3: a steer queued before init is not written when its session went invalid while it waited", async () => {
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-steer-invalid", text: "one SLOW_INIT", warmIdentity: identity });
    let valid = true;
    const steered = instance.adapter.steer!("t-steer-invalid", "STEER-STALE", () => { if (!valid) throw new Error("MEMORY_CONTEXT_REVOKED"); });
    // the revoke lands while the steer waits for init
    valid = false;
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    await expect(steered).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(miniLog().some((line) => line.includes("STEER-STALE"))).toBe(false);
  });

  it("R5: a foreign continuation's result never completes this turn, even while it is held for its own background agent", async () => {
    await create();
    const id = await turn("t-r5", "go BG_OWN_FOREIGN");
    expect(deltas(id)).toBe("OWN-FINAL");
    expect(eventsOf(id).some((e) => e.type === "item.completed" && (e as { text?: string }).text === "FOREIGN-TEXT")).toBe(false);
    const done = eventsOf(id).filter((e) => e.type === "turn.completed");
    expect(done).toHaveLength(1);
    expect((done[0] as { ok?: boolean }).ok).toBe(true);
    expect(closes.some((line) => line.includes("reason=late task notification"))).toBe(true);
    expect(closes.some((line) => line.includes("late frames while idle"))).toBe(false);
  });

  it("B: a replaced session whose shutdown is pending is still reached by Stop, which confirms it stopped", async () => {
    process.env.MINI_STUBBORN = "1";
    await create();
    // S1:10: exercise retained predecessors on mount-free drafts.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await turn("t-replace", "one");
    const [old] = mine();
    // a changed spawn contract replaces the session while the old process ignores EOF and SIGTERM
    const next = await replacing("t-replace", "two");
    expect(alive(old!)).toBe(true);
    await instance.adapter.interruptTurn("t-replace");
    expect(alive(old!)).toBe(false);
    await next.sent; expect(mine()).toEqual([old]); // the stopped message started none
  }, 30_000);

  it("B: dispose reaches a replaced session whose shutdown is pending", async () => {
    process.env.MINI_STUBBORN = "1";
    await create();
    // S1:10: exercise retained predecessors on mount-free drafts.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await turn("t-replace-d", "one");
    const [old] = mine();
    const next = await replacing("t-replace-d", "two");
    expect(alive(old!)).toBe(true);
    await instance.dispose(); await next.sent;
    expect(mine().every((pid) => !alive(pid))).toBe(true);
  }, 30_000);

  // A must outlive the reset's stop. On Windows a stop is TerminateProcess, which no process can ignore, so A is gone and
  // the thread is rightly free; the quarantine this row proves exists only where a process can ignore SIGTERM.
  it.skipIf(process.platform === "win32")("reset confirms EVERY older retiring process: A retiring, B waiting for it, A alive after reset keeps the thread quarantined so neither B nor C can launch", async () => {
    process.env.MINI_STUBBORN = "1";
    await create();
    // S1:10: exercise retained predecessors on mount-free drafts.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await turn("t-older", "one");
    const [old] = mine();
    // a changed spawn contract replaces A; A ignores EOF and SIGTERM and stays retiring, and B waits for it
    probe.forceFailPid = old!; // the forced stop cannot confirm A
    const next = await replacing("t-older", "two");
    expect(alive(old!)).toBe(true);
    await instance.adapter.resetSession!("t-older");
    expect(alive(old!)).toBe(true);
    const refused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-older", text: "three", warmIdentity: identity, resumeCursor: "mini-session" }).then(() => "sent", (error: unknown) => String(error));
    expect(refused).toMatch(/CLAUDE_SESSION_NOT_STOPPED|MOUNT_RELAY_STOP_UNCONFIRMED/);
    expect(mine()).toEqual([old]); // C never launched, nor did B
    // A is confirmed on a later attempt: the thread is free and A is really gone
    probe.forceFailPid = null; await probe.releaseStops();
    await next.sent;
    await turn("t-older", "three");
    expect(alive(old!)).toBe(false);
  }, 40_000);

  it("holdIdle includes a replaced predecessor that is still shutting down: not confirmed while it may still be writing the transcript, confirmed once it is gone", async () => {
    process.env.MINI_STUBBORN = "1";
    await create();
    // S1:10: exercise retained predecessors on mount-free drafts.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await turn("t-hold-retiring", "one");
    const [old] = mine();
    probe.stopFails = true; // no stop can be confirmed: A (and anything else closing) reads "not stopped"
    const next = await replacing("t-hold-retiring", "two"); // a changed spawn contract replaces A; A ignores EOF and SIGTERM and stays retiring
    expect(alive(old!)).toBe(true);
    const refused = await instance.adapter.holdIdle!();
    expect(refused.confirmed).toBe(false);
    refused.release();
    probe.stopFails = false; await probe.releaseStops();
    const allowed = await instance.adapter.holdIdle!();
    expect(allowed.confirmed).toBe(true);
    expect(alive(old!)).toBe(false);
    allowed.release(); await next.sent;
  }, 40_000);

  it("A times out, B is still pending, then A's stop is confirmed: the aggregation does not quarantine A again", async () => {
    process.env.MINI_STUBBORN = "1";
    await create();
    // S1:10: exercise retained predecessors on mount-free drafts.
    const send = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = input => send({ ...input, draftOnly: true, integrations: undefined });
    await turn("t-interleave", "one");
    const [old] = mine();
    await turn("t-interleave", "two", { model: "claude@claude-other" });
    const current = mine().find((pid) => pid !== old)!;
    probe.forceFailPid = old!; // A's forced stop reads "not stopped" at its deadline
    let confirmA: (value: true) => void = () => {};
    probe.signalByPid.set(old!, new Promise<true>((resolve) => { confirmA = resolve; }));
    probe.signalByPid.set(current, new Promise<true>(() => {})); // B's release stays pending: the aggregation is still waiting on it
    const reset = instance.adapter.resetSession!("t-interleave");
    await new Promise((resolve) => setTimeout(resolve, 100));
    confirmA(true); // A's late confirmation releases it from proof while the aggregation is pending
    await reset;
    probe.signalByPid.clear();
    // A was released: the thread must not be quarantined on it again
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-interleave", text: "three", warmIdentity: identity, resumeCursor: "mini-session" }).then(() => "sent", (error: unknown) => String(error));
    expect(sent).toBe("sent");
    // the fixture's own stubborn process (on Windows the reset's stop already ended it)
    try { process.kill(old!, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }, 40_000);
});

describe("ClaudeDriver intent prewarm (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let lines: string[];
  let info: ReturnType<typeof vi.spyOn>;
  const sessions = new Map<string, string>();
  const agents = (token: string) => ({
    agents: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: { MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: token } },
  });
  const base = { integrations: agents("tok-1"), warmIdentity: { botId: "b1", audience: "owner" as const } } satisfies Partial<SendTurnInput>;
  // The warm lifecycle and cursor fence apply to a real tool-free draft.
  // Mounted user turns remain on the separate single-use security path.
  const unmounted = { warmIdentity: base.warmIdentity, draftOnly: true as const } satisfies Partial<SendTurnInput>;
  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-prewarm-test", displayName: "Claude Prewarm Test", environment: { FAKE_CLAUDE_MCP_STATUS: "error" }, enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };
  const run = async (threadId: string, text: string, extra: Partial<SendTurnInput> = {}) => {
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, ...(sessions.has(threadId) ? { resumeCursor: sessions.get(threadId) } : {}), ...extra });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const started = [...recorder.events].reverse().find((e) => e.type === "session.started" && e.threadId === threadId) as { sessionId?: string } | undefined;
    if (started?.sessionId) sessions.set(threadId, started.sessionId);
    return sent;
  };
  const dispatches = () => lines.filter((l) => l.startsWith("claude dispatch"));
  const prewarms = () => lines.filter((l) => l.startsWith("claude prewarm"));
  const eventually = async (check: () => boolean, ms = 8_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    expect(check()).toBe(true);
  };
  /** A mounted user turn fully retires before any prewarm attempt. */
  const goCold = async (threadId: string) => {
    await run(threadId, "one", base);
    await eventually(() => warmPool.idleCount() === 0);
    await eventually(() => lines.some((l) => l.includes(`claude close thread=${threadId} reason=mounted-single-use`)));
  };
  // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / dde7431bb8: mounted prewarms stay refused.
  // Positive fence/idle controls use the native mount-free draft, retaining all spawn/cursor/hold assertions.
  const native = unmounted;
  const goColdNative = async (threadId: string) => {
    await run(threadId, "one", native);
    await eventually(() => warmPool.idleCount() === 0);
    await eventually(() => lines.some(l => l.includes(`claude close thread=${threadId} reason=activity window`)));
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    sessions.clear();
    base.warmIdentity.botId = randomUUID();
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-prewarm-"));
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "dump.json");
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "250";
    lines = [];
    info = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (typeof line === "string") lines.push(line); });
  });
  afterEach(async () => {
    for (const key of ["FAKE_CLAUDE_DUMP", "MURAGE_WARM_ACTIVITY_WINDOW_MS", "MURAGE_PREWARM_FILE_GRACE_MS", "FAKE_CLAUDE_START_DELAY_MS", "FAKE_CLAUDE_START_LOG", "FAKE_CLAUDE_START_BANNER", "FAKE_CLAUDE_START_FRAMES", "FAKE_CLAUDE_INIT_ERROR"]) delete process.env[key];
    restoreTmp();
    info.mockRestore();
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("mounted intent prewarm starts nothing and leaves no parked process", async () => {
    await create();
    await goCold("t-pw-release");
    const before = recorder.events.length;
    expect(dispatches()).toHaveLength(1);
    expect(await instance.adapter.prewarm!("t-pw-release")).toBe(false);
    expect(await instance.adapter.prewarm!("t-pw-release")).toBe(false);
    expect(dispatches()).toHaveLength(1);
    expect(prewarms()).toHaveLength(0);
    expect(recorder.events).toHaveLength(before);
    await warmPool.tick();
    expect(warmPool.idleCount()).toBe(0);
    expect(lines.filter(l => l.includes("claude close thread=t-pw-release reason=mounted-single-use"))).toHaveLength(1);
  });

  // L2W-7b (designs/L2W-1023-WARM-MAP.md r3, #6670 (3)): a Claude engine whose owner settings set
  // CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS is single-use, through the real driver and the real warm pool on an unmounted
  // (draft) turn, which parks idle without the setting. The user settings file is the one the driver reads (CLAUDE_CONFIG_DIR).
  describe("L2W-7b: idle-compact setting makes a Claude engine single-use", () => {
    let configDir = "";
    const settings = () => join(configDir, "settings.json");
    const setVar = () => { mkdirSync(configDir, { recursive: true }); writeFileSync(settings(), JSON.stringify({ env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "150000" } })); };
    const closedFor = (threadId: string) => lines.filter(l => l.startsWith(`claude close thread=${threadId} reason=`));
    beforeEach(() => {
      configDir = join(scratch, "l2w-claude-config");
      mkdirSync(configDir, { recursive: true });
      process.env.CLAUDE_CONFIG_DIR = configDir;
      // the activity window must not close the control engine before the idle assertions
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "600000";
    });
    afterEach(() => {
      for (const key of ["CLAUDE_CONFIG_DIR", "FAKE_CLAUDE_HOLD_MARKER", "FAKE_CLAUDE_HOLD_GATE", "FAKE_CLAUDE_HOLD_SEEN"]) delete process.env[key];
    });
    // a turn held in the fake CLI until `during` has run (the settings edit lands after spawn, before settle)
    const runHeld = async (threadId: string, during: () => void) => {
      const gate = join(scratch, `${threadId}.gate`), seen = join(scratch, `${threadId}.seen`);
      process.env.FAKE_CLAUDE_HOLD_MARKER = "__l2w_hold__";
      process.env.FAKE_CLAUDE_HOLD_GATE = gate;
      process.env.FAKE_CLAUDE_HOLD_SEEN = seen;
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__l2w_hold__ one", ...native });
      await eventually(() => existsSync(seen));
      during();
      writeFileSync(gate, "go");
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    };

    it("(i) control: without the setting the settled engine parks idle and the next turn reuses it", async () => {
      await create();
      await run("t-l2w-ctl", "one", native);
      await eventually(() => warmPool.idleCount() === 1);
      expect(closedFor("t-l2w-ctl")).toEqual([]);
      await run("t-l2w-ctl", "two", native);
      expect(dispatches().at(-1)).toContain("process=reused");
    });

    it("(i) user settings set the var: at settle the engine closes with idle-compact-setting, none idle, next turn spawned", async () => {
      setVar();
      await create();
      await run("t-l2w-set", "one", native);
      expect(closedFor("t-l2w-set")).toEqual(["claude close thread=t-l2w-set reason=idle-compact-setting"]);
      expect(warmPool.idleCount()).toBe(0);
      await run("t-l2w-set", "two", native);
      expect(dispatches().at(-1)).toContain("process=spawned");
    });

    it("(ii) prewarm with the var is refused before any spawn; control without the var prewarms", async () => {
      await create();
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "250";
      await goColdNative("t-l2w-pw");
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "600000";
      setVar();
      const spawnsBefore = dispatches().length;
      const warmed = await instance.adapter.prewarm!("t-l2w-pw");
      expect(dispatches()).toHaveLength(spawnsBefore);
      expect(warmed).toBe(false);
      expect(warmPool.idleCount()).toBe(0);
      rmSync(settings());
      expect(await instance.adapter.prewarm!("t-l2w-pw")).toBe(true);
      expect(warmPool.idleCount()).toBe(1);
    });

    it("(iii) var absent at spawn, written into user settings during the turn: closed at settle with idle-compact-setting", async () => {
      await create();
      await runHeld("t-l2w-edit", setVar);
      expect(closedFor("t-l2w-edit")).toEqual(["claude close thread=t-l2w-edit reason=idle-compact-setting"]);
      expect(warmPool.idleCount()).toBe(0);
    });

    it("(iii) user settings made unreadable during the turn (a directory, not a mode change): closed at settle with idle-compact-setting", async () => {
      await create();
      await runHeld("t-l2w-dir", () => { mkdirSync(settings(), { recursive: true }); });
      expect(closedFor("t-l2w-dir")).toEqual(["claude close thread=t-l2w-dir reason=idle-compact-setting"]);
      expect(warmPool.idleCount()).toBe(0);
    });

    // Astra r3 High / Opus r3 M1: every other source the overlay reads (SITES.md), one row each, through the same real turn.
    // managed: the policy file and its managed-settings.d drop-in (test seam: the real path is fixed under /etc).
    // project/local: NOT-APPLICABLE on a parkable turn: an unmounted turn runs in claudeDraftOnlyCwd (claude.ts draftOnly cwd),
    // never the bot folder, so the bot folder's .claude files never reach an engine that parks; a mounted engine is single-use (S1).
    const managedRoot = () => join(scratch, "l2w-managed");
    const sources: Array<[string, () => string]> = [
      ["managed settings", () => join(managedRoot(), "managed-settings.json")],
      ["a managed-settings.d drop-in", () => join(managedRoot(), "managed-settings.d", "50-l2w.json")],
    ];
    for (const [name, file] of sources) {
      it(`(i) ${name} set the var: at settle the engine closes with idle-compact-setting, none idle`, async () => {
        const threadId = `t-l2w-${name.replace(/[^a-z]+/g, "-")}`;
        rmSync(managedRoot(), { recursive: true, force: true });
        mkdirSync(managedRoot(), { recursive: true });
        overrideManagedClaudeSettingsPathsForTests([join(managedRoot(), "managed-settings.json")]);
        const target = file();
        const existed = existsSync(target);
        try {
          await create();
          // control first on the same source path: absent, the engine parks
          await run(`${threadId}-ctl`, "one", native);
          await eventually(() => warmPool.idleCount() === 1);
          expect(closedFor(`${threadId}-ctl`)).toEqual([]);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, JSON.stringify({ env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "150000" } }));
          await run(threadId, "one", native);
          expect(closedFor(threadId)).toEqual([`claude close thread=${threadId} reason=idle-compact-setting`]);
        } finally {
          overrideManagedClaudeSettingsPathsForTests(null);
          if (!existed) rmSync(target, { force: true });
        }
      });
    }
    it("(i) the handed env sets the var: at settle the engine closes with idle-compact-setting; control without it parks", async () => {
      await create();
      await run("t-l2w-handed-ctl", "one", native);
      await eventually(() => warmPool.idleCount() === 1);
      expect(closedFor("t-l2w-handed-ctl")).toEqual([]);
      process.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS = "150000";
      try {
        await run("t-l2w-handed", "one", native);
        expect(closedFor("t-l2w-handed")).toEqual(["claude close thread=t-l2w-handed reason=idle-compact-setting"]);
      } finally { delete process.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS; }
    });
  });

  // L2W-7a (i) driver half (Astra r3 High, design r3 #6670 (2)): a second system/init with a new session id inside one turn
  // (a compaction under a new id) is adopted: the turn reports session.started with the new id (the server records it by a
  // non-fresh session start, door_epoch NULL, reset writetime-door-epoch; l2w-compaction-lineage.test.ts), and the live
  // process now answers for that id, so the next turn's resume cursor is the new id and reuses it instead of a stale one.
  it("L2W-7a (i): a second init with a new session id is adopted: session.started carries it and the next turn resumes it", async () => {
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "600000";
    await create();
    await run("t-l2w-compact", "one", native);
    await eventually(() => warmPool.idleCount() === 1);
    const before = recorder.events.length;
    await run("t-l2w-compact", "__fixture_compact_new_id__ compact now", native);
    const started = recorder.events.slice(before).filter((e) => e.type === "session.started" && e.threadId === "t-l2w-compact") as Array<{ sessionId?: string }>;
    expect(started.at(-1)?.sessionId).toBe("fake-compacted-session");
    await run("t-l2w-compact", "after the compaction", native);
    expect(dispatches().at(-1)).toContain("process=reused");
  });

  // 1.0.3 Windows gate (thread ba2a7f9a): after the engine went away and a fresh one started, an Ask tool call was
  // denied as "permission broker unavailable" with no card. The respawned engine must reach a live broker.
  it("after the engine goes away and a fresh one starts, an Ask tool call raises a card", async () => {
    await create();
    await goCold("t-brokerrsp-respawn");
    process.env.FAKE_CLAUDE_PERM_TOOL = "Bash";
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: "rm -rf ~/Documents" });
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-brokerrsp-respawn", text: "__fixture_permission_tool__", ...base, resumeCursor: sessions.get("t-brokerrsp-respawn") });
      expect(dispatches().at(-1)).toMatch(/process=spawned reason=(no-process|process-exited)/);
      const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-brokerrsp-respawn");
      await instance.adapter.respondToRequest(opened.threadId, opened.requestId!, { behavior: "deny" });
      await recorder.until((e) => e.type === "item.completed" && e.threadId === "t-brokerrsp-respawn" && e.itemType === "assistant_text" && /permission: denied/.test(e.text));
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    } finally {
      delete process.env.FAKE_CLAUDE_PERM_TOOL;
      delete process.env.FAKE_CLAUDE_PERM_INPUT;
    }
  });

  it("S1: a broker transport loss seals the mounted turn without a fallback tool reply", async () => {
    await create();
    process.env.FAKE_CLAUDE_PERM_TOOL = "Bash";
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: "rm -rf ~/Documents" });
    process.env.FAKE_CLAUDE_PERM_SOCKET = join(scratch, "brokerrsp-nothing-listens.sock");
    try {
      const turn = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId: "t-brokerrsp-down", text: "__fixture_permission_tool__", ...base });
      expect(() => assertConsumingBinding(turn.releaseBinding!)).not.toThrow();
      const sent = await instance.adapter.sendTurn(turn);
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
      // S1:52: transport loss before stopping seals; no ordinary deny can
      // escape the revoked proxy release authority as a fallback response.
      expect(done).toMatchObject({ ok: false });
      expect(() => assertConsumingBinding(turn.releaseBinding!)).toThrow("MEMORY_CONTEXT_REVOKED");
      expect(recorder.events.filter(e => e.turnId === sent.turnId && e.type === "request.opened")).toEqual([]);
      expect(recorder.events.filter(e => e.turnId === sent.turnId && e.type === "item.completed" && e.itemType === "tool")).toEqual([]);
      expect(recorder.events.filter(e => e.turnId === sent.turnId && e.type === "turn.completed")).toHaveLength(1);
      delete process.env.FAKE_CLAUDE_PERM_SOCKET;
      const next = await run("t-brokerrsp-down", "recovered", base);
      expect((await recorder.until(e => e.type === "turn.completed" && e.turnId === next.turnId))).toMatchObject({ ok: true });
    } finally {
      delete process.env.FAKE_CLAUDE_PERM_TOOL;
      delete process.env.FAKE_CLAUDE_PERM_INPUT;
      delete process.env.FAKE_CLAUDE_PERM_SOCKET;
    }
  });

  it("holdIdle after mounted settle confirms no idle engine; release cannot enable mounted prewarm", async () => {
    await create();
    const completed = await run("t-hold", "one", base);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / 8ca7e47a3e2: durable ending precedes
    // process teardown; require its exact closure receipt before asserting the PID is gone.
    await confirmFixtureTurnClosed(instance.adapter, "t-hold", completed.turnId);
    expect(warmPool.idleCount()).toBe(0);
    const pid = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP!, "utf8")).pid;
    expect(() => process.kill(pid, 0)).toThrow();
    const hold = await instance.adapter.holdIdle!();
    try {
      expect(hold.confirmed).toBe(true);
      expect(await instance.adapter.prewarm!("t-hold")).toBe(false);
    } finally { hold.release(); }
    expect(await instance.adapter.prewarm!("t-hold")).toBe(false);
    expect(dispatches()).toHaveLength(1);
  });

  it("holdIdle answers confirmed only after the idle engine process has really exited", async () => {
    await create();
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "30000";
    await run("t-hold-exit", "one", native);
    await eventually(() => warmPool.idleCount() === 1);
    const pid = (JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP!, "utf8")) as { pid: number }).pid;
    expect(() => process.kill(pid, 0)).not.toThrow(); // alive and idle
    const hold = await instance.adapter.holdIdle!();
    expect(hold.confirmed).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow(); // gone by the time the hold is confirmed, not merely asked to close
    hold.release();
  });

  describe("the prewarm fence", () => {
    const lostOf = (reason: string) => reuseStats.snapshot().spares.lost[reason] ?? 0;
    const startLogged = () => {
      const startLog = join(scratch, "starts.log");
      process.env.FAKE_CLAUDE_START_LOG = startLog;
      process.env.FAKE_CLAUDE_START_DELAY_MS = "50";
      return () => (existsSync(startLog) ? readFileSync(startLog, "utf8").split("\n").filter(Boolean).length : 0);
    };

    it("is handed the exact cursor the launch resumes, once, and a pass starts the engine", async () => {
      await create();
      await goColdNative("t-fence-pass");
      const fence = vi.fn();
      expect(await instance.adapter.prewarm!("t-fence-pass", { fence })).toBe(true);
      expect(fence.mock.calls).toEqual([[sessions.get("t-fence-pass")]]);
      expect(warmPool.idleCount()).toBe(1);
    });

    it("a stale remembered cursor spawns nothing: prewarm answers false and the spare ends lost fence:cursor-moved", async () => {
      await create();
      await goColdNative("t-fence-stale");
      const started = startLogged();
      const before = lostOf("fence:cursor-moved");
      const fence = () => { throw new PrewarmRefused("cursor-moved"); };
      expect(await instance.adapter.prewarm!("t-fence-stale", { fence })).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(started()).toBe(0);
      expect(warmPool.idleCount()).toBe(0);
      expect(lostOf("fence:cursor-moved")).toBe(before + 1);
      expect(prewarms().filter((line) => line.includes("failed="))).toEqual([]);
    });

    it("a seal landing between the harness check and the launch refuses at the spawn, and the next warm can pass", async () => {
      await create();
      await goColdNative("t-fence-seal");
      const started = startLogged();
      let sealed = false;
      const fence = () => { if (sealed) throw new PrewarmRefused("sealed"); };
      let open = () => {};
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const spy = vi.spyOn(warmPool, "beforeSpawn").mockImplementation(async () => { await gate; }); // the prewarm is parked just before its spawn
      try {
        const warming = instance.adapter.prewarm!("t-fence-seal", { fence });
        await new Promise((resolve) => setTimeout(resolve, 100));
        sealed = true;
        open();
        expect(await warming).toBe(false);
        expect(started()).toBe(0);
        spy.mockRestore();
        sealed = false;
        expect(await instance.adapter.prewarm!("t-fence-seal", { fence })).toBe(true);
      } finally { open(); spy.mockRestore(); }
    });

    it("an instance that moved refuses the launch as fence:instance-moved", async () => {
      await create();
      await goColdNative("t-fence-moved");
      const started = startLogged();
      const before = lostOf("fence:instance-moved");
      expect(await instance.adapter.prewarm!("t-fence-moved", { fence: () => { throw new PrewarmRefused("instance-moved"); } })).toBe(false);
      expect(started()).toBe(0);
      expect(lostOf("fence:instance-moved")).toBe(before + 1);
    });

    it("a parked spare holding another cursor is refused at dispatch: spawned reason=cursor", async () => {
      await create();
      await goColdNative("t-fence-wrong");
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "60000"; // the send comes inside the prewarm's time, however slow the machine
      expect(await instance.adapter.prewarm!("t-fence-wrong", { fence: () => {} })).toBe(true);
      await run("t-fence-wrong", "two", { ...native, resumeCursor: "another-session" });
      expect(dispatches().at(-1)).toContain("spawned reason=cursor");
    });
  });

  it("mounted prewarm is refused before the spawn/hold race can start", async () => {
    await create();
    await goCold("t-pw-hold-race");
    const spawn = vi.spyOn(warmPool, "beforeSpawn");
    try {
      const warming = instance.adapter.prewarm!("t-pw-hold-race");
      const hold = await instance.adapter.holdIdle!();
      try {
        expect(await warming).toBe(false);
        expect(hold.confirmed).toBe(true);
        expect(spawn).not.toHaveBeenCalled();
      } finally { hold.release(); }
      expect(await instance.adapter.prewarm!("t-pw-hold-race")).toBe(false);
      expect(dispatches()).toHaveLength(1);
      expect(warmPool.idleCount()).toBe(0);
    } finally { spawn.mockRestore(); }
  });

  it("a prewarm that is already starting meets the hold at its spawn: no engine is started, and the hold is confirmed", async () => {
    await create();
    await goCold("t-pw-hold-race");
    const spawn = vi.spyOn(warmPool, "beforeSpawn");
    try {
      const warming = instance.adapter.prewarm!("t-pw-hold-race");
      const hold = await instance.adapter.holdIdle!();
      try {
        expect(await warming).toBe(false);
        expect(hold.confirmed).toBe(true);
        expect(spawn).not.toHaveBeenCalled();
      } finally { hold.release(); }
      expect(await instance.adapter.prewarm!("t-pw-hold-race")).toBe(false);
      expect(dispatches()).toHaveLength(1);
      expect(warmPool.idleCount()).toBe(0);
    } finally { spawn.mockRestore(); }
  });

  it("refused mounted prewarm emits neither a turn nor a session event", async () => {
    await create();
    await goCold("t-pw-quiet");
    const turns = () => recorder.events.filter((e) => e.type === "turn.started").length;
    const before = recorder.events.length;
    expect(await instance.adapter.prewarm!("t-pw-quiet")).toBe(false);
    expect(recorder.events.length).toBe(before);
    expect(turns()).toBe(1);
  });

  it("refused mounted prewarm then send starts a fresh engine and announces its session", async () => {
    await create();
    await goCold("t-pw-reuse");
    expect(await instance.adapter.prewarm!("t-pw-reuse")).toBe(false);
    const sent = await run("t-pw-reuse", "two", base);
    expect(dispatches()).toHaveLength(2);
    expect(dispatches()[1]).toContain("process=spawned reason=no-process");
    const mine = recorder.events.filter((e) => e.turnId === sent.turnId).map((e) => e.type);
    expect(mine).toContain("turn.started");
    expect(mine).toContain("session.started");
    expect(mine.at(-1)).toBe("turn.completed");
    // S1 has no prewarm hold to adopt.
    expect(prewarms()).toHaveLength(0);
  });

  it("the first-token line tells a fresh session from a resumed one, cold or hot", async () => {
    await create();
    await goCold("t-pw-first"); // a new session on a new process
    await run("t-pw-first", "two", base); // a new process on the kept session
    await run("t-pw-first", "three", base); // another fresh process
    await eventually(() => lines.filter((l) => l.startsWith("claude first-token thread=t-pw-first")).length === 3);
    const tokens = lines.filter((l) => l.startsWith("claude first-token thread=t-pw-first"));
    expect(tokens[0]).toContain("process=spawned sealed=false resumed=false");
    expect(tokens[1]).toContain("process=spawned sealed=false resumed=true");
    expect(tokens[2]).toContain("process=spawned sealed=false resumed=true");
  });

  it("mounted prewarm after a routine is refused and the next send is cold", async () => {
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "60000";
    await create();
    await run("t-pw-stale", "one", base);
    await run("t-pw-stale", "routine", { ...base, background: true });
    await eventually(() => lines.some((l) => l.includes("claude close thread=t-pw-stale reason=mounted-single-use")));
    await eventually(() => warmPool.idleCount() === 0);
    const closesBefore = lines.filter((l) => l.startsWith("claude close thread=t-pw-stale")).length;
    expect(await instance.adapter.prewarm!("t-pw-stale")).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect(lines.filter((l) => l.startsWith("claude close thread=t-pw-stale"))).toHaveLength(closesBefore);
    expect(prewarms().filter((l) => l.includes("parked=true"))).toHaveLength(0);
    await run("t-pw-stale", "two", base);
    expect(dispatches().at(-1)).toContain("process=spawned reason=no-process");
  });

  it("the parked line prints only when the engine is still there and idle", async () => {
    await create();
    await goCold("t-pw-gone");
    const spy = vi.spyOn(warmPool, "markIdle").mockImplementation(async (_member, info) => { info.close("low memory"); });
    try {
      expect(await instance.adapter.prewarm!("t-pw-gone")).toBe(false);
    } finally { spy.mockRestore(); }
    expect(prewarms().filter((l) => l.includes("parked=true"))).toHaveLength(0);
  });

  it("mounted prewarm is refused and changed inputs still launch cold", async () => {
    await create();
    await goCold("t-pw-key");
    expect(await instance.adapter.prewarm!("t-pw-key")).toBe(false);
    await run("t-pw-key", "two", { ...base, model: "claude@claude-other" });
    expect(dispatches()).toHaveLength(2);
    expect(dispatches()[1]).toContain("process=spawned reason=no-process");
    // routeAsks is a permission change too
    await goCold("t-pw-routeasks");
    expect(await instance.adapter.prewarm!("t-pw-routeasks")).toBe(false);
    await run("t-pw-routeasks", "two", { ...base, routeAsks: true });
    expect(dispatches().at(-1)).toContain("process=spawned reason=no-process");
  });

  it.each([
    ["ordinary startup", {}],
    ["slow startup", { FAKE_CLAUDE_START_DELAY_MS: "600", MURAGE_PREWARM_FILE_GRACE_MS: "5000" }],
    ["launcher banner", { FAKE_CLAUDE_START_BANNER: "wrapper starting", FAKE_CLAUDE_START_DELAY_MS: "700" }],
    ["keep_alive", { FAKE_CLAUDE_START_FRAMES: JSON.stringify([{ type: "keep_alive" }]) }],
    ["non-init system frames", { FAKE_CLAUDE_START_FRAMES: JSON.stringify([{ type: "system", subtype: "task_started", task_id: "x" }, { type: "system", subtype: "status" }]) }],
    ["unmatched response", { FAKE_CLAUDE_START_FRAMES: JSON.stringify([{ type: "control_response", response: { subtype: "success", request_id: "not-ours", response: {} } }]) }],
    ["failed init", { FAKE_CLAUDE_INIT_ERROR: "1" }],
    ["system/init", { FAKE_CLAUDE_START_FRAMES: JSON.stringify([{ type: "system", subtype: "init", session_id: "s", model: "m", tools: [] }]) }],
    ["startup timeout", { FAKE_CLAUDE_START_DELAY_MS: "800", MURAGE_PREWARM_FILE_GRACE_MS: "200" }],
  ] as const)("mounted prewarm creates no credentials, config or CLI with %s", async (_name, knobs) => {
    useTmp(scratch);
    await create();
    await run("t-pw-files", "one", { ...base, system: "be brief" });
    for (const [key, value] of Object.entries(knobs)) process.env[key] = value;
    const startLog = join(scratch, "start.log");
    process.env.FAKE_CLAUDE_START_LOG = startLog;
    expect(await instance.adapter.prewarm!("t-pw-files")).toBe(false);
    expect(dispatches()).toHaveLength(1);
    expect(prewarms()).toHaveLength(0);
    expect(warmPool.idleCount()).toBe(0);
    expect(existsSync(startLog)).toBe(false);
    expect(readdirSync(scratch).filter(name => /^murage-(mcp|system|cred)-/.test(name))).toEqual([]);
  });

  it("a cold send after the pool let the engine go says it is waking up, before the engine starts", async () => {
    await create();
    // S1:10: only a mount-free draft can idle in the pool.
    const draft = { warmIdentity: base.warmIdentity, draftOnly: true as const };
    await run("t-pw-wake", "one", draft);
    await eventually(() => lines.some(line => line.includes("claude close thread=t-pw-wake reason=activity window")));
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "30000";
    const sent = await run("t-pw-wake", "two", draft);
    const mine = recorder.events.filter((e) => e.turnId === sent.turnId);
    const types = mine.map((e) => e.type);
    const wake = mine.findIndex((e) => e.type === "item.started" && String((e as { title?: string }).title).startsWith("Waking up"));
    expect(wake).toBeGreaterThan(-1);
    expect(wake).toBeGreaterThan(types.indexOf("turn.started"));
    expect(wake).toBeLessThan(types.indexOf("session.started"));
    expect(types.at(-1)).toBe("turn.completed");
    // told once: the next send on the live engine does not wake
    const next = await run("t-pw-wake", "three", draft);
    expect(recorder.events.filter((e) => e.turnId === next.turnId && e.type === "item.started" && String((e as { title?: string }).title).startsWith("Waking up"))).toHaveLength(0);
  });

  it("with no remembered args (a restart, an unknown thread) prewarm is a no-op", async () => {
    await create();
    expect(await instance.adapter.prewarm!("t-never-seen")).toBe(false);
    expect(dispatches()).toHaveLength(0);
    expect(warmPool.idleCount()).toBe(0);
  });

  it("a routine or memory turn is background: it remembers nothing to warm and keeps no spare", async () => {
    await create();
    await run("t-pw-bg", "routine", { ...base, background: true });
    expect(warmPool.idleCount()).toBe(0);
    expect(lines.some((l) => l.includes("claude close thread=t-pw-bg reason=mounted-single-use"))).toBe(true);
    expect(await instance.adapter.prewarm!("t-pw-bg")).toBe(false);
    expect(dispatches()).toHaveLength(1);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
