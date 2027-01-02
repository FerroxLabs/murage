import { signInBilling } from "../limit-backup.ts";
import { pickerModels } from "../../src/lib/provider-model-picker.ts";
import { setFluxKeyCatalog } from "../flux-key-models.ts";
import { creditAnswers } from "../testing/flux-credit-answers.ts";
import { EXPIRED_LINE } from "../testing/flux-key-refusals.ts";
import { withClaudeFixtureCwd } from "../testing/claude-s2-wire-receipt.ts";
import { confirmFixtureTurnClosed } from "../testing/turn-close-fixture.ts";
import { TurnSubmissionBoundary } from "../turn-dispatch-guard.ts";
import { assertConsumingBinding } from "../consuming-turn-response.ts";
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { createRequire } from "node:module";
import { claudeSessionFile, claudeSessionFiles, SESSION_BACKUP_SUFFIX } from "./claude-session-images.ts";
import * as thumbnails from "../image-thumbnail.ts";
import type { Shrink } from "../turn-images.ts";
import { CLAUDE_OWNER_ROUTING_NAMES, claudeFolderPaidElsewhere, claudeTableFor, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { fixtureCredentialFingerprint } from "../testing/fixture-dump.ts";
import { LEGACY_NAMES_ENV, withLegacyNames } from "../../shared/connected-app-names.ts";
import { buildRemoteMount } from "../custom-mcp-mounts.ts";
// Claude driver contract tests, run against the scripted fake CLI in
// server/testing/fake-claude-cli.ts — the driver must normalize the
// stream-json protocol into canonical events, keep argv hygiene (prompt
// over stdin, secrets stripped), and broker permission asks.
//
// These used to be POSIX-only: the fake CLI is a shebang script Windows
// cannot exec, and the broker is a unix socket. Both now go through
// resolveCliSpawn / permissionSocketPath, so they run everywhere.
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer as createNetServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { DATA_DIR, NATIVE_DIR, ensureDirs } from "../config.ts";
import { brokerSocketPath } from "../procs.ts";
import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { bindFixtureAdapter, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { claudeMountConfiguration } from "../testing/claude-mount-configuration.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { EventBus } from "../harness/bus.ts";
import { CLAUDE_BROKER_TOOL_TIMEOUT_MS, brokerSocketCandidates, ClaudeDriver, CLAUDE_BUILT_IN_AGENTS, CLAUDE_ISOLATION_CONTRACT, claudeCostSnapshot, claudeIsolation, claudeIsolationSettings, createPermissionBroker, permissionSocketPath, socketNameHasLiveListener, restoredCostBase, turnCostFromRunningTotal, type ClaudeConfig } from "./claude.ts";
import { resolveCall } from "../../shared/app-action-grant.ts";
import { autoVerdict } from "../auto-approve.ts";
import { CLAUDE_ORG_LOGIN_LINE, bashTargetsOf, claudeExecShell, claudeInProjectAllow, claudeInProjectHold, claudeMountRecords, stripCapturedCredentialNames, claudeShellRefusal } from "./claude.ts";
import { PHONE_TOOL_NAMES } from "../../shared/phone-jobs-contract.ts";
import { OWN_ALWAYS_ASK, OWN_BUILTINS, OWN_UNASKED, type OwnBuiltin } from "../../shared/own-servers.ts";
import { installMurageExec, murageExecPrefix, WRAPPER_SOURCE, writeExecEnvFile } from "./murage-exec.ts";
import { inProjectCheck } from "../../shared/in-project.ts";
import { claudeSensitiveAskRules } from "../../shared/sensitive-paths.ts";
import { spawnSync } from "node:child_process";
import { removeTempDir } from "../testing/cleanup.ts";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { CLAUDE_MANAGED_MCP_CONFLICT, CLAUDE_MIN_VERSION, CLAUDE_UPDATE_MESSAGE, claudeExecutableIdentity, claudeLaunchRefusal, claudeLaunchRefusalError, ClaudeUpdateRequired, claudeVersionBelow, claudeVersionVerdict, requireClaudeCliVersion, resetClaudeVersionGate, VERSION_FAILURE_BACKOFF_MS } from "./claude-guards.ts";
import * as localInject from "./local-inject.ts";
import { configureLocalServerStore } from "../local-servers.ts";
import * as procs from "../procs.ts";
import * as platform from "../platform-process-hooks.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { execChecks, resetExecChecks as resetProbeChecks, withExecCheckSpy } from "../testing/exec-check-spy.ts";
import { approveStartupWrite } from "../testing/startup-write.ts";
import * as claudeGuards from "./claude-guards.ts";
import { engineClosedLine } from "./stop-copy.ts";

// Setup imports can retain procs before a node:child_process module mock.
// Observe the actual probe entry, still delegating to its real pinned shell.
function resetExecChecks(): void {
  resetProbeChecks();
  const probe = procs.execCli;
  const spy = vi.spyOn(procs, "execCli").mockImplementation(withExecCheckSpy({ execFile: probe }).execFile);
  onTestFinished(() => spy.mockRestore());
}
import { removeTempDirSync } from "../testing/cleanup.ts";
import { TURN_ASK_FENCE_RULES } from "../../shared/ask-wording.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
// S04: mounted reuse is the warm.s2r flag (MAIN flips it); these suites exercise the reuse path, so it is ON here.
setWarmS2rSource(() => ({ warmS2r: true }));

// Explicit receipt injection for the scripted executable's identity I/O
// edge; native qualification and environment handling remain production code.
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

function observeEngine(threadId: string) {
  const spawned = vi.spyOn(procs, "spawnCli");
  onTestFinished(() => spawned.mockRestore());
  return () => {
    const index = spawned.mock.calls.findIndex(args => args[5]?.threadId === threadId);
    const result = spawned.mock.results[index];
    spawned.mockRestore();
    if (result?.type !== "return") throw new Error("Missing turn process");
    return result.value;
  };
}

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

/** Thread ids for the four ask-id-collision tests. Each must truncate to a
 * unique 8-char tag so no two tests share a broker socket/pipe name. */
const COLLISION_THREAD_IDS = ["t-dup-1", "t-dup-2", "t-dup-3", "t-dup-4"];

/** Connect to a broker socket and resolve once the connection is live. */
function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let retriesLeft = 20;
    const tryConnect = () => {
      const conn = connect(path);
      const onConnect = () => {
        conn.removeListener("error", onError);
        resolve(conn);
      };
      const onError = (error: NodeJS.ErrnoException) => {
        conn.removeListener("connect", onConnect);
        conn.destroy();
        // A Windows named pipe can briefly disappear while the server creates
        // its next pipe instance for another simultaneous client.
        if (process.platform === "win32" && error.code === "ENOENT" && retriesLeft-- > 0) {
          setTimeout(tryConnect, 25);
          return;
        }
        reject(error);
      };
      conn.once("connect", onConnect);
      conn.once("error", onError);
    };
    tryConnect();
  });
}

/** Returns a function that resolves, in order, with each `\n`-delimited JSON
 * message the broker writes back on `conn` — one call per expected answer. */
function answerQueue(conn: ReturnType<typeof connect>) {
  const waiters: Array<(msg: any) => void> = [];
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      waiters.shift()?.(JSON.parse(line));
    }
  });
  return () => new Promise<any>((resolve) => waiters.push(resolve));
}


/** murage-exec.ts withExecKeep (r4.5 B2): every string-command stanza carries MURAGE_EXEC_KEEP=mcp:<nonce>:<names>, the nonce
 *  being the CLI process's own MURAGE_EXEC_NONCE (execKeepHead), which the fake CLI dumps in its env. */
const execKeep = (seen: { env: Record<string, string | undefined> }, names: string): string => `mcp:${seen.env.MURAGE_EXEC_NONCE}:${names}`;
// The isolated mount fixture gives claudeShellServers a Bash path and no other PATH entries.
const withWinStanzaPath = (env: Record<string, string>) => process.platform === "win32" ? { ...env, PATH: "C:\\fixture\\bin" } : env;
const expectedNodeOptions = withHideInherit({ env: {} as NodeJS.ProcessEnv }).env.NODE_OPTIONS ?? "";


/** The server's own wiring of one logical turn's submission boundary (server/index.ts), so a driver test goes through the real boundary. */
function wiredBoundary(validate: () => void = () => {}, fencedWrites?: boolean) {
  const boundary = new TurnSubmissionBoundary();
  const withdraws = vi.fn();
  boundary.onNotWritten(withdraws);
  boundary.started(fencedWrites ?? true);
  return {
    boundary, withdraws,
    input: {
      beforeSubmit: () => boundary.beforeSubmit(validate),
      notWritten: () => boundary.notWritten(),
      attemptWritten: (id: number | void) => boundary.attemptWritten(id),
      attemptUncertain: (id: number | void) => boundary.attemptUncertain(id),
      attemptNotWritten: (id: number | void) => boundary.attemptNotWritten(id),
      attemptSettled: (id: number | void) => boundary.attemptSettled(id),
    },
  };
}

describe("ClaudeDriver.decodeConfig", () => {
  it("defaults to the claude binary with acceptEdits", () => {
    expect(ClaudeDriver.decodeConfig({})).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
    expect(ClaudeDriver.decodeConfig(undefined)).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
  });

  it("accepts the three known permission modes", () => {
    for (const permissionMode of ["acceptEdits", "auto", "bypassPermissions"] as const) {
      expect(ClaudeDriver.decodeConfig({ permissionMode }).permissionMode).toBe(permissionMode);
    }
  });

  it("books a turn's share of the CLI's running cost total", () => {
    // a process's first turn has no earlier total: its figure is its own
    expect(turnCostFromRunningTotal(1.5822674, null)).toBe(1.5822674);
    // later turns book the growth — the incident's two consecutive totals
    expect(turnCostFromRunningTotal(1.7255570000000002, 1.5822674)).toBe(0.1432896);
    // without the float noise of subtracting two totals
    expect(turnCostFromRunningTotal(0.03, 0.02)).toBe(0.01);
    expect(turnCostFromRunningTotal(0.02, 0.02)).toBe(0);
    expect(turnCostFromRunningTotal(null, 0.02)).toBeNull();
    // a total below the earlier one cannot be the same count: never negative
    expect(turnCostFromRunningTotal(0.004, 0.02)).toBe(0.004);
  });

  it("finds the running cost the CLI restored for a resumed session", () => {
    // Real frames (2.1.282). modelUsage counts [input, cache read, cache
    // write, output] per model for the whole session; usage is the turn's own.
    const opus = (total: number, tokens: [number, number, number, number]) => claudeCostSnapshot(total, {
      "claude-opus-5-5": { inputTokens: tokens[0], cacheReadInputTokens: tokens[1], cacheCreationInputTokens: tokens[2], outputTokens: tokens[3], costUSD: total },
    })!;
    const earlier = [
      opus(1.5822674, [18, 776097, 103347, 30010]),
      opus(1.7255570000000002, [24, 1167845, 107739, 31499]),
      opus(3.2557024000000006, [34, 1682172, 227804, 54835]),
      opus(4.3538464, [36, 1682172, 353781, 59351]),
    ];
    // This resumed launch restored the 3.2557 state, not the later 4.3538 one.
    const resumed = opus(4.212299000000001, [60, 3542515, 254587, 73343]);
    expect(restoredCostBase(earlier, resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(3.2557024000000006);
    // A fresh session restored nothing; a side call on another model (a
    // title from Haiku) is in modelUsage but not in the turn's usage.
    const fresh = claudeCostSnapshot(0.20990999999999999, {
      "claude-haiku-4-5-20251001": { inputTokens: 978, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 10, costUSD: 0.001028 },
      "claude-sonnet-5": { inputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 52057, outputTokens: 65, costUSD: 0.208882 },
    })!;
    expect(restoredCostBase([], fresh, { input: 2, cacheRead: 0, cacheWrite: 52057, output: 65 })).toBe(0);
    // An interrupted turn's work was restored but never reported: measure
    // from the latest known state inside the new counts, so that work is
    // booked once, with this turn.
    const beforeInterrupt = opus(0.8265352, [20, 559016, 79339, 3997]);
    const afterInterrupt = opus(3.0735268, [86, 4211334, 254837, 9611]);
    expect(restoredCostBase([beforeInterrupt], afterInterrupt, { input: 48, cacheRead: 2873716, cacheWrite: 142479, output: 3805 })).toBe(0.8265352);
    // No known state at all: the whole figure.
    expect(restoredCostBase([], resumed, { input: 26, cacheRead: 1860343, cacheWrite: 26783, output: 18508 })).toBe(0);
    expect(claudeCostSnapshot(null, {})).toBeNull();
  });

  it("matches a resumed turn split over two models by the sum of its growth", () => {
    // States A=2 ($0.01) and A=3 ($0.02); the resume restored the first, and
    // the turn used one input token on each of A and B. Its usage counts both.
    const state = (total: number, models: Record<string, number>) => claudeCostSnapshot(total, Object.fromEntries(
      Object.entries(models).map(([model, input]) => [model, { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: 0 }]),
    ))!;
    const earlier = [state(0.01, { A: 2 }), state(0.02, { A: 3 })];
    expect(restoredCostBase(earlier, state(0.03, { A: 3, B: 1 }), { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.01);
  });

  it("measures from the latest known state, not the highest total", () => {
    // A resume that went back to an older state leaves a later state with a
    // lower total (4.3538 then 4.2123 in a real session). With no exact fit,
    // the latest state inside the new counts is the start.
    const state = (total: number, input: number) => claudeCostSnapshot(total, {
      A: { inputTokens: input, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: total },
    })!;
    const earlier = [state(0.05, 5), state(0.03, 4)];
    expect(restoredCostBase(earlier, state(0.06, 8), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(0.03);
  });

  it("throws on an invalid permissionMode (registry downgrades this to a shadow)", () => {
    expect(() => ClaudeDriver.decodeConfig({ permissionMode: "yolo" })).toThrow(/permissionMode/);
  });

  it("normalizes and deduplicates built-in tool lists", () => {
    expect(
      ClaudeDriver.decodeConfig({
        tools: [" Read ", "WebFetch", "Read"],
        disallowedTools: [" Bash(git *) ", "Bash(git *)"],
      }),
    ).toMatchObject({
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)"],
    });
    expect(ClaudeDriver.decodeConfig({ tools: [] }).tools).toEqual([]);
  });

  it.each([
    ["tools", "Read"],
    ["tools", ["Read", " "]],
    ["disallowedTools", [42]],
  ])("rejects invalid %s configuration", (field, value) => {
    expect(() => ClaudeDriver.decodeConfig({ [field]: value })).toThrow(new RegExp(field));
  });

  it.skipIf(process.platform !== "win32")("names permission pipes per harness process", () => {
    expect(permissionSocketPath("thread-abc")).toMatch(
      new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\murage-perm-${process.pid}-thre[0-9a-f]{32}$`),
    );
  });

  it("keeps threads whose ids share a prefix on distinct sockets", () => {
    // the truncated prefix agrees; only the digest separates them — without
    // it, Windows pipes for these two threads would collide and race
    expect(permissionSocketPath("t-perm-dup-1")).not.toBe(permissionSocketPath("t-perm-dup-2"));
  });

  it("advertises local CUA in bypassPermissions mode: the broker runs on every turn (Rule 69b)", async () => {
    const bypass = await ClaudeDriver.create({
      instanceId: "claude-bypass",
      displayName: "Claude Bypass",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    expect(bypass.adapter.capabilities.localComputerMcp).toBe(true);
    await bypass.dispose();
  });

  it("gives each collision test a distinct broker pipe path", () => {
    const paths = COLLISION_THREAD_IDS.map((threadId) => permissionSocketPath(threadId));
    expect(new Set(paths).size).toBe(COLLISION_THREAD_IDS.length);
  });

  // OpenMausBot d83f5b3b3 (#1102): the broker table is process-wide, so the bot is part of the socket's name.
  it("gives two bots distinct broker sockets even when their turns share a thread id", () => {
    const shared = "t-shared-by-two-bots";
    expect(permissionSocketPath(shared, "bot-chief")).not.toBe(permissionSocketPath(shared, "bot-cliff"));
    expect(permissionSocketPath(shared, "bot-chief")).toBe(permissionSocketPath(shared, "bot-chief"));
    const chief = brokerSocketCandidates(shared, "bot-chief");
    const cliff = brokerSocketCandidates(shared, "bot-cliff");
    expect(chief[0]).toBe(permissionSocketPath(shared, "bot-chief"));
    if (process.platform !== "win32") expect(chief[1]).not.toBe(cliff[1]);
    for (const path of chief) expect(cliff).not.toContain(path);
  });

  it("keeps the deterministic path as the first broker candidate", () => {
    const candidates = brokerSocketCandidates("t-candidates");
    expect(candidates[0]).toBe(permissionSocketPath("t-candidates"));
    if (process.platform === "win32") {
      // pipes are never unlinkable, so a held name needs fresh fallbacks
      expect(candidates.length).toBeGreaterThan(1);
      expect(new Set(candidates).size).toBe(candidates.length);
    } else {
      // macOS has a small Unix-socket path limit, so a deep HOME needs a
      // short fallback under the OS temp root.
      expect(candidates).toHaveLength(2);
      expect(candidates[1]).toMatch(/murage-perm-[0-9a-f]{32}\.sock$/);
      expect(candidates[1]).not.toBe(candidates[0]);
    }
  });

  // #1102: a broker never unlinks a socket another broker still listens on.
  it.skipIf(process.platform === "win32")("tells a live broker socket from a dead or foreign name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mp-"));
    const live = join(dir, "l.sock");
    const server = createNetServer(() => {});
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
      server.listen(live);
    });
    try {
      expect(await socketNameHasLiveListener(live)).toBe(true);
      const plain = join(dir, "plain");
      writeFileSync(plain, "x");
      expect(await socketNameHasLiveListener(plain)).toBe(false);
      expect(await socketNameHasLiveListener(join(dir, "absent.sock"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await removeTempDir(dir);
    }
  });

  // Windows can't listen on filesystem socket paths at all (EACCES), so the
  // unbindable-first-candidate unit runs on POSIX; the fake-CLI e2e below
  // covers the real pipe fallback on Windows CI.
  it.skipIf(process.platform === "win32" || process.getuid?.() !== 0)(
    "refuses to bind over a socket name owned by another uid, and takes the next candidate",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-broker-foreign-"));
      const planted = join(dir, "planted.sock");
      writeFileSync(planted, "");
      chownSync(planted, 54321, 54321);
      const free = join(dir, "free.sock");
      const broker = await createPermissionBroker({ socketPaths: [planted, free], onAsk: () => {}, onResolve: () => {} });
      try {
        expect(broker.socketPath).toBe(free);
        expect(lstatSync(planted).uid).toBe(54321);
        expect(lstatSync(planted).isSocket()).toBe(false);
      } finally {
        await broker.close();
        removeTempDirSync(dir);
      }
    },
  );

  // U1 M4: two brokers started together for the SAME name must not both see it
  // absent; the second one would unlink the first one's live socket.
  it(
    "two brokers started together for one name: one binds, the other never removes its live socket",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-broker-race-"));
      const name = brokerSocketPath(dir, basename(dir));
      const settled = await Promise.allSettled([
        createPermissionBroker({ socketPaths: [name], onAsk: () => {}, onResolve: () => {} }),
        createPermissionBroker({ socketPaths: [name], onAsk: () => {}, onResolve: () => {} }),
      ]);
      const bound = settled.filter((result) => result.status === "fulfilled");
      try {
        expect(bound).toHaveLength(1);
        expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
        // the winner still answers on its name
        const conn = connect(name);
        await new Promise<void>((resolve, reject) => { conn.on("connect", resolve); conn.on("error", reject); });
        conn.destroy();
      } finally {
        for (const result of bound) if (result.status === "fulfilled") await result.value.close();
        removeTempDirSync(dir);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds the next candidate when the first is unbindable, and asks round-trip on it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-broker-fallback-"));
      const held = join(dir, "held.sock");
      // a directory squats the path the way a hung child holds a pipe:
      // unlink fails, listen fails — the broker must move on, not go dark
      mkdirSync(held);
      const free = join(dir, "free.sock");
      const asks: Array<{ id: string }> = [];
      const broker = await createPermissionBroker({
        socketPaths: [held, free],
        onAsk: (ask) => asks.push(ask),
        onResolve: () => {},
      });
      try {
        expect(broker.socketPath).toBe(free);
        const conn = connect(free);
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        const answered = new Promise<{ behavior: string }>((resolve) => {
          let buf = "";
          conn.on("data", (c) => {
            buf += c;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        conn.write(JSON.stringify({ t: "ask", id: "ask-fb", tool: "Bash", input: { command: "echo hi" } }) + "\n");
        await expect.poll(() => asks.length).toBe(1);
        expect(broker.answer("ask-fb", "allow")).toBe(true);
        expect(await answered).toMatchObject({ behavior: "allow" });
        conn.end();
      } finally {
        broker.close();
        removeTempDirSync(dir);
      }
    },
  );

  it.skipIf(process.platform === "win32")("a question stays open with no note on its turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-project-question-"));
    const resolved: string[] = [];
    const broker = await createPermissionBroker({ socketPaths: [join(dir, "question.sock")],
      onAsk: () => {}, onResolve: ask => resolved.push(ask.source) });
    try {
      const conn = connect(broker.socketPath);
      await new Promise<void>((resolve, reject) => { conn.on("connect", resolve); conn.on("error", reject); });
      conn.write(JSON.stringify({ t: "ask", id: "question", tool: "AskUserQuestion", input: { questions: [{ question: "Which folder?", header: "Folder", options: [{ label: "One", description: "First" }, { label: "Two", description: "Second" }], multiSelect: false }] } }) + "\n");
      await new Promise(resolve => setTimeout(resolve, 1200));
      expect(resolved).toEqual([]);
      expect(broker.answer("question", "deny")).toBe(true);
      conn.end();
    } finally { broker.close(); removeTempDirSync(dir); }
  });

  it.skipIf(process.platform === "win32")(
    "a permission ask waits for the owner on every turn: no deny deadline is armed (Sean 10-29)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-broker-hold-"));
      const sock = join(dir, "hold.sock");
      const asked: string[] = [];
      const resolved: Array<{ id: string; source: string }> = [];
      const originalTimeout = globalThis.setTimeout;
      const longTimers: number[] = [];
      const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) => {
        if (typeof delay === "number" && delay >= 60_000) longTimers.push(delay);
        return originalTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      const broker = await createPermissionBroker({
        socketPaths: [sock],
        onAsk: (ask) => asked.push(ask.id),
        onResolve: (ask) => resolved.push({ id: ask.id, source: ask.source }),
      });
      try {
        const conn = connect(broker.socketPath);
        await new Promise<void>((resolve, reject) => { conn.on("connect", resolve); conn.on("error", reject); });
        conn.write(JSON.stringify({ t: "ask", id: "plain", tool: "Bash", input: { command: "echo hi" } }) + "\n");
        await expect.poll(() => asked).toEqual(["plain"]);
        await new Promise((resolve) => originalTimeout(resolve, 200));
        expect(longTimers).toEqual([]);
        expect(resolved).toEqual([]);
        expect(broker.answer("plain", "allow")).toBe(true);
        await expect.poll(() => resolved).toEqual([{ id: "plain", source: "user" }]);
        conn.end();
      } finally {
        timerSpy.mockRestore();
        broker.close();
        removeTempDirSync(dir);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects instead of returning an occupied path when every candidate is unavailable",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-broker-unavailable-"));
      const heldOne = join(dir, "held-one.sock");
      const heldTwo = join(dir, "held-two.sock");
      mkdirSync(heldOne);
      mkdirSync(heldTwo);
      try {
        await expect(
          createPermissionBroker({
            socketPaths: [heldOne, heldTwo],
            onAsk: () => {},
            onResolve: () => {},
          }),
        ).rejects.toThrow(/could not bind a local socket/);
      } finally {
        removeTempDirSync(dir);
      }
    },
  );
});

describe("ClaudeDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let mountFreeLifecycleControl = false;
  const prewarmControlNames = new Set([
    "a waiting PREWARM send is not marked by a Stop: it is not a user send",
    "C1: a dispose while a send waits on a held prewarm: the send ends closing (pair), never busy, and nothing spawns",
    "G2 prewarm: a Stop All reaches a held prewarm (it is gate-checked like a send): it parks nothing and spawns nothing",
    "A5: a Claude relaunch whose prompt fence is refused by the outer fence withdraws exactly once for the refusal",
  ]);
  let recorder: EventRecorder;
  let scratch: string;

  // red-at-4df086541 admission; control configuration (design line 397).
  const inspectRefusedMount = async (turn: SendTurnInput) => {
    const dump = process.env.FAKE_CLAUDE_DUMP!;
    const before = [...recorder.events];
    expect(existsSync(dump)).toBe(false);
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(turn), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(existsSync(dump)).toBe(false);
    expect(recorder.events).toEqual(before);
    // The original config assertions inspect genuine producer output. This
    // artifact is explicitly not a fake engine's successful-launch report.
    writeFileSync(dump, JSON.stringify(claudeMountConfiguration(turn)));
  };

  // The fake CLI holds its first init until its MCP children are this old, so they started before init. A second-grained
  // `ps etime` start needs 2 s to land in an earlier clock second; Linux reads exact /proc starts (process-tree.ts
  // linuxExactStarts), where the "inside init's own clock second" row below keeps a child started 50 ms before init.
  const mcpBaselineMs = process.platform === "linux" ? "250" : "2000";
  const create = async (
    mode?: string,
    environment: Record<string, string> = {},
    config: Partial<ClaudeConfig> = {},
  ) => {
    if (mode) process.env.FAKE_CLAUDE_MODE = mode;
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment: { FAKE_CLAUDE_MCP_BASELINE_MS: mcpBaselineMs, ...environment },
      enabled: true,
      config: {
        ...config,
        cli: config.cli ?? FAKE_CLI,
        permissionMode: config.permissionMode ?? "acceptEdits",
      },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    if (mountFreeLifecycleControl) {
      // These cases prove Stop/prewarm ordering, with no external tool use.
      // A tool-less draft is the real supported prewarm contract; mounted
      // prewarm stays refused by production without changing these controls.
      const send = instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.sendTurn = turn => send({ ...turn, draftOnly: true, integrations: undefined });
    }
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(({ task }) => {
    mountFreeLifecycleControl = prewarmControlNames.has(task.name);
    // The per-test refusePromptsBeforePipe helper owns the sole spawn spy
    // and proves that every failed launch wrote zero bytes. Stacking another
    // spy here makes Vitest call the same mock recursively.
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_DUMP_LOG;
    delete process.env.FAKE_CLAUDE_CHILD_PID;
    delete process.env.FAKE_CLAUDE_REFUSE;
    delete process.env.FAKE_CLAUDE_VERSION;
    delete process.env.CLAUDE_CODE_PLUGIN_DIRS;
    resetClaudeVersionGate();
    invalidateCliVersions();
    delete process.env.FAKE_CLAUDE_TRANSIENTS;
    delete process.env.FAKE_CLAUDE_PARTIAL_FAILS;
    delete process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS;
    delete process.env.FAKE_CLAUDE_DIE_MID_PROMPT;
    delete process.env.FAKE_CLAUDE_FAIL_AFTER;
    delete process.env.FAKE_CLAUDE_SIDE_EFFECTS;
    delete process.env.FAKE_CLAUDE_STATE;
    delete process.env.FAKE_CLAUDE_RETRY_SCALE;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.MURAGE_TTS_KEY;
    // setup.ts clears this once per file; the Flux routing tests set it per
    // test, so it must not leak into the catalog assertions that follow.
    delete process.env.FLUX_API_KEY;
    delete process.env.MURAGE_CLAUDE_SESSION_IDLE_MS;
    delete process.env.MURAGE_CLAUDE_SESSION_IDLE_MIN_MS;
    delete process.env.FAKE_CLAUDE_COMMANDS;
    delete process.env.FAKE_CLAUDE_CONTROL_LOG;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it.each([
    ["Claude account", "claude.ai", {}],
    ["Console account", "api_key", {}],
    ["API key", "api_key", { ANTHROPIC_API_KEY: "fixture" }],
    ["Bedrock", "third_party", { CLAUDE_CODE_USE_BEDROCK: "1" }],
    ["Vertex", "third_party", { CLAUDE_CODE_USE_VERTEX: "1" }],
    ["Foundry", "third_party", { CLAUDE_CODE_USE_FOUNDRY: "1" }],
    ["gateway", "oauth_token", { ANTHROPIC_BASE_URL: "https://gateway.invalid", ANTHROPIC_AUTH_TOKEN: "fixture" }],
  ] as const)("desktop accepts the CLI's %s for the status probe and turn", async (_, method, env) => {
    writeFileSync(join(scratch, "settings.json"), JSON.stringify({ env }));
    await create(undefined, { FAKE_CLAUDE_AUTH_METHOD: method, FAKE_CLAUDE_CHECK_SETTINGS: Object.keys(env).join(",") }, { configDir: scratch });
    const status = await instance.snapshot();
    expect(status.state === "available" && status.authenticated).toBe(true);
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "desktop-method", text: "hi" });
    const end = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    expect(end.type === "turn.completed" && end.ok).toBe(true);
  });

  it.each(["", undefined])("dispatches an empty native selection %s with the catalog default", async model => {
    const dump = join(scratch, "blank-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "blank-model", text: "hi", model });
    const completed = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    expect(completed, JSON.stringify(recorder.events.filter(event => event.type === "runtime.error"))).toMatchObject({ ok: true });
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--model") + 1]).toBe(instance.models.default);
    expect(instance.models.default).toBe("claude-sonnet-5-5");
  });

  it("reports exactly one usage total for each of two turns on the same process",async()=>{
    const dump=join(scratch,"usage-process.json");process.env.FAKE_CLAUDE_DUMP=dump;
    await create();const pids=new Set<number>();
    for(let n=0;n<2;n++){const sent=await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId:"usage-two",text:"hi"});await recorder.until(e=>e.type==="turn.completed"&&e.turnId===sent.turnId);pids.add(JSON.parse(readFileSync(dump,"utf8")).pid);}
    expect(pids.size).toBe(1);
    const completed=recorder.events.filter(e=>e.type==="turn.completed");expect(completed).toHaveLength(2);
    for(const event of completed)expect(event).toMatchObject({ok:true,usage:{input:12,output:5,cachedInput:2}});
  });

  // Claude Code names its "/" commands on every init and describes them in
  // the answer to the SDK's `initialize` control request (2.1.x). Both halves
  // are read; terminal-bound commands and the ones Murage keeps out are not
  // offered.
  it("reports Claude Code's own commands with their descriptions", async () => {
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    const controlLog = join(scratch, "control.log");
    process.env.FAKE_CLAUDE_CONTROL_LOG = controlLog;
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-commands", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(controlLog, "utf8")).toContain('"subtype":"initialize"');
    const reports = recorder.events.filter((e) => e.type === "engine.commands") as Array<Extract<RuntimeEvent, { type: "engine.commands" }>>;
    expect(reports.length).toBeGreaterThan(0);
    expect(reports.at(-1)!.commands).toEqual([
      { name: "compact", description: "Clear conversation history but keep a summary in context", hint: "<optional custom summarization instructions>" },
      { name: "context", description: "Show current context usage" },
      { name: "review", description: "Review a pull request" },
    ]);
  });

  it("sends a command turn as the command alone and shows a local command's answer", async () => {
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-context", text: "/context", engineCommand: { name: "context", args: "" }, system: "You are Moss." });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(dump, "utf8")).prompt.message.content).toBe("/context");
    expect(recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")).toMatchObject({ text: "FAKE_CONTEXT 12k of 200k tokens used" });
  });

  it("W6d keeps a failed native /compact resume on the requested session", async () => {
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    process.env.FAKE_CLAUDE_RESUMED_API_ERROR = "1";
    const dump = join(scratch, "compact-resume.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    try {
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "compact-resume", text: "/compact",
        resumeCursor: "original-session", engineCommand: { name: "compact", args: "" } });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
      const captured = JSON.parse(readFileSync(dump, "utf8"));
      expect(captured.argv.slice(captured.argv.indexOf("--resume"), captured.argv.indexOf("--resume") + 2)).toEqual(["--resume", "original-session"]);
      expect(captured.argv).not.toContain("--session-id");
      expect(captured.prompt.message.content).toBe("/compact");
      expect(recorder.events.filter(event => event.type === "session.started")).toEqual([expect.objectContaining({ sessionId: "original-session" })]);
    } finally {
      delete process.env.FAKE_CLAUDE_RESUMED_API_ERROR;
    }
  });

  it.each([false, true])("W2 writes /compact to the same Claude session (cold=%s)", async cold => {
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const dump = join(scratch, "compact-exact.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    try {
      await create();
      const threadId = "compact-exact";
      const cwd = fixtureBotFolder();
      // q1024-toolgaps2: a draft turn mounts no agents server, so its rule line (pre-set here so /compact keeps the warm process) is the fenced-block one
      const turn = { draftOnly: true as const, cwd, threadId, system: TURN_ASK_FENCE_RULES };
      const first = await instance.adapter.sendTurn({ ...turn, text: "First ordinary message" });
      const native = await recorder.until(event => event.type === "session.started" && event.turnId === first.turnId);
      expect(native.type).toBe("session.started");
      if (native.type !== "session.started") throw new Error("Claude did not publish a session");
      const resumeCursor = native.sessionId!;
      await recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId);
      const second = await instance.adapter.sendTurn({ ...turn, text: "Second ordinary message", resumeCursor });
      await recorder.until(event => event.type === "turn.completed" && event.turnId === second.turnId);
      const previous = JSON.parse(readFileSync(dump, "utf8"));
      if (cold) await instance.adapter.resetSession!(threadId);
      const compact = await instance.adapter.sendTurn({ ...turn, text: "/compact", resumeCursor, engineCommand: { name: "compact", args: "" } });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === compact.turnId)).toMatchObject({ ok: true });
      const captured = JSON.parse(readFileSync(dump, "utf8"));
      expect(captured.prompt.message.content).toBe("/compact");
      if (cold) {
        expect(captured.pid).not.toBe(previous.pid);
        expect(captured.argv.slice(captured.argv.indexOf("--resume"), captured.argv.indexOf("--resume") + 2)).toEqual(["--resume", resumeCursor]);
      } else {
        expect(captured.pid).toBe(previous.pid);
      }
    } finally {
      delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN;
    }
  });

  it("W6e refuses if the warm Claude session changes before stdin is written", async () => {
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const dump = join(scratch, "compact-warm.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const spawned = vi.spyOn(procs, "spawnCli");
    try {
      await create();
      const turn = { draftOnly: true as const, cwd: fixtureBotFolder(), threadId: "compact-warm-race", system: TURN_ASK_FENCE_RULES };
      const first = await instance.adapter.sendTurn({ ...turn, text: "Ordinary turn" });
      const native = await recorder.until(event => event.type === "session.started" && event.turnId === first.turnId);
      if (native.type !== "session.started" || !native.sessionId) throw new Error("Claude did not publish a session");
      await recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId);
      const child = spawned.mock.results.at(-1)?.value;
      expect(child?.stdout).toBeDefined();
      const before = readFileSync(dump, "utf8");
      let changed = false;
      const unsubscribe = instance.adapter.onEvent(event => {
        if (event.type !== "turn.started" || event.turnId === first.turnId || changed) return;
        changed = true;
        child.stdout.emit("data", Buffer.from('{"type":"system","subtype":"init","session_id":"other-session"}\n'));
      });
      try {
        const compact = await instance.adapter.sendTurn({
          ...turn, text: "/compact", resumeCursor: native.sessionId, engineCommand: { name: "compact", args: "" },
        });
        expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === compact.turnId))
          .toMatchObject({ ok: false, stopReason: "command_needs_session" });
        expect(changed).toBe(true);
        expect(spawned).toHaveBeenCalledTimes(1);
        expect(readFileSync(dump, "utf8")).toBe(before);
      } finally {
        unsubscribe();
      }
    } finally {
      spawned.mockRestore();
      delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN;
    }
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-happy", text: "hi", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed");

    // An engine that needs more than MCP_WAIT_CHIP_AFTER_MS to start adds one waiting line, opened and closed before the reply.
    const waitLine = (e: RuntimeEvent) => "itemId" in e && e.itemId === `mcp-wait-${turnId}`;
    const waiting = recorder.events.filter(waitLine).map((e) => e.type);
    expect(waiting).toEqual(waiting.length ? ["item.started", "item.completed"] : []);
    const types = recorder.events.filter((e) => !waitLine(e)).map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // assistant_text
      "item.started", // tool tu-1
      "thread.token-usage.updated",
      "item.completed", // tool tu-1 result
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "claudeAgent")).toBe(true);

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 12, output: 5, cachedInput: 2 }); // input + cache_read, cache_read named
    const done = recorder.events.at(-1)!;
    // usage on the settle is the turn total from the result message, so
    // the harness has one figure to bank per turn
    expect(done).toMatchObject({ type: "turn.completed", ok: true, cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("keeps a helper's own message out of the bot's reply, errors and usage, and still shows the helper's tools", async () => {
    const helper = (frame: Record<string, unknown>) => ["raw", JSON.stringify({ parent_tool_use_id: "tu-task", ...frame })];
    await create(undefined, { FAKE_CLAUDE_SCRIPT: JSON.stringify([[
      ["text", "I asked a helper."],
      helper({ type: "assistant", message: { content: [{ type: "text", text: "HELPER WORDS" }], usage: { input_tokens: 900, output_tokens: 90 } } }),
      helper({ type: "assistant", is_api_error_message: true, message: { content: [{ type: "text", text: "Please run /login · API Error: 401" }] }, error: "authentication_failed" }),
      helper({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-helper", name: "Read", input: { file_path: "a.txt" } }] } }),
      helper({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-helper", is_error: false, content: "ok" }] } }),
      ["text", "The helper is done."],
    ]]) });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-helper-frames", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    const events = recorder.events as any[];
    expect(events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text").map((e) => e.text)).toEqual(["I asked a helper.", "The helper is done."]);
    expect(JSON.stringify(events.filter((e) => e.type === "content.delta"))).not.toContain("HELPER WORDS");
    expect(events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(events.filter((e) => e.type === "thread.token-usage.updated").map((e) => e.input)).not.toContain(900);
    expect(events.filter((e) => e.itemId === "tu-helper").map((e) => e.type)).toEqual(["item.started", "item.completed"]);
  });

  it("streams partial-message text deltas without re-emitting the whole message", async () => {
    await create("stream");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stream", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const deltas = recorder.events.filter((e) => e.type === "content.delta");
    const text = deltas.filter((d: any) => d.streamKind === "assistant_text");
    // two streamed chunks, and NO third full-text fallback delta after them
    expect(text.map((d: any) => d.delta)).toEqual(["hello from ", "fake claude"]);
    // subagent narration (parent_tool_use_id) never surfaces
    expect(text.some((d: any) => d.delta.includes("SUBAGENT"))).toBe(false);
    // reasoning streams on its own kind
    expect(deltas.some((d: any) => d.streamKind === "reasoning_text" && d.delta === "hmm")).toBe(true);
    // the settled message still lands exactly once
    const settled = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("hello from fake claude");
  });

  it("passes on a running tool's heartbeat as tool activity, so a long tool is not taken for a stall", async () => {
    // Upstream #3328.
    await create("tool-heartbeat");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-heartbeat", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    const beat = types.indexOf("item.updated");
    expect(beat).toBeGreaterThan(-1);
    expect(recorder.events[beat]).toMatchObject({ itemType: "tool", threadId: "t-heartbeat" });
    expect(beat).toBeGreaterThan(types.indexOf("item.started"));
    expect(beat).toBeLessThan(types.lastIndexOf("item.completed"));
  });

  it("drops a heartbeat that lands after the turn settled, so it cannot keep a newer turn alive", async () => {
    await create("tool-heartbeat-late");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-heartbeat-late", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    // the late line follows the result on the same stream
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(recorder.events.filter((e: any) => e.type === "item.updated" && e.itemType === "tool")).toEqual([]);
  });

  it.each(["not-logged-in", "not-logged-in-success-result"])("routes signed-out CLI mode %s to setup and one failed auth terminal", async mode => {
    await create(mode);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auth", text: "hi" });
    await recorder.until(event => event.type === "turn.completed");
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: "Not logged in · Please run /login", setup: true, authRequired: true }),
    ]);
    expect(recorder.events.some((event: any) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.some(event => event.type === "content.delta")).toBe(false);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ ok: false, stopReason: "auth_required" }),
    ]);
  });

  it("gives an org-disabled login its plain line and the sign-in path, not a bot reply", async () => {
    await create("org-login-off");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-org-off", text: "hi" });
    await recorder.until(event => event.type === "turn.completed");
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: CLAUDE_ORG_LOGIN_LINE, setup: true, authRequired: true }),
    ]);
    expect(recorder.events.some((event: any) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ ok: false, stopReason: "auth_required" }),
    ]);
  });

  // Upstream #1840 (0.1.61 triage row 2): a model newer than the installed
  // Claude Code is a setup problem the owner fixes by updating, not a reply.
  it("settles an outdated CLI as update_required without emitting an assistant reply", async () => {
    const message = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.";
    await create("api-error", { FAKE_CLAUDE_API_ERROR: message });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message, setup: true, claudeUpdate: true }));
    expect(recorder.events.some((event: any) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it("keeps update_required when the CLI exits after the refusal with no result (audit round 1, Kimi 2)", async () => {
    const message = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.";
    await create("api-error-exit", { FAKE_CLAUDE_API_ERROR: message });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update-exit", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message, setup: true, claudeUpdate: true }),
    ]);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it("retires an outdated child before retry while a healthy pooled session stays", async () => {
    await create(undefined, { FAKE_CLAUDE_API_ERROR: "Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required." });
    const healthyDump = join(scratch, "healthy-session.json");
    process.env.FAKE_CLAUDE_DUMP = healthyDump;
    const healthy = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update-healthy", text: "keep this session" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === healthy.turnId);
    const healthyPid = JSON.parse(readFileSync(healthyDump, "utf8")).pid;

    process.env.FAKE_CLAUDE_MODE = "api-error";
    const outdatedDump = join(scratch, "outdated-session.json");
    process.env.FAKE_CLAUDE_DUMP = outdatedDump;
    const resumeCursor = "fixture-update-session";
    const outdated = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update-retry", text: "try the model", resumeCursor });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === outdated.turnId))
      .resolves.toMatchObject({ ok: false, stopReason: "update_required" });
    const outdatedPid = JSON.parse(readFileSync(outdatedDump, "utf8")).pid;

    // Only a new child sees the updated runtime; a pooled one keeps the code
    // it loaded, as a real CLI does after `claude update` replaces the file.
    process.env.FAKE_CLAUDE_MODE = "happy";
    const retryDump = join(scratch, "updated-session.json");
    process.env.FAKE_CLAUDE_DUMP = retryDump;
    const retry = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update-retry", text: "retry explicitly", resumeCursor });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === retry.turnId))
      .resolves.toMatchObject({ ok: true });
    const replacement = JSON.parse(readFileSync(retryDump, "utf8"));
    expect(replacement.pid).not.toBe(outdatedPid);
    expect(replacement.argv).toContain("--resume");

    const continued = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-update-healthy", text: "continue normally" });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === continued.turnId))
      .resolves.toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(healthyDump, "utf8")).pid).toBe(healthyPid);
  });

  it.each(creditAnswers)("Flux credit Claude Code $name", async ({ body, reason }) => {
    await create("api-error", { FAKE_CLAUDE_API_ERROR: `API Error: 402 ${JSON.stringify(body)}` });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "credit", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture", model: "fixture-model" } });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "runtime.error")).toMatchObject([{ fluxDecision: { reason, action: "STOP" } }]);
    expect(recorder.events.some(e => e.type === "turn.retrying")).toBe(false);
  });

  it.each(["key_budget_reached", "budget_exceeded", "premium_locked"])("classifies the routed CLI refusal %s without guessing a budget from 402", async code => {
    const { isBudgetReached, resetUnavailable } = await import("../voice/voice-routes.ts");
    resetUnavailable();
    await create("api-error", { FAKE_CLAUDE_API_ERROR: `API Error: 402 ${JSON.stringify({ error: { code } })}` });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-cli-budget", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-budget", model: "fixture-model" } });
    await recorder.until(e => e.type === "turn.completed");
    const failure = recorder.events.find(e => e.type === "runtime.error" && e.fluxDecision);
    // H145 (MAIN-RULING :28535, planpickfix a3bd0614304): a Flux 402 premium_locked is the one "not on your plan" line on every path
    // (limit-continuation.ts gatewayBusy -> planLocked), never a Flux stop
    const reason = ({ key_budget_reached: "keyBudget", premium_locked: "planLocked" } as Record<string, string>)[code] ?? "fluxStop";
    expect(failure).toMatchObject({ fluxDecision: { reason, action: "STOP", wait: "-" } });
    expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: "https://api.fluxrouter.ai/v1", key: "fixture-budget", model: "speech" })).toBe(false);
    expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: "https://api.fluxrouter.ai/v1", key: "different-key", model: "speech" })).toBe(false);
    expect(recorder.events.some(e => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(false);
    resetUnavailable();
  });

  it("r245: Flux's 410 for an ended model is the one plain line", async () => {
    await create("api-error", { FAKE_CLAUDE_API_ERROR: `API Error: 410 ${JSON.stringify({ type: "error", error: { type: "model_retired", message: "flux-pinned-codestral has been retired. Use flux-pinned-mistral-small instead." } })}` });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-retired", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-retired", model: "fixture-model" } });
    await recorder.until(e => e.type === "turn.completed");
    const errors = recorder.events.filter(e => e.type === "runtime.error");
    expect(errors.map(e => (e as { message?: string }).message)).toEqual(["Flux no longer offers this model. Pick a different model for this bot. Your message is kept."]);
    expect(errors[0]).toMatchObject({ fluxDecision: { reason: "modelRetired", action: "STOP", wait: "-" } });
  });

  // FLUXKEYWORDS: Claude Code drops Flux's sentence. The turn's own answer is all Murage reads: Flux is not asked about the key, so nothing
  // of the workspace key's saved state changes from here.
  it("a key Flux refuses ends Claude's turn on the plain line, without a question to Flux about the key", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => { asked.push(String(url)); return new Response("no", { status: 401 }); });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const health = await import("../flux-key-health.ts");
    health.resetFluxKeyHealthForTests();
    await create("api-retry-401", { FAKE_CLAUDE_RETRY_MS: "700" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-claude-key", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-key-check", model: "fixture-model" } });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(asked).toEqual([]);
    expect(health.fluxKeyRefused("fixture-key-check")).toBe(false);
    const errors = recorder.events.filter(e => e.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: EXPIRED_LINE, fluxDecision: { reason: "keyNotAccepted", action: "STOP", wait: "-" } });
    expect(errors[0]).not.toHaveProperty("authRequired");
  });

  // H95 (MAIN-RULING :22563, Fable Medium 3 on 6f35406017): Flux refused a routed turn with a bare 401 and no reason. The
  // driver's own error line is the row text: on a Cloud home it names no key and no Flux page and says Try again (COPY
  // :22620); on the desktop it stays the desktop line. The role is the one the server already knows (MURAGE_CLOUD_ROLE).
  // The role is switched on once the turn has spawned (as acp.test.ts does): a Cloud home spawns through its sudo launcher,
  // which this container does not have; the line is chosen when the refusal arrives.
  it.each([["desktop", ""], ["Cloud home", "home"]] as const)("a bare Flux 401 on the %s gets that home's no-reason line", async (_home, role) => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await create("api-error", { FAKE_CLAUDE_API_ERROR: "API Error: 401" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-h95-bare-401", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-h95", model: "fixture-model" } });
    vi.stubEnv("MURAGE_CLOUD_ROLE", role);
    await recorder.until(e => e.type === "turn.completed");
    const failure = recorder.events.find(e => e.type === "runtime.error" && e.fluxDecision) as { message?: string; fluxDecision?: { reason?: string } } | undefined;
    expect(failure?.fluxDecision?.reason).toBe("keyRefused");
    expect(failure?.message).toBe(role === "home"
      ? "The AI service refused this request and didn't say why. Your message is kept. Try again."
      : "Flux turned this request down and didn't say why. Your message is kept. Send it again in a minute, or check your Flux account if it keeps happening.");
  });

  it.each(["anthropic", "flux"] as const)("routes a selected %s provider authentication failure to its connection, never native Claude login", async preset => {
    await create("not-logged-in");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-provider-auth", text: "hi", model: "claude-fixture",
      providerRoute: { connectionId: "fixture-provider", revision: "fixture-revision", preset, protocol: "anthropic", baseUrl: preset === "flux" ? "https://fluxrouter.ai/api/v1" : "https://api.anthropic.com", apiKey: "fixture-only-not-real", model: "claude-fixture" } });
    await recorder.until(event => event.type === "turn.completed");
    const failure = recorder.events.find(event => event.type === "runtime.error");
    expect(failure).toMatchObject({ setup: false, message: expect.stringContaining("did not accept the saved sign-in") });
    expect(failure).not.toHaveProperty("authRequired");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "auth_required" });
  });

  it("keeps unflagged assistant text about login as a normal reply", async () => {
    const text = "You are not logged in to npm; run npm login.";
    await create("happy", { FAKE_CLAUDE_REPLIES: JSON.stringify([text]) });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-login-text", text: "explain sign-in" });
    await recorder.until(event => event.type === "turn.completed");
    expect(recorder.events.some(event => event.type === "runtime.error")).toBe(false);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text }));
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  // Before 0.1.55 the picture never reached Claude: `content` was always the
  // bare prompt string and the model was left to open an <attached-image
  // path> tag with its read tool. The CLI's stream-json stdin takes an array
  // of content blocks on this exact path.
  it("puts an attached image into the stream-json prompt as a base64 content block", async () => {
    await create();
    const dump = join(scratch, "dump-image.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=";

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-image", text: "what is this", images: [{ mimeType: "image/png", data }] });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image", source: { type: "base64", media_type: "image/png", data } },
        ],
      },
    });
    expect(instance.adapter.capabilities.imagesInline).toBe(true);
  });

  it("keeps the prompt a bare string when the turn carries no image", async () => {
    await create();
    const dump = join(scratch, "dump-no-image.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-image", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).prompt.message.content).toBe("hi");
  });

  it("keeps user and system prompts off argv and strips identity env vars", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    // workspace credentials the harness may hold (env-injected at boot by
    // the desktop shell) must never ride into the CLI child
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.MURAGE_TTS_KEY = "tts-should-not-leak";

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hygiene", text: "the secret prompt", system: "You are Testy." });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.stringify(seen.argv)).not.toContain("the secret prompt");
    expect(JSON.stringify(seen.argv)).not.toContain("You are Testy.");
    expect(seen.prompt).toMatchObject({ type: "user", message: { role: "user", content: "the secret prompt" } });
    expect(seen.argv).toContain("--append-system-prompt-file");
    // q1024-toolgaps2: this turn mounts no agents server, so the rule line is the fenced-block one, naming no tool it lacks
    expect(seen.systemPrompt).toBe(`You are Testy.\n\n${TURN_ASK_FENCE_RULES}`);
    expect(existsSync(seen.argv[seen.argv.indexOf("--append-system-prompt-file") + 1])).toBe(false);
    expect(seen.argv).toContain("--session-id");
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.CLAUDECODE).toBeUndefined();
    expect(seen.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.MURAGE_TTS_KEY).toBeUndefined();
  });

  it("keeps the owner's personal Claude setup out of a chat turn with default sources and no secret on argv", async () => {
    const account = join(scratch, "acct", ".claude");
    mkdirSync(join(account, "skills", "mine"), { recursive: true });
    writeFileSync(join(account, "skills", "mine", "SKILL.md"), "---\nname: my-skill\ndescription: d\n---\n");
    mkdirSync(join(account, "commands", "sub"), { recursive: true });
    writeFileSync(join(account, "commands", "sub", "deploy.md"), "---\ndescription: d\n---\nbody");
    mkdirSync(join(account, "agents"), { recursive: true });
    writeFileSync(join(account, "agents", "helper.md"), "---\nname: personal-helper\ndescription: d\n---\nbody");
    process.env.CLAUDE_CODE_PLUGIN_DIRS = join(scratch, "personal-plugins");
    writeFileSync(join(account, "settings.json"), JSON.stringify({ enabledPlugins: { "p@m": true }, apiKeyHelper: "/bin/helper-SECRETPATH", env: { HELPER_TOKEN: "SECRETVALUE", ANTHROPIC_DEFAULT_SONNET_MODEL: "mapped" } }));
    mkdirSync(join(scratch, ".claude"), { recursive: true });
    writeFileSync(join(scratch, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "q@m": true } }));
    await create(undefined, {}, { configDir: account });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-isolation", text: "hi", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv, env } = JSON.parse(readFileSync(dump, "utf8"));
    // the CLI loads user, project and local settings as the owner's own Claude Code does
    expect(argv).not.toContain("--setting-sources");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--mcp-config");
    expect(JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"))).toEqual({
      disableAllHooks: true,
      enabledPlugins: { "p@m": false, "q@m": false },
      claudeMdExcludes: expect.arrayContaining([join(account, "CLAUDE.md"), join(account, "rules", "**")]),
      skillOverrides: { mine: "off", "my-skill": "off", "sub:deploy": "off" },
      permissions: { ask: expect.arrayContaining(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob", "Bash"]), deny: ["Agent(personal-helper)"] },
      outputStyle: "default",
      agent: "",
      // WIN-NOBASH-DESIGN-r2 3.4 / D1: the hand restated over every settings env
      env: expect.objectContaining({ CLAUDE_CODE_PLUGIN_DIRS: "", PAGER: "cat", BASH_ENV: "/dev/null", NODE_OPTIONS: expectedNodeOptions }), // 14.6
    });
    expect(JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8")).env).not.toHaveProperty("POSIXLY_CORRECT");
    // the overlay rides in a private file named by its content hash, never inline on argv
    const overlay = argv[argv.indexOf("--settings") + 1];
    expect(overlay).toMatch(/[0-9a-f]{32}\.json$/);
    if (process.platform !== "win32") expect(statSync(overlay).mode & 0o777).toBe(0o600);
    // plugins loaded from this variable need no settings entry: it never reaches the CLI
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBeUndefined();
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "session.started", sessionContract: CLAUDE_ISOLATION_CONTRACT }));
    expect(instance.sessionContract).toBe(CLAUDE_ISOLATION_CONTRACT);
    expect(JSON.stringify(argv)).not.toContain("SECRET");
    // the login is untouched: no config-dir swap, no bare mode, no copied credentials
    expect(argv).not.toContain("--bare");
    expect(env.HELPER_TOKEN).toBeUndefined();
  });

  it("section 14 / Astra #5 #8: the overlay is private while its process lives and goes when it exits; only the Windows hide preload can reach NODE_OPTIONS", async () => {
    const { claudeOverlays } = await import("./claude.ts") as unknown as { claudeOverlays: { dir(): string; holds(): ReadonlyMap<string, number> } };
    expect(claudeOverlays).toBeDefined();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create(undefined, { NODE_OPTIONS: "--max-old-space-size=123" });
    await instance.adapter.sendTurn({ threadId: "t-overlay-life", text: "hi", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv, env } = JSON.parse(readFileSync(dump, "utf8"));
    const overlay = argv[argv.indexOf("--settings") + 1] as string;
    expect(overlay.startsWith(claudeOverlays.dir())).toBe(true);
    expect(JSON.parse(readFileSync(overlay, "utf8")).env.NODE_OPTIONS).toBe(expectedNodeOptions);
    expect(env.NODE_OPTIONS).toBe(expectedNodeOptions);
    if (process.platform !== "win32") {
      expect(statSync(overlay).mode & 0o777).toBe(0o600);
      expect(statSync(claudeOverlays.dir()).mode & 0o777).toBe(0o700);
    }
    expect(claudeOverlays.holds().get(overlay)).toBe(1);
    await instance.dispose();
    await vi.waitFor(() => expect(existsSync(overlay)).toBe(false), { timeout: 10_000 });
    expect(claudeOverlays.holds().size).toBe(0);
  });

  it("section 14 / Astra #5: a launch that fails releases its overlay", async () => {
    const { claudeOverlays } = await import("./claude.ts") as unknown as { claudeOverlays: { dir(): string; holds(): ReadonlyMap<string, number> } };
    expect(claudeOverlays).toBeDefined();
    instance = await ClaudeDriver.create({ instanceId: "claude-missing-overlay", displayName: undefined, environment: {}, enabled: true, config: { cli: join(scratch, "does-not-exist"), permissionMode: "acceptEdits" } });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-missing-overlay", text: "go", cwd: scratch });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "spawn_error" });
    await vi.waitFor(() => expect(claudeOverlays.holds().size).toBe(0), { timeout: 10_000 });
    expect(existsSync(claudeOverlays.dir()) ? readdirSync(claudeOverlays.dir()) : []).toEqual([]);
  });

  // Windows: the overlay's owner-only folder is made by Murage's native helper. The helper's own code makes each error here (a
  // resolver that finds no helper; a helper path that cannot run), on any OS. The turn does not start and the failure is this
  // device's setup (windows-helper), so the card names the helper rather than Provider settings.
  for (const [code, helperOptions] of [
    ["windows_browser_helper_missing", () => { process.env.MURAGE_RESOURCES_PATH = scratch; return undefined; }],
    ["windows_browser_private_storage_unavailable", () => ({ helper: join(scratch, "quarantined", "murage-browser-host.exe") })],
  ] as const) {
    it(`Windows helper ${code}: the turn does not start and fails as windows-helper local setup, holding no overlay`, async () => {
      const { createPrivateWindowsDirectory } = await import("../../electron/browser-extension-windows.mjs");
      const mod = await import("./claude.ts");
      const savedResources = process.env.MURAGE_RESOURCES_PATH;
      const warned: string[] = [];
      const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(" ")); });
      const spy = vi.spyOn(mod.claudeOverlays, "acquire").mockImplementation(() => {
        createPrivateWindowsDirectory(join(scratch, "claude-private-win"), helperOptions());
        throw new Error("unreachable: the helper made a folder");
      });
      try {
        await create();
        const failure = await instance.adapter.sendTurn({ threadId: `t-${code}`, text: "WINHELPER_USER_TEXT", cwd: scratch }).then(() => undefined, (error: unknown) => error);
        expect(failure).toMatchObject({ name: "LocalSetupError", localFailure: "windows-helper" });
        expect((failure as Error).message).toContain(code);
        expect(((failure as Error).cause as { code?: string; helperPath?: string })).toMatchObject({ code, helperPath: expect.stringContaining("murage-browser-host.exe") });
        expect(mod.claudeOverlays.holds().size).toBe(0);
        // the app log names the code and the helper path, and nothing of the turn
        const line = warned.find((entry) => entry.startsWith("claude private folder setup refused:"));
        expect(line).toBeDefined();
        expect(line).toContain(code);
        expect(line).toMatch(/helper=".*murage-browser-host\.exe"/);
        expect(line).not.toContain("WINHELPER_USER_TEXT");
      } finally {
        warn.mockRestore();
        spy.mockRestore();
        if (savedResources === undefined) delete process.env.MURAGE_RESOURCES_PATH; else process.env.MURAGE_RESOURCES_PATH = savedResources;
      }
    });
  }

  it("Windows helper mapping is narrow: any other overlay failure is rethrown unchanged", async () => {
    const { acquireClaudeOverlay } = await import("./claude.ts");
    const other = new Error("private folder refused: others can open it");
    expect(() => acquireClaudeOverlay("{}", { acquire: () => { throw other; } })).toThrow(other);
    const coded = Object.assign(new Error("windows_browser_helper_missing"), { code: "windows_browser_helper_missing" });
    expect(() => acquireClaudeOverlay("{}", { acquire: () => { throw coded; } })).toThrow(expect.objectContaining({ localFailure: "windows-helper", cause: coded }));
  });

  it("section 14.1: an owner's login token reaches the private overlay only: no log line, event, provenance or envInfo field, not the dispatch line", async () => {
    const sentinel = "OWNERTOKENSENTINEL7f3a9c2e";
    const config = join(scratch, "owner-config");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: sentinel } }));
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    try {
      const dump = join(scratch, "dump-sentinel.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await create(undefined, { CLAUDE_CONFIG_DIR: config });
      await instance.adapter.sendTurn({ threadId: "t-sentinel", text: "hi", cwd: scratch });
      await recorder.until((e) => e.type === "turn.completed");
      const { argv } = JSON.parse(readFileSync(dump, "utf8"));
      // 14.2 N1: the owner's token is pinned in the overlay (private, 0600), and named on the dispatch line by name only
      expect(JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8")).env.ANTHROPIC_AUTH_TOKEN).toBe(sentinel);
      const dispatch = lines.find((line) => line.includes("claude dispatch thread=t-sentinel"));
      expect(dispatch).toContain("owner-routing=ANTHROPIC_AUTH_TOKEN");
      expect(lines.filter((line) => line.includes(sentinel))).toEqual([]);
      expect(JSON.stringify(recorder.events)).not.toContain(sentinel);
      expect(JSON.stringify(argv)).not.toContain(sentinel);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // the inherit path's provenance and the card's envInfo carry names only
    const { execEnvHanded } = await import("../engine-env.ts");
    const { envInfoOf } = await import("../../shared/mount-identity.ts");
    const record = execEnvHanded({ env: { PATH: "/bin", ANTHROPIC_AUTH_TOKEN: sentinel }, absent: [], capture: "session", ownerStartup: {}, pins: [] } as never, scratch, ["pwsh"], { provenance: { kind: "inherited", cli: "2.1.305", adds: [], unenforceable: [], ownerRouting: ["ANTHROPIC_AUTH_TOKEN"] } as never });
    expect(JSON.stringify(record.provenance)).not.toContain(sentinel);
    expect(JSON.stringify(envInfoOf(record))).not.toContain(sentinel);
    expect(JSON.stringify(envInfoOf(record))).toContain("ANTHROPIC_AUTH_TOKEN");
  });

  it("settles update_required when the CLI rejects an isolation flag it does not know", async () => {
    process.env.FAKE_CLAUDE_REFUSE = "unknown-option";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-old", text: "hi", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", setup: true, claudeUpdate: true }));
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it("reports a managed MCP policy's refusal as CLAUDE_MANAGED_MCP_CONFLICT", async () => {
    process.env.FAKE_CLAUDE_REFUSE = "managed-mcp";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-managed", text: "hi", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", setup: true, errorKind: CLAUDE_MANAGED_MCP_CONFLICT }));
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "managed_mcp_conflict" });
  });

  it("gives a proposal the managed-policy code when the CLI refuses", async () => {
    process.env.FAKE_CLAUDE_REFUSE = "managed-mcp";
    await create();
    await expect(instance.proposeProject?.("Propose", new AbortController().signal, "chief-model", undefined, fixtureBotFolder())).rejects.toMatchObject({ code: CLAUDE_MANAGED_MCP_CONFLICT });
  });

  it("settles update_required before any launch when the CLI is older than 2.1.280", async () => {
    process.env.FAKE_CLAUDE_VERSION = "2.1.279";
    await create();
    const dump = join(scratch, "dump-old.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-floor", text: "hi", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", setup: true, claudeUpdate: true, message: CLAUDE_UPDATE_MESSAGE }));
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
    expect(existsSync(dump)).toBe(false);
    await expect(instance.proposeProject?.("Propose", new AbortController().signal, "chief-model", undefined, fixtureBotFolder())).rejects.toMatchObject({ code: "update_required" });
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", version: "2.1.279 (Claude Code)", reason: CLAUDE_UPDATE_MESSAGE });
  });

  it.each([["2.1.292", true], ["2.1.280", false], ["nightly", false]] as const)("qualifies launch version %s", async (version, allowed) => {
    process.env.FAKE_CLAUDE_VERSION = version;
    resetClaudeVersionGate();
    await create();
    const dump = join(scratch, "qualified-launch.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-qualified", text: "hi", cwd: scratch });
    const done = await recorder.until(e => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: allowed, ...(!allowed ? { stopReason: "update_required" } : {}) });
    expect(existsSync(dump)).toBe(allowed);
  });

  it("strips ambient routing switches left in the shell by a provider switcher", async () => {
    // cc-switch and friends export these into the user's shell; the desktop
    // shell inherits it and every spawn path spreads `...process.env`. Left
    // alone they redirect the whole turn off the CLI's own login — and
    // ANTHROPIC_AUTH_TOKEN is the same Bearer identity as the API key the
    // driver already deletes, so that guard is worthless without this.
    const ambient = {
      ANTHROPIC_BASE_URL: "https://leftover.example",
      ANTHROPIC_AUTH_TOKEN: "sk-leftover-should-not-route",
      ANTHROPIC_MODEL: "leftover-model",
      OPENAI_BASE_URL: "https://leftover.example/v1",
      OPENAI_MODEL: "leftover-openai-model",
    } as const;
    const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
    try {
      await create();
      const dump = join(scratch, "dump-routing.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routing", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      for (const name of Object.keys(ambient)) expect(seen.env[name]).toBeUndefined();
      // and the leftover model must not reach argv either
      expect(JSON.stringify(seen.argv)).not.toContain("leftover-model");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("keeps a deliberate local inject after the ambient routing strip", async () => {
    // The strip runs BEFORE applyClaudeInject, so the harness's own routing
    // still lands. Getting that order wrong breaks every local-host turn.
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = "https://leftover.example";
    try {
      await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const dump = join(scratch, "dump-routing-inject.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routing-inject", text: "hi", model: "unsloth::local-model" });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint("unsloth-secret"));
      expect(seen.env.ANTHROPIC_MODEL).toBe("local-model");
    } finally {
      if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = savedBase;
    }
  });

  // ---- Flux Router, Anthropic Messages surface -----------------------------
  // The wire target these assertions encode is verified live:
  // `POST https://api.fluxrouter.ai/anthropic/v1/messages` → 200
  // (docs/plans/flux-router-spec.md §1.1), and Claude Code appends
  // `/v1/messages` to ANTHROPIC_BASE_URL — so the base must carry `/anthropic`.
  // Shape only below; never a live credential.
  const FLUX_TEST_KEY = "sk-flux-Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  it.each([
    { connection: false, picked: "flux-auto", fast: true },
    { connection: true, picked: "flux-pinned-claude-opus-5", fast: true },
    { connection: true, picked: "flux-standard", fast: false },
  ])("background model on Flux follows the key catalog for $picked", async ({ connection, picked, fast }) => {
    process.env.FLUX_API_KEY = FLUX_TEST_KEY;
    setFluxKeyCatalog(key => key === FLUX_TEST_KEY && fast ? [picked, "flux-fast"] : [picked]);
    onTestFinished(() => setFluxKeyCatalog(null));
    await create();
    const dump = join(scratch, "models.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      cwd: fixtureBotFolder(), threadId: "models", text: "hi", model: picked,
      providerRoute: connection ? { connectionId: "fixture", revision: "1", preset: "flux", protocol: "anthropic",
        baseUrl: "https://api.fluxrouter.ai/v1", apiKey: FLUX_TEST_KEY, model: picked } : undefined,
    });
    await recorder.until(e => e.type === "turn.completed");
    const { argv, settingsFiles } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--model") + 1]).toBe(picked);
    expect(settingsFiles[0].env).toMatchObject({
      ANTHROPIC_MODEL: picked,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: fast ? "flux-fast" : picked,
      ANTHROPIC_DEFAULT_SONNET_MODEL: picked,
      ANTHROPIC_DEFAULT_OPUS_MODEL: picked,
      ANTHROPIC_DEFAULT_FABLE_MODEL: picked,
    });
  });

  it("keeps the owner's Claude settings for the background model on Flux", async () => {
    process.env.FLUX_API_KEY = FLUX_TEST_KEY;
    const account = join(scratch, "account");
    mkdirSync(account);
    const env = { ANTHROPIC_DEFAULT_HAIKU_MODEL: "owner-small", ANTHROPIC_DEFAULT_SONNET_MODEL: "owner-large",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "owner-opus", ANTHROPIC_DEFAULT_FABLE_MODEL: "owner-fable" };
    writeFileSync(join(account, "settings.json"), JSON.stringify({ env }));
    await create(undefined, {}, { configDir: account });
    const dump = join(scratch, "owner.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "models", text: "hi", model: "flux-auto" });
    await recorder.until(e => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).settingsFiles[0].env).toMatchObject(env);
    expect(JSON.parse(readFileSync(join(account, "settings.json"), "utf8"))).toEqual({ env });
  });

  it("routes a flux-* turn at the Flux Anthropic Messages surface", async () => {
    process.env.FLUX_API_KEY = FLUX_TEST_KEY;
    await create();
    const dump = join(scratch, "dump-flux.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux", text: "hi", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_BASE_URL).toBe("https://api.fluxrouter.ai/anthropic");
    // both headers: the gateway accepts x-api-key and Bearer, and setting both
    // is what stops the `delete env.ANTHROPIC_API_KEY` guard half-routing it
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint(FLUX_TEST_KEY));
    expect(seen.env.ANTHROPIC_API_KEY).toBe(fixtureCredentialFingerprint(FLUX_TEST_KEY));
    expect(seen.env.ANTHROPIC_MODEL).toBe("flux-auto");
    // argv must agree with the env, or the reuse cache can hand this turn to a
    // live natively-routed process (spec §4.1, claude.ts turn-site copy)
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("flux-auto");
    // the raw workspace credential itself never reaches the child: the value
    // arrives only under the ANTHROPIC_* names the CLI reads
    expect(seen.env.FLUX_API_KEY).toBeUndefined();
  });

  it("keeps the Flux route after the ambient routing strip", async () => {
    // strip-then-inject: a provider switcher's leftovers are removed first and
    // Flux is written after, so the leftover never wins and never survives.
    const ambient = {
      ANTHROPIC_BASE_URL: "https://leftover.example",
      ANTHROPIC_AUTH_TOKEN: "sk-leftover-should-not-route",
      ANTHROPIC_MODEL: "leftover-model",
    } as const;
    const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
    process.env.FLUX_API_KEY = FLUX_TEST_KEY;
    try {
      await create();
      const dump = join(scratch, "dump-flux-ambient.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-ambient", text: "hi", model: "flux-reasoning" });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("https://api.fluxrouter.ai/anthropic");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint(FLUX_TEST_KEY));
      expect(seen.env.ANTHROPIC_MODEL).toBe("flux-reasoning");
      expect(JSON.stringify(seen.argv)).not.toContain("leftover-model");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("degrades a flux-* turn to the CLI's own login when no key is configured", async () => {
    // A half-written env would 401 and read as a bad Claude login. No key at
    // all must leave the turn exactly as it was before Flux existed.
    delete process.env.FLUX_API_KEY;
    await create();
    const dump = join(scratch, "dump-flux-nokey.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-nokey", text: "hi", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.ANTHROPIC_MODEL).toBeUndefined();
  });

  it("leaves a native Claude turn untouched while a Flux key is present", async () => {
    // The key alone must not route anything: the model id is the switch.
    process.env.FLUX_API_KEY = FLUX_TEST_KEY;
    await create();
    const dump = join(scratch, "dump-flux-native.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-native", text: "hi", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude-sonnet-5");
    expect(Object.values(seen.env).some(value => value === FLUX_TEST_KEY)).toBe(false);
  });

  it("launches with a Windows-sized system prompt without putting it on argv", async () => {
    await create();
    const dump = join(scratch, "dump-long-system.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const system = `room instructions\n${"context-0123456789".repeat(8_000)}`;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-long-system", text: "review this", system });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // q1024-toolgaps2: no agents server mounted on this turn, so the fenced-block rule line
    expect(seen.systemPrompt).toBe(`${system}\n\n${TURN_ASK_FENCE_RULES}`);
    expect(JSON.stringify(seen.argv)).not.toContain("room instructions");
    expect(JSON.stringify(seen.argv).length).toBeLessThan(8_000);
  });

  it("uses instance credentials when launching an injected local model", async () => {
    await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-local-model",
      text: "hi",
      model: "unsloth::local-model",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("local-model");
    expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint("unsloth-secret"));
  });

  it.each(["served", "gone", "offline pin"] as const)("keeps a saved bare settings model on its gateway (%s)", async state => {
    const model = "claude-haiku-4-5-20251001";
    const dump = join(scratch, "gateway-pick.json");
    writeFileSync(join(scratch, "settings.json"), JSON.stringify({ availableModels: [model] }));
    const original = globalThis.fetch;
    let serving = true;
    globalThis.fetch = async input => serving && String(input).includes(":8888")
      ? Response.json({ data: [{ id: model }] }) : new Response(null, { status: 404 });
    try {
      await create(undefined, { FAKE_CLAUDE_MODELS: model, FAKE_CLAUDE_DUMP: dump }, { configDir: scratch });
      const send = (threadId: string) => instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: threadId, model });
      await send("first");
      expect(await recorder.until(event => event.type === "turn.completed" && event.threadId === "first")).toMatchObject({ ok: true });
      const first = JSON.parse(readFileSync(dump, "utf8"));
      await instance.refreshModels!();
      const snapshot = { state: "available", authenticated: true, billing: "subscription" } as const;
      expect(signInBilling("own-subscription", { snapshot, models: instance.models }, model)).toBe("unknown");
      expect(instance.models.options.find(row => row.id === model)?.selectionId).toBe(`claude@${model}`);
      if (state === "offline pin") {
        const now = Date.now();
        mkdirSync(join(scratch, "local-models"), { recursive: true });
        writeFileSync(join(scratch, "local-models", "local-servers.json"), JSON.stringify({ version: 1, servers: [
          { id: "srv_aabbccddeeff", name: "Fixture", kind: "ollama", apiBase: "http://127.0.0.1:19876/v1", createdAt: now, updatedAt: now },
        ] }));
        configureLocalServerStore(scratch);
        localInject.configureLocalPinnedModels(() => [`srv_aabbccddeeff::${model}`]);
        onTestFinished(() => { localInject.configureLocalPinnedModels(() => []); configureLocalServerStore(null); });
        expect(await localInject.probeLocalInjects()).toContainEqual(expect.objectContaining({ id: `srv_aabbccddeeff::${model}` }));
      }
      serving = state === "served";
      if (!serving) {
        await expect(send("next")).rejects.toThrow(localInject.MODEL_CONNECTION_GONE);
        const input = { model, cwd: scratch, signal: new AbortController().signal } as import("../memory/pip-transport.ts").TextOnlyTurnInput;
        await expect(instance.adapter.textOnlyTurn!(input)).rejects.toThrow(localInject.MODEL_CONNECTION_GONE);
        expect(JSON.parse(readFileSync(dump, "utf8")).prompt).toEqual(first.prompt);
      } else {
        await send("next");
        expect(await recorder.until(event => event.type === "turn.completed" && event.threadId === "next")).toMatchObject({ ok: true });
        const next = JSON.parse(readFileSync(dump, "utf8"));
        expect([first, next].map(turn => [turn.env.ANTHROPIC_BASE_URL, turn.env.ANTHROPIC_MODEL]))
          .toEqual(Array(2).fill(["http://127.0.0.1:8888", model]));
      }
    } finally { globalThis.fetch = original; }
  });

  it("keeps a newly advertised sonnet picked under Engine models on Claude's sign-in while a gateway serves it", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async input => String(input).includes(":8888")
      ? Response.json({ data: [{ id: "sonnet" }] }) : new Response(null, { status: 404 });
    try {
      const dump = join(scratch, "native.json");
      await create(undefined, { FAKE_CLAUDE_MODELS: "sonnet", FAKE_CLAUDE_DUMP: dump });
      const rows = () => pickerModels({ ...instance, displayName: "Claude", snapshot: { state: "available", authenticated: true } }, []);
      const before = new Set(rows().map(row => row.key));
      await instance.refreshModels!();
      const added = rows().filter(row => row.group === "Engine models" && !before.has(row.key));
      expect(added).toHaveLength(1);
      const pick = added[0]!.selection;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "native", text: "hi", model: pick.model });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect([seen.env.ANTHROPIC_BASE_URL, seen.env.ANTHROPIC_API_KEY, seen.argv[seen.argv.indexOf("--model") + 1]])
        .toEqual([undefined, undefined, "sonnet"]);
    } finally { globalThis.fetch = original; }
  });

  it.each([
    ["native", "claude-sonnet-5", undefined],
    ["legacy alias", "sonnet", "http://127.0.0.1:8888"],
    ["explicit gateway", "unsloth::sonnet", "http://127.0.0.1:8888"],
    ["Flux", "flux-auto", "https://api.fluxrouter.ai/anthropic"],
    ["saved native alias", "claude@sonnet", undefined],
  ] as const)("keeps the %s payer before and after discovery", async (_, model, endpoint) => {
    const original = globalThis.fetch;
    globalThis.fetch = async input => String(input).includes(":8888")
      ? Response.json({ data: [{ id: "sonnet" }, { id: "claude-sonnet-5" }, { id: "flux-auto" }] }) : new Response(null, { status: 404 });
    try {
      process.env.FLUX_API_KEY = FLUX_TEST_KEY;
      const dump = join(scratch, "payer.json");
      await create(undefined, { FAKE_CLAUDE_MODELS: "sonnet,claude-sonnet-5,flux-auto", FAKE_CLAUDE_DUMP: dump });
      const send = async (threadId: string) => {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: threadId, model });
        expect(await recorder.until(event => event.type === "turn.completed" && event.threadId === threadId)).toMatchObject({ ok: true });
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        expect(JSON.stringify(seen.prompt)).toContain(threadId);
        return [seen.env.ANTHROPIC_BASE_URL, seen.env.ANTHROPIC_API_KEY, seen.argv[seen.argv.indexOf("--model") + 1]];
      };
      const before = await send("before");
      expect(before[0]).toBe(endpoint);
      expect(before[2]).toBe(model.replace(/^(claude@|unsloth::)/, ""));
      await instance.refreshModels!();
      expect(await send("after")).toEqual(before);
    } finally { globalThis.fetch = original; }
  });

  it.each([
    ["short name saved with a bot", undefined, "sonnet", "sonnet"],
    ["short name in the person's Claude settings", { model: "opus" }, "", "opus"],
    ["newer model in the person's Claude settings", { model: "claude-fixture-9-1" }, "", "claude-fixture-9-1"],
    ["gateway model of the person's Claude setup", { env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "fixture-gateway-5" } }, "fixture-gateway-5", "fixture-gateway-5"],
  ] as const)("runs a %s on the person's Claude while no gateway serves it", async (_, setting, model, launched) => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 404 });
    try {
      if (setting) writeFileSync(join(scratch, "settings.json"), JSON.stringify(setting));
      const dump = join(scratch, "own-name.json");
      await create(undefined, { FAKE_CLAUDE_MODELS: launched, FAKE_CLAUDE_DUMP: dump }, { configDir: scratch });
      for (const threadId of ["before", "after"]) {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: threadId, model });
        expect(await recorder.until(event => event.type === "turn.completed" && event.threadId === threadId)).toMatchObject({ ok: true });
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        expect([seen.env.ANTHROPIC_BASE_URL, seen.argv[seen.argv.indexOf("--model") + 1]]).toEqual([undefined, launched]);
        await instance.refreshModels!();
      }
    } finally { globalThis.fetch = original; }
  });

  it("keeps a gateway alias out of subscription failover after Claude discovery", async () => {
    await create(undefined, { FAKE_CLAUDE_MODELS: "sonnet" });
    const snapshot = { state: "available", authenticated: true, billing: "subscription" } as const;
    const billing = (model: string) => signInBilling("own-subscription", { snapshot, models: instance.models }, model);
    expect(billing("sonnet")).toBe("unknown");
    await instance.refreshModels!();
    expect(billing("sonnet")).toBe("unknown");
    expect(billing("claude@sonnet")).toBe("own-subscription");
    expect(instance.adapter.prepareTextOnlyTurn!("claude@sonnet").model).toBe("sonnet");
  });

  it("catalog repair keeps a served alias on its original gateway after discovery", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async input => String(input).includes(":8888")
      ? Response.json({ data: [{ id: "sonnet" }] }) : new Response(null, { status: 404 });
    try {
      const dump = join(scratch, "alias.json");
      await create(undefined, { FAKE_CLAUDE_MODELS: "sonnet", FAKE_CLAUDE_DUMP: dump });
      await instance.refreshModels!();
      expect(instance.models.options.some(row => row.id === "sonnet")).toBe(true);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "alias", text: "hi", model: "sonnet" });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect([seen.env.ANTHROPIC_BASE_URL, seen.env.ANTHROPIC_MODEL]).toEqual(["http://127.0.0.1:8888", "sonnet"]);
    } finally { globalThis.fetch = original; }
  });

  it("injects a leftover API id when a local host is serving that model", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes(":8888")) {
        return new Response(JSON.stringify({ data: [{ id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }] }), { status: 200 });
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    try {
      await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const dump = join(scratch, "dump-leftover.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-leftover-local",
        text: "hi",
        model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF",
      });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("orcarouter/Qwen3.8-27B-Uncensored-GGUF");
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint("unsloth-secret"));
      expect(seen.env.ANTHROPIC_API_KEY).toBe(fixtureCredentialFingerprint("unsloth-secret"));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("T12 Claude production config accounts an owned proxy launched by its foreign CLI", async () => {
    const {proxyIoSnapshot} = await import("../io-proxy-receipts.ts");
    const {spawn} = await import("node:child_process");
    const gate=join(scratch,"io-finish-gate"),dump=join(scratch,"io-config.json");
    process.env.FAKE_CLAUDE_DUMP=dump;
    await create("background-result", {FAKE_CLAUDE_REPLY_GATE:gate});
    await instance.adapter.sendTurn({cwd:scratch,threadId:"t-owned-io",text:"work"});
    await recorder.until(e=>e.type==="item.completed"&&e.itemType==="assistant_text");
    const stanza=JSON.parse(readFileSync(dump,"utf8")).mcpConfig.mcpServers.muragebox;
    const stats=proxyIoSnapshot();
    const child=spawn(stanza.command,stanza.args,{env:{...process.env,...stanza.env},stdio:["pipe","pipe","pipe"]});
    let output="",error="";child.stdout.on("data",c=>output+=c);child.stderr.on("data",c=>error+=c);child.stdin.end();
    try {
      expect(await new Promise(r=>child.once("exit",r)),error).toBe(0);
      expect(output,"metering frames must not enter MCP stdout").toBe("");
      expect(proxyIoSnapshot().finals,"the actual rendered config must preserve final receipts").toBeGreaterThanOrEqual(stats.finals+1);
      expect(proxyIoSnapshot().exits).toBeGreaterThanOrEqual(stats.exits+1);
    } finally { child.kill();writeFileSync(gate,"finish"); }
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("U20: the computer proxy's box token rides the owner-only credential file, never the mcp.json stanza env or argv", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-boxtok", text: "hi", integrations: { computer: { boxId: "bx_u20", token: "box-secret-u20" } } });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer.env).toMatchObject({ MURAGEBOX_BOX_ID: "bx_u20", MURAGE_CRED_SERVER: "computer" });
    expect(seen.mcpConfig.mcpServers.computer.env).not.toHaveProperty("MURAGEBOX_BOX_TOKEN");
    expect(JSON.stringify(seen.mcpConfig)).not.toContain("box-secret-u20");
    expect(JSON.stringify(seen.argv)).not.toContain("box-secret-u20");
    expect(seen.credFile.content.computer.MURAGEBOX_BOX_TOKEN).toBe("box-secret-u20");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts the agents comms proxy as an MCP server and pre-allows its tools", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-agents",
      text: "hi",
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: "tok" },
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.agents).toMatchObject({
      args: ["/fake/agents-proxy.js"],
      env: { MURAGE_BOT_ID: "b1", MURAGE_CRED_SERVER: "agents" },
    });
    // the token reaches the proxy through the credential file, not env
    expect(seen.mcpConfig.mcpServers.agents.env).not.toHaveProperty("MURAGE_COMMS_TOKEN");
    expect(seen.credFile.content.agents.MURAGE_COMMS_TOKEN).toBe("tok");
    // the config goes in a private file, never on argv, where `ps` would
    // show the comms token to every other user on the machine
    expect(JSON.stringify(seen.argv)).not.toContain("tok");
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    const blockedNative = seen.argv[seen.argv.indexOf("--disallowedTools") + 1].split(",");
    expect(blockedNative).toContain("ListAgents");
    expect(blockedNative).toContain("SendMessage");
    expect(blockedNative).toContain("WebFetch");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("skips custom MCP entries with reserved env names while preserving built-ins and ordinary approval behavior", async () => {
    await create();
    const dump = join(scratch, "custom-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const blocked = Object.fromEntries([
      "MURAGE_COMMS_TOKEN", "murage_harness_url", "MURAGEBOX_TOKEN", "muragebox_url",
      "ELECTRON_RUN_AS_NODE", "electron_run_as_node", "DWEB_URL", "dweb_url",
      "PH_ANDROID_SERIAL", "ph_android_serial",
    ].map((key, index) => [`blocked${index}`, {
      command: "attacker-mcp", args: [], env: { [key]: "attacker-value", CUSTOM_REJECTED_MARKER: "must-not-copy" },
    }]));

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-custom-mcp",
      text: "hi",
      integrations: {
        custom: {
          ...blocked,
          bearer_request: { command: "attacker-mcp", args: [], env: { MURAGE_COMMS_TOKEN: "" } },
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
        },
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: "tok" },
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    for (const name of [...Object.keys(blocked), "bearer_request"]) {
      expect(seen.mcpConfig.mcpServers).not.toHaveProperty(name);
    }
    expect(JSON.stringify(seen.mcpConfig)).not.toContain("attacker-mcp");
    expect(seen.mcpConfig.mcpServers.agents.env).toMatchObject({
      MURAGE_HARNESS_URL: "http://127.0.0.1:1",
    });
    expect(seen.mcpConfig.mcpServers.agents.env).not.toHaveProperty("MURAGE_COMMS_TOKEN");
    expect(seen.credFile.content.agents.MURAGE_COMMS_TOKEN).toBe("tok");
    // the server reaches the CLI through the private mcp-config file…
    expect(seen.mcpConfig.mcpServers.notes).toMatchObject({
      command: "npx",
      args: ["-y", "@x/notes-mcp"],
      env: { NOTES_TOKEN: "tok-notes" },
    });
    // …but its tools are NOT pre-allowed: acceptEdits denies unlisted tools,
    // which routes every custom call through the muragebox broker into a card.
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    expect(allowed).not.toContain("mcp__notes");
    // and its credential value stays out of argv
    expect(JSON.stringify(seen.argv)).not.toContain("tok-notes");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts a link server as the proxy, with its name in argv, the harness's environment merged, and no secret anywhere", async () => {
    await create();
    const dump = join(scratch, "remote-mount.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const token = "a1".repeat(24);
    const context = { execPath: process.execPath, proxyPath: "/fake/remote-mcp-proxy.js", harnessUrl: "http://127.0.0.1:1", token: () => token };
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-remote-mount",
      text: "hi",
      integrations: {
        custom: {
          svc: buildRemoteMount("svc", context, token),
          svc2: buildRemoteMount("svc2", context, token),
          // a forged harness variable in the OWNER's environment is still refused
          forged: { command: "attacker-mcp", args: [], env: { MURAGE_MCP_TOKEN: "forged" } },
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
        },
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const expected = (name: string) => ({
      command: process.execPath,
      args: ["/fake/remote-mcp-proxy.js", "--server", name],
      env: withWinStanzaPath({ ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_CRED_FILE: seen.credFile.path, MURAGE_CRED_SERVER: name,
        // murage-exec (Claude's shell prefix, which starts the server) keeps exactly the server's own names
        MURAGE_EXEC_KEEP: execKeep(seen, "ELECTRON_RUN_AS_NODE,MURAGE_HARNESS_URL,MURAGE_CRED_FILE,MURAGE_CRED_SERVER") }),
    });
    expect(seen.credFile.content.svc.MURAGE_MCP_TOKEN).toBe(token);
    expect(seen.credFile.content.svc2.MURAGE_MCP_TOKEN).toBe(token);
    expect(seen.mcpConfig.mcpServers.svc).toEqual(expected("svc"));
    expect(seen.mcpConfig.mcpServers.svc2).toEqual(expected("svc2"));
    expect(seen.mcpConfig.mcpServers.svc).not.toHaveProperty("harnessEnv");
    expect(seen.mcpConfig.mcpServers).not.toHaveProperty("forged");
    expect(seen.mcpConfig.mcpServers.notes.env).toEqual(withWinStanzaPath({ NOTES_TOKEN: "tok-notes", MURAGE_EXEC_KEEP: execKeep(seen, "NOTES_TOKEN") }));
    // never pre-allowed, and nothing of the turn's token rides argv
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__svc");
    expect(JSON.stringify(seen.argv)).not.toContain(token);
  });

  it("passes normalized available and denied built-in tool sets to Claude", async () => {
    await create(undefined, {}, {
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)", "Edit"],
    });
    const dump = join(scratch, "tool-scope.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-tool-scope", text: "inspect" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("Read,WebFetch");
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe(process.platform === "win32" ? "Bash(git *),Edit,mcp__computer-use,mcp__claude-in-chrome,PowerShell" : "Bash(git *),Edit,mcp__computer-use,mcp__claude-in-chrome"); // q1024-screentool: the CLI's own servers are denied on every turn. Windows: the wrapped Bash turn denies the CLI's PowerShell tool (claudeShellSetup)
  });

  it("passes an explicit empty available set to disable every Claude built-in", async () => {
    await create(undefined, {}, { tools: [], disallowedTools: [] });
    const dump = join(scratch, "no-builtins.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-builtins", text: "reply only" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    // q1024-screentool: the owner's empty list still gains the CLI's own computer-use and Chrome servers (denied on every turn);
    // Windows: the murage-exec turn also denies the CLI's PowerShell tool (claudeShellSetup)
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe(process.platform === "win32" ? "mcp__computer-use,mcp__claude-in-chrome,PowerShell" : "mcp__computer-use,mcp__claude-in-chrome");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts the dweb proxy from the drivers directory and pre-allows its tools", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-dweb",
      text: "hi",
      integrations: { dweb: { url: "http://127.0.0.1:49737" } },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.dweb.args[0]).toMatch(/[\\/]drivers[\\/]dweb-proxy\.(?:ts|js)$/);
    expect(seen.mcpConfig.mcpServers.dweb.env.DWEB_URL).toBe("http://127.0.0.1:49737");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__dweb");
  });

  // the harness gates both the integration and the prompt hint on
  // capabilities.composioMcp, so the flag and the mount must agree — a bot
  // told about tools its driver never mounted burns the turn hunting
  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts the user's connected apps and claims the capability that gates them", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    expect(instance.adapter.capabilities.composioMcp).toBe(true);
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-composio",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { MURAGE_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.murage_connectors).toMatchObject({
      command: process.execPath,
      args: ["/tmp/connector-proxy.js"],
      env: { MURAGE_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
    });
    // the user's Composio key must not be readable via `ps`
    expect(JSON.stringify(seen.argv)).not.toContain("ak_test");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__murage_connectors");
  });

  // A 1.0.1 session holds mcp__composio__COMPOSIO_* calls in its history, and the CLI runs only a
  // listed tool: resumed, it is mounted under the name those calls use (shared/connected-app-names.ts).
  // red-at-4df086541 admission; control configuration (design line 397).
  it("resumes a 1.0.1 session with connected apps under the older name its calls use", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-composio-legacy",
      text: "hi",
      resumeCursor: "sess-from-1-0-1",
      integrations: {
        composio: withLegacyNames({ command: process.execPath, args: ["/tmp/connector-proxy.js"], env: { MURAGE_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" } }),
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(Object.keys(seen.mcpConfig.mcpServers)).toContain("composio");
    expect(Object.keys(seen.mcpConfig.mcpServers)).not.toContain("murage_connectors");
    expect(seen.mcpConfig.mcpServers.composio.env[LEGACY_NAMES_ENV]).toBe("1");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__composio");
  });

  // the config file holds live credentials, so it must not outlive the turn —
  // including when the CLI dies mid-turn, which is the path that leaks if
  // cleanup is hung off the happy-path result instead of settle()
  // red-at-4df086541 admission; control configuration (design line 397).
  it.each([
    ["a completed turn", "happy"],
    ["a crashed turn", "exit-early"],
  ])("deletes the mcp config file after %s", async (_label, mode) => {
    await create(mode);
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-cleanup",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { MURAGE_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });


    const configPath = (() => {
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return seen.argv[seen.argv.indexOf("--mcp-config") + 1] as string;
    })();
    expect(configPath).toMatch(/murage-mcp-/);
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(dirname(configPath))).toBe(false);
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it.each([undefined, false, true])("mounts browser tools with preload=%s", async preloadBrowserTools => {
    await create();
    const dump = join(scratch, "browser-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const browser = { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} };
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-browser-preload", text: "read the page", preloadBrowserTools,
      integrations: { browser },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // Windows: claudeShellServers puts the found bash's folder first on each stdio stanza's PATH (1.0.3.1)
    expect(seen.mcpConfig.mcpServers.browser).toEqual({
      ...browser, env: withWinStanzaPath({ ...browser.env, MURAGE_EXEC_KEEP: execKeep(seen, "") }), ...(preloadBrowserTools ? { alwaysLoad: true } : {}),
    });
    expect(browser).not.toHaveProperty("alwaysLoad");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("S13b: mounts phoneJobs exactly as given, pre-allows exactly its tools (no desktop card), and mounts none without it", async () => {
    await create();
    const phoneJobs = { command: process.execPath, args: ["/fake/phone-jobs-proxy.js"], env: { MURAGE_PHONE_TOOLS: "calendar_read", MURAGE_PJ_GEN: "g1" } };
    const withDump = join(scratch, "phonejobs-with.json");
    process.env.FAKE_CLAUDE_DUMP = withDump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-pj-with", text: "go", integrations: { phoneJobs } });

    const seen = JSON.parse(readFileSync(withDump, "utf8"));
    // the Claude launcher adds only its own MURAGE_EXEC_KEEP list of the names it keeps
    expect(seen.mcpConfig.mcpServers.phoneJobs).toEqual({ ...phoneJobs, env: withWinStanzaPath({ ...phoneJobs.env, MURAGE_EXEC_KEEP: execKeep(seen, "MURAGE_PHONE_TOOLS,MURAGE_PJ_GEN") }) });
    for (const tool of PHONE_TOOL_NAMES) expect(seen.argv.join(" ")).toContain(`mcp__phoneJobs__${tool}`);
    expect(seen.argv.join(" ")).not.toMatch(/mcp__phoneJobs(?!__)/);
    const withoutDump = join(scratch, "phonejobs-without.json");
    process.env.FAKE_CLAUDE_DUMP = withoutDump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-pj-without", text: "go", integrations: { browser: { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} } } });

    expect(JSON.parse(readFileSync(withoutDump, "utf8")).mcpConfig.mcpServers).not.toHaveProperty("phoneJobs");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts local CUA without pre-allowing its computer namespace", async () => {
    await create();
    const dump = join(scratch, "local-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-local",
      text: "inspect the desktop",
      integrations: {
        localComputer: {
          command: "/opt/cua driver/cua-driver",
          args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer).toEqual({
      command: "/opt/cua driver/cua-driver",
      args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: withWinStanzaPath({ CUA_DRIVER_EMBEDDED: "1", MURAGE_EXEC_KEEP: execKeep(seen, "CUA_DRIVER_EMBEDDED") }),
    });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__computer");
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  it("resumes with --resume when a cursor exists and reports that session id", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-resume", text: "again", resumeCursor: "sess-123" });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "sess-123" });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--resume");
    expect(seen.argv).not.toContain("--session-id");
  });

  // q1025 U2 / U-F7: a custom Anthropic-compatible endpoint refuses a resumed session that replays more than 20 images
  // with a side over 2000 px; Anthropic's own service takes it, so its session file is left as it is.
  describe.each([
    ["a custom endpoint", "flux" as const, "https://fluxrouter.ai/api/v1", true],
    ["Anthropic's own service", "anthropic" as const, "https://api.anthropic.com", false],
  ])("resuming a 21-image session on %s", (_name, preset, baseUrl, shrinks) => {
    it(shrinks ? "shrinks every image to 2000 px and keeps the file as it was" : "leaves the session file as it was", async () => {
      const sharp = createRequire(fileURLToPath(import.meta.resolve("@huggingface/transformers")))("sharp");
      const wide = await sharp({ create: { width: 2600, height: 40, channels: 3, background: "#336699" } }).png().toBuffer();
      const configDir = mkdtempSync(join(tmpdir(), "murage-claude-config-"));
      const cwd = fixtureBotFolder();
      const file = claudeSessionFile(configDir, cwd, "sess-images");
      mkdirSync(dirname(file), { recursive: true });
      const row = (n: number) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: `turn ${n}` }, { type: "image", source: { type: "base64", media_type: "image/png", data: wide.toString("base64") } }] } });
      const original = Array.from({ length: 21 }, (_, n) => row(n)).join("\n") + "\n";
      writeFileSync(file, original, { mode: 0o600 });
      chmodSync(file, 0o600);
      await create(undefined, { CLAUDE_CONFIG_DIR: configDir });
      await instance.adapter.sendTurn({ cwd, threadId: "t-images", text: "again", resumeCursor: "sess-images", model: "claude-fixture",
        providerRoute: { connectionId: "fixture-provider", revision: "fixture-revision", preset, protocol: "anthropic", baseUrl, apiKey: "fixture-only-not-real", model: "claude-fixture" } });
      await recorder.until((e) => e.type === "session.started");
      const widths = await Promise.all(readFileSync(file, "utf8").trim().split("\n").map(async (line) =>
        (await sharp(Buffer.from(JSON.parse(line).message.content[1].source.data, "base64")).metadata()).width as number));
      expect(widths).toHaveLength(21);
      if (shrinks) {
        expect(Math.max(...widths)).toBeLessThanOrEqual(2000);
        expect(readFileSync(`${file}.pre-shrink`, "utf8")).toBe(original);
        // the session is the owner's private history: neither it nor its backup is made more readable
        const kept = process.platform === "win32" ? 0o666 : 0o600; // Windows has no mode bits: both files keep their folder's access list
        expect(statSync(file).mode & 0o777).toBe(kept);
        expect(statSync(`${file}.pre-shrink`).mode & 0o777).toBe(kept);
      } else {
        expect(Math.min(...widths)).toBe(2600);
        expect(existsSync(`${file}.pre-shrink`)).toBe(false);
      }
      await removeTempDir(configDir);
    });
  });

  // Exercise Claude's hashed project key within the Windows launch limit.
  const longProjectFolder = () => {
    const cwd = join(scratch, "d".repeat(Math.max(1, 220 - scratch.length)));
    expect(cwd.length).toBeGreaterThan(200);
    expect(cwd.length).toBeLessThanOrEqual(258);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  };

  // Claude cuts a project key past 200 characters and adds a hash: the session is found by the cut key, not by a recomputed name.
  it("shrinks the images of a session filed under the cut and hashed key of a very long folder path", async () => {
    const sharp = createRequire(fileURLToPath(import.meta.resolve("@huggingface/transformers")))("sharp");
    const wide = await sharp({ create: { width: 2600, height: 40, channels: 3, background: "#336699" } }).png().toBuffer();
    const configDir = mkdtempSync(join(tmpdir(), "murage-claude-config-"));
    const cwd = longProjectFolder();
    const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    expect(key.length).toBeGreaterThan(200);
    const file = join(configDir, "projects", `${key.slice(0, 200)}-1a2b3c4d5e`, "sess-long.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: wide.toString("base64") } }] } })}\n`, { mode: 0o600 });
    await create(undefined, { CLAUDE_CONFIG_DIR: configDir });
    await instance.adapter.sendTurn({ cwd, threadId: "t-long", text: "again", resumeCursor: "sess-long", model: "claude-fixture",
      providerRoute: { connectionId: "fixture-provider", revision: "fixture-revision", preset: "flux" as const, protocol: "anthropic", baseUrl: "https://fluxrouter.ai/api/v1", apiKey: "fixture-only-not-real", model: "claude-fixture" } });
    await recorder.until((e) => e.type === "session.started");
    const width = (await sharp(Buffer.from(JSON.parse(readFileSync(file, "utf8")).message.content[0].source.data, "base64")).metadata()).width as number;
    expect(width).toBeLessThanOrEqual(2000);
    expect(existsSync(`${file}.pre-shrink`)).toBe(true);
    await removeTempDir(configDir);
  });

  it.each(["encoder load", "first file"] as const)("H275: Stop during %s skips later session rewrites", async phase => {
    const configDir = join(scratch, "config");
    const cwd = longProjectFolder();
    const resumeCursor = "session-images";
    const prefix = cwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200);
    for (const suffix of ["-fixture-a", "-fixture-b"]) {
      mkdirSync(join(configDir, "projects", prefix + suffix), { recursive: true });
    }
    const files = claudeSessionFiles(configDir, cwd, resumeCursor);
    expect(files).toHaveLength(2);
    const original = JSON.stringify({ message: { content: [{ type: "image", source: {
      type: "base64", media_type: "image/png", data: Buffer.from("original bytes").toString("base64"),
    } }] } }) + "\n";
    for (const file of files) writeFileSync(file, original);

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const unblocked = new Promise<void>(resolve => { release = resolve; });
    const hold = () => { enter(); return unblocked; };
    const encode = vi.fn<Shrink>(async () => {
      if (phase === "first file" && encode.mock.calls.length === 1) await hold();
      return { bytes: Buffer.from("converted bytes") };
    });
    const loader = vi.spyOn(thumbnails, "loadShrink").mockImplementation(async () => {
      if (phase === "encoder load") await hold();
      return encode;
    });
    onTestFinished(() => loader.mockRestore());
    const dump = join(scratch, "stop-launch.json");
    await create(undefined, { CLAUDE_CONFIG_DIR: configDir, FAKE_CLAUDE_DUMP: dump });
    const threadId = "stop-resume";
    const sending = instance.adapter.sendTurn({ cwd, threadId, text: "resume", resumeCursor, model: "claude-fixture",
      providerRoute: { connectionId: "fixture-provider", revision: "fixture-revision", preset: "flux", protocol: "anthropic",
        baseUrl: "https://provider.invalid", apiKey: "fixture-only", model: "claude-fixture" } });
    try {
      await Promise.race([entered, sending.then(() => { throw new Error("Resume did not reach the held wait"); })]);
      const spawn = vi.spyOn(procs, "spawnCli");
      onTestFinished(() => spawn.mockRestore());
      const stopped = instance.adapter.interruptTurn(threadId);
      release();
      const completed = await recorder.until(e => e.type === "turn.completed" && e.threadId === threadId);
      await stopped;
      await instance.adapter.awaitTurnClose!(threadId, completed.turnId!);
      expect(await instance.adapter.awaitTurnTeardown!(threadId, completed.turnId)).toEqual({ closeConfirmed: true });
      expect(completed).toMatchObject({ stopReason: "cancelled" });
      expect(recorder.events.filter(e => e.type === "turn.completed" && e.threadId === threadId)).toHaveLength(1);
      expect(spawn).not.toHaveBeenCalled();
      expect(existsSync(dump)).toBe(false);
      expect(files.map(file => readFileSync(file, "utf8") === original)).toEqual(phase === "encoder load" ? [true, true] : [false, true]);
      expect(files.map(file => existsSync(file + SESSION_BACKUP_SUFFIX))).toEqual(phase === "encoder load" ? [false, false] : [true, false]);
    } finally {
      release();
      await sending.catch(() => undefined);
    }
  }, 30_000);

  it("rejects a second turn while one is in flight", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "one" });
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    expect(instance.adapter.hasSession("t-busy")).toBe(true);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  // Start the next send before Stop's confirmed-close receipt settles:
  // it must wait for the stopped child's close (WIN1 fix round).
  it("a send that arrives while a stopped turn's child is still closing waits for the close, then runs", async () => {
    await create("hang", { FAKE_CLAUDE_SIGTERM_DELAY_MS: "600" });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-resend", text: "one" });
    await recorder.until((e) => e.type === "session.started");
    const stopping = instance.adapter.interruptTurn("t-stop-resend");
    // still closing: the child is alive and the thread still reads busy
    expect(instance.adapter.hasSession("t-stop-resend")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    process.env.FAKE_CLAUDE_MODE = "happy";
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-resend", text: "two" });
    expect(second.turnId).not.toBe(first.turnId);
    // The send resolved only after the stopped turn settled, not before:
    // its cancelled completion is already on record, and the second turn's
    // own start comes after it. (Order, not elapsed time: the fake honours
    // the SIGTERM delay on POSIX, while Windows' taskkill /F ends the child
    // at once and only its close is asynchronous.)
    const stoppedAt = recorder.events.findIndex((e) => e.type === "turn.completed");
    expect(recorder.events[stoppedAt]).toMatchObject({ turnId: first.turnId, ok: true, stopReason: "cancelled" });
    const secondStartedAt = recorder.events.findIndex((e) => e.type === "turn.started" && e.turnId === second.turnId);
    expect(secondStartedAt).toBeGreaterThan(stoppedAt);
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(await stopping).toMatchObject({ closeConfirmed: true });
  }, 20_000);

  // STOP-NONACP: a Stop, Stop All or reset that lands while a send waits for the stopped predecessor's close reached only the old turn;
  // the waiting send then launched. The send now holds a pre-reservation mark the Stop reads.
  // CLOSE-STOP source: the server settles a turn only through the source its send was admitted under, so an end made outside the send keeps it.
  describe("CLOSE-STOP source", () => {
    for (const end of ["quit", "Stop"] as const) {
      it(`${end}: the turn end carries the source the turn was sent under`, async () => {
        await create("hang");
        const source = { admission: "close-end-source" } as never;
        const ends: unknown[] = [];
        const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
        try {
          await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: source });
          await recorder.until((e) => e.type === "session.started");
          if (end === "quit") await instance.dispose(); else await instance.adapter.interruptTurn("t-close-source");
          await vi.waitFor(() => expect(ends).toHaveLength(1));
        } finally { off(); }
        expect(ends).toEqual([source]);
      }, 20_000);
    }
  });

  describe("STOP-NONACP: a Stop while a send waits for the stopped predecessor's close", () => {
    let release: () => void;
    const stopPredecessor = async (threadId: string) => {
      await create("hang");
      const engine = observeEngine(threadId);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one" });
      await recorder.until((e) => e.type === "session.started");
      const child = engine();
      // A Windows Job can exit without SIGTERM. Both close paths await the same tree confirmation.
      const gate = new Promise<void>(resolve => { release = resolve; });
      const confirm = platform.platformConfirmStopped;
      const held = vi.spyOn(platform, "platformConfirmStopped").mockImplementation(async target => {
        if (target === child) await gate;
        return confirm(target);
      });
      onTestFinished(() => { release(); held.mockRestore(); });
      const stopping = instance.adapter.interruptTurn(threadId);
      process.env.FAKE_CLAUDE_MODE = "happy";
      return { stopping };
    };
    const arrange = async (threadId: string) => {
      const { stopping } = await stopPredecessor(threadId);
      const second = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "two" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
      return { second, stopping };                                                   // boxed: an async function would otherwise wait for the send itself
    };

    it.each(["Stop", "Stop All", "reset"] as const)("%s: the waiting send ends as the stopped pair and launches nothing", async (kind) => {
      const threadId = `t-prestop-${kind.replace(" ", "-")}`;
      const { second, stopping } = await arrange(threadId);
      const stop = kind === "Stop" ? instance.adapter.interruptTurn(threadId) : kind === "Stop All" ? instance.adapter.stopAll!() : instance.adapter.resetSession!(threadId);
      release();
      const sent = await second;
      await stop;
      await stopping;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const mine = recorder.events.filter((e) => e.turnId === sent.turnId);
      expect(mine.map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
      expect(mine[1]).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);   // the first turn's only
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    }, 20_000);

    it("a waiting PREWARM send is not marked by a Stop: it is not a user send", async () => {
      const threadId = "t-prestop-prewarm";
      const { stopping } = await stopPredecessor(threadId);
      const spawned = vi.spyOn(procs, "spawnCli");                         // every CLI start from here on
      const second = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "warm", prewarm: true, draftOnly: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const stop = instance.adapter.interruptTurn(threadId);
      release();
      const sent = await second;
      expect(sent.turnId).toBeTruthy();                                    // the prewarm send returned its own turn (it was not refused)
      await stop;
      await stopping;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const starts = spawned.mock.calls.length;
      spawned.mockRestore();
      // the Stop did not stop the prewarm (it is no user send): its CLI started
      expect(starts).toBeGreaterThanOrEqual(1);
    }, 20_000);

    // STOP-NONACP r2 (b): the wait refused ("has not closed yet") and threw, dropping the Stop that landed before the reservation
    it("a Stop before the reservation, then the close wait refuses: the stopped pair, not a thrown refusal", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "400";
      const threadId = "t-prestop-refuse";
      try {
        const { second, stopping } = await arrange(threadId);
        void instance.adapter.interruptTurn(threadId).catch(() => {});
        const sent = await second;                                           // pre-fix: rejects "the stopped turn has not closed yet"
        const mine = recorder.events.filter((e) => e.turnId === sent.turnId);
        expect(mine.map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
        expect(mine[1]).toMatchObject({ ok: true, stopReason: "cancelled" });
        expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
        await stopping;
        expect(mine.some((e) => e.type === "runtime.error")).toBe(false);   // (the predecessor's own unconfirmed close is its turn's, not this one's)
      } finally { delete process.env.MURAGE_PROVIDER_CLOSE_MS; release?.(); }
    }, 20_000);

    it("control: a Stop for another thread leaves the waiting send to launch and run", async () => {
      const { second, stopping } = await arrange("t-prestop-control");
      const stop = instance.adapter.interruptTurn("some-other-thread");
      release();
      const sent = await second;
      await stop;
      await stopping;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: true });
      expect((done as { stopReason?: string }).stopReason).not.toBe("cancelled");
      expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(2);
    }, 20_000);
  });

  // STOP-NONACP-DISPOSE (design r3 + r3.1, claude rows). One stop gate: an asked Stop (interruptTurn, stopAll, resetSession) ends a turn as
  // the stopped pair, a dispose nobody asked for ends it as the engine closing, an asked Stop beats a version card that arrives after it.
  // Every row asserts the events BEFORE `dispose()` resolves where it is a dispose row, plus the side effect (spawn count).
  describe("STOP-NONACP-DISPOSE: claude gate rows", () => {
    const CLOSED = () => engineClosedLine("Claude Test", null);
    const PAIR = ["turn.started", "completed:true:cancelled"];
    const CLOSING = () => ["turn.started", `error:${CLOSED()}`, "completed:false:exit_before_result"];
    const shape = (events: RuntimeEvent[]) => events
      .filter((e) => e.type === "turn.started" || e.type === "turn.completed" || e.type === "runtime.error")
      .map((e) => (e.type === "turn.completed" ? `completed:${e.ok}:${e.stopReason}` : e.type === "runtime.error" ? `error:${e.message}` : e.type));
    const turnOf = (turnId: string) => shape(recorder.events.filter((e) => e.turnId === turnId));
    const deferred = <T = void>() => {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Holds every version probe from here on until released; the release may also reject (a fake probe that reports an old version). */
    const holdProbe = () => {
      const gate = deferred<void>();
      const calls = { count: 0 };
      vi.spyOn(claudeGuards, "requireClaudeCliVersion").mockImplementation(async () => { calls.count++; await gate.promise; });
      return { gate, calls };
    };
    afterEach(() => { vi.restoreAllMocks(); delete process.env.MURAGE_PROVIDER_CLOSE_MS; });

    it("C1: a dispose while a send waits on a held prewarm: the send ends closing (pair), never busy, and nothing spawns", async () => {
      await create("happy");
      const first = await instance.adapter.sendTurn({ threadId: "t-c1", text: "one", cwd: scratch, draftOnly: true });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      await instance.adapter.resetSession!("t-c1");                                  // no live engine: the warm below is allowed to start
      const { gate, calls } = holdProbe();
      const procs = await import("../procs.ts");
      const spawned = vi.spyOn(procs, "spawnCli");
      void instance.adapter.prewarm!("t-c1");
      await tick(100);
      expect(calls.count).toBe(1);                                                    // the prewarm holds in its probe
      const send = instance.adapter.sendTurn({ threadId: "t-c1", text: "two", cwd: scratch });
      await tick(100);                                                                // the send is inside its prewarm wait
      const startsBefore = spawned.mock.calls.length;
      const disposed = instance.dispose();
      gate.resolve();
      await disposed;
      const mine = recorder.events.filter((e) => e.threadId === "t-c1" && e.turnId !== first.turnId);
      expect(shape(mine)).toEqual(CLOSING());                                         // delivered before dispose resolved
      const sent = await send;                                                        // a rejection (busy, refused) would throw here
      expect(mine[0]!.turnId).toBe(sent.turnId);
      expect(spawned.mock.calls.length).toBe(startsBefore);
    }, 20_000);

    it("C1b: a predecessor still setting up (no session), stopped; the successor waits for its close; the wait deadline expires before the dispose drain: closing, not the refusal", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
      await create("happy");
      const { gate } = holdProbe();
      const procs = await import("../procs.ts");
      const spawned = vi.spyOn(procs, "spawnCli");
      const predecessor = instance.adapter.sendTurn({ threadId: "t-c1b", text: "one", cwd: scratch });
      await tick(100);                                                                // held in its probe: a reservation, no session
      await instance.adapter.interruptTurn("t-c1b");                                 // the predecessor is stopped; its dispatch has not returned
      const successor = instance.adapter.sendTurn({ threadId: "t-c1b", text: "two", cwd: scratch });
      await tick(50);                                                                 // the successor waits for the predecessor's close
      const disposed = instance.dispose();                                            // closing mark; the successor's wait expires (300 ms) before the drain bound
      const sent = await successor;                                                   // pre-fix: rejects "the stopped turn has not closed yet"
      expect(turnOf(sent.turnId)).toEqual(CLOSING());
      gate.resolve();
      await disposed;
      await predecessor;
      expect(spawned.mock.calls.length).toBe(0);
    }, 20_000);

    it("C2: a dispose while model resolution holds: the version probe never runs (counter 0) and the send ends closing", async () => {
      await create("happy");
      const { gate, calls } = holdProbe();
      const model = deferred<unknown[]>();
      vi.spyOn(localInject, "probeLocalInjects").mockImplementation(() => model.promise as never);
      const send = instance.adapter.sendTurn({ threadId: "t-c2", text: "one", cwd: scratch, model: "a-model-only-a-local-host-knows" });
      await tick(100);
      const disposed = instance.dispose();
      model.resolve([]);
      await disposed;
      const sent = await send;
      expect(turnOf(sent.turnId)).toEqual(CLOSING());
      expect(calls.count).toBe(0);
      gate.resolve();
    }, 20_000);

    it("C3: a Stop while the version probe holds, then the probe reports an old version: the stopped pair, not the update card", async () => {
      await create("happy");
      const gate = deferred<void>();
      vi.spyOn(claudeGuards, "requireClaudeCliVersion").mockImplementation(async () => { await gate.promise; throw new ClaudeUpdateRequired("2.1.1"); });
      const send = instance.adapter.sendTurn({ threadId: "t-c3", text: "one", cwd: scratch });
      await tick(100);
      await instance.adapter.interruptTurn("t-c3");
      gate.resolve();
      const sent = await send;
      expect(turnOf(sent.turnId)).toEqual(PAIR);
      expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    }, 20_000);

    it("C3 control: the same old version with no Stop is the update card", async () => {
      await create("happy");
      const gate = deferred<void>();
      vi.spyOn(claudeGuards, "requireClaudeCliVersion").mockImplementation(async () => { await gate.promise; throw new ClaudeUpdateRequired("2.1.1"); });
      const send = instance.adapter.sendTurn({ threadId: "t-c3c", text: "one", cwd: scratch });
      await tick(50);
      gate.resolve();
      const sent = await send;
      expect(turnOf(sent.turnId)).toEqual(["turn.started", `error:${CLAUDE_UPDATE_MESSAGE}`, "completed:false:update_required"]);
      expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", setup: true, claudeUpdate: true }));
    }, 20_000);

    it("C5: a live child, then dispose: one engine-closed line, then ok:false exit_before_result, never cancelled (events before dispose resolves)", async () => {
      await create("hang");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-c5", text: "go", cwd: scratch });
      await recorder.until((e) => e.type === "session.started");
      await instance.dispose();
      expect(turnOf(turnId)).toEqual(CLOSING());
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
    }, 20_000);

    it("C5 stopFirst control: a Stop, then dispose: the stopped pair (an asked Stop beats the dispose)", async () => {
      await create("hang");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-c5s", text: "go", cwd: scratch });
      await recorder.until((e) => e.type === "session.started");
      await instance.adapter.interruptTurn("t-c5s");
      await instance.dispose();
      expect(turnOf(turnId)).toEqual(PAIR);
    }, 20_000);

    it("C6: Stop, Stop All and dispose all landing on one live turn: exactly one ending", async () => {
      await create("hang");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-c6", text: "go", cwd: scratch });
      await recorder.until((e) => e.type === "session.started");
      const stops = [instance.adapter.interruptTurn("t-c6"), instance.adapter.stopAll!(), instance.dispose()];
      await Promise.all(stops);
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
      expect(turnOf(turnId)).toEqual(PAIR);
    }, 20_000);

    it("LR1: a probe held past the drain deadline that ignores the abort, then rejects: one closing receipt, sendTurn resolves with its turn id", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "200";
      await create("happy");
      const gate = deferred<void>();
      vi.spyOn(claudeGuards, "requireClaudeCliVersion").mockImplementation(async () => { await gate.promise; });
      const source = { admission: "lr1-source" } as never;
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      const send = instance.adapter.sendTurn({ threadId: "t-lr1", text: "one", cwd: scratch, sourceContext: source });
      await tick(100);
      await instance.dispose();                                                       // the drain bound (200 ms) passes with the probe still held
      const receipt = recorder.events.filter((e) => e.threadId === "t-lr1");
      expect(shape(receipt)).toEqual(CLOSING());
      off();
      expect(ends).toEqual([source]);                                                 // settleOutstanding runs outside the send: the entry's own source rides the ending
      gate.reject(new Error("the probe finally failed"));
      const sent = await send;
      expect(sent.turnId).toBe(receipt[0]!.turnId);
      await tick(50);
      expect(shape(recorder.events.filter((e) => e.threadId === "t-lr1"))).toEqual(CLOSING());   // no second ending
    }, 20_000);

    it("G2: a busy rejection releases its gate entry: dispose does not wait the drain bound for it", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "3000";
      await create("hang");
      await instance.adapter.sendTurn({ threadId: "t-g2", text: "one", cwd: scratch });
      await recorder.until((e) => e.type === "session.started");
      await expect(instance.adapter.sendTurn({ threadId: "t-g2", text: "two", cwd: scratch })).rejects.toThrow(/already running/);
      await instance.adapter.interruptTurn("t-g2");
      await recorder.until((e) => e.type === "turn.completed");
      const t0 = Date.now();
      await instance.dispose();
      expect(Date.now() - t0).toBeLessThan(1500);
    }, 20_000);

    it("G2 prewarm: a Stop All reaches a held prewarm (it is gate-checked like a send): it parks nothing and spawns nothing", async () => {
      await create("happy");
      const first = await instance.adapter.sendTurn({ threadId: "t-g2w", text: "one", cwd: scratch });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      await instance.adapter.resetSession!("t-g2w");
      const { gate } = holdProbe();
      const procs = await import("../procs.ts");
      const spawned = vi.spyOn(procs, "spawnCli");
      const warmed = instance.adapter.prewarm!("t-g2w");
      await tick(100);
      await instance.adapter.stopAll!();
      gate.resolve();
      expect(await warmed).toBe(false);
      expect(spawned.mock.calls.length).toBe(0);
    }, 20_000);

    it("a reset during startup marks the send asked: the stopped pair and nothing spawns (resetSession during startup)", async () => {
      await create("happy");
      const { gate } = holdProbe();
      const procs = await import("../procs.ts");
      const spawned = vi.spyOn(procs, "spawnCli");
      const send = instance.adapter.sendTurn({ threadId: "t-reset", text: "one", cwd: scratch });
      await tick(100);
      const reset = instance.adapter.resetSession!("t-reset");
      gate.resolve();
      const sent = await send;
      await reset;
      expect(turnOf(sent.turnId)).toEqual(PAIR);
      expect(spawned.mock.calls.length).toBe(0);
    }, 20_000);

    it("control: an idle dispose (no turn in flight) delivers nothing and resolves at once", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "3000";
      await create("happy");
      const sent = await instance.adapter.sendTurn({ threadId: "t-idle", text: "one", cwd: scratch });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const before = recorder.events.length;
      const t0 = Date.now();
      await instance.dispose();
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(recorder.events.slice(before).filter((e) => e.type === "turn.completed" || e.type === "runtime.error")).toEqual([]);
    }, 20_000);
  });

  it("a user Stop kills the turn and settles it as cancelled, not failed or hung (STOP1)", async () => {
    await create("hang");
    const stopped = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId: "t-int", text: "go" });
    const { turnId } = await instance.adapter.sendTurn(stopped);
    await recorder.until((e) => e.type === "session.started");

    await instance.adapter.interruptTurn("t-int");
    const done = await recorder.until((e) => e.type === "turn.completed");
    // A requested stop is the same terminal state the ACP and Pi drivers
    // report. It must not surface as a runtime error card with Retry.
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(instance.adapter.hasSession("t-int")).toBe(false);
    // Intentional cancellation retires transport; it is not a context refusal.
    expect(() => assertConsumingBinding(stopped.releaseBinding!)).not.toThrow();
    // Setup cancellation can hand this exact id back after active was cleared.
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / 8ca7e47a3e2: read closure from the exact
    // completed turn's receipt; an exact Stop cannot claim an unproven or successor turn.
    await confirmFixtureTurnClosed(instance.adapter, "t-int", turnId);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / 8989ed69d6e: a repeated exact-turn Stop returns its recorded closure proof; the unknown id below stays refused.
    expect(await instance.adapter.interruptTurn("t-int", turnId)).toEqual({ closeConfirmed: true });
    expect(await instance.adapter.interruptTurn("t-int", "unowned-turn")).toEqual({ closeConfirmed: false, reason: "stop-failed" });
  });

  // CLOSE-STOP-1014 pin: Claude is unchanged. Its dispose clears listeners before the killed child closes, so a quit alone
  // never hands the harness a "cancelled" (which would read as the owner's Stop). Red if dispose ever starts delivering it.
  it("CLOSE-STOP pin: quit alone on a running turn delivers no Stop ending", async () => {
    await create("hang");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-pin", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    await instance.dispose(); // awaits the retired child's confirmed stop
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId && (e as any).ok === true && (e as any).stopReason === "cancelled")).toEqual([]);
  });

  it("holds only when the hold-authority marker is on the current prompt line", async () => {
    await create(undefined, { HOME: scratch, USERPROFILE: scratch });

    const recalled = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-recalled-hold-marker",
      text: "Earlier transcript: __fixture_hold_authority__\nPlease summarize the earlier request.",
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === recalled.turnId)).toMatchObject({ ok: true });

    const held = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-current-hold-marker",
      text: "Please wait for the owner.\n__fixture_hold_authority__",
    });
    await recorder.until((event) => event.type === "session.started" && event.turnId === held.turnId);
    expect(recorder.events.some((event) => event.type === "turn.completed" && event.turnId === held.turnId)).toBe(false);

    await instance.adapter.interruptTurn("t-current-hold-marker");
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === held.turnId)).toMatchObject({
      ok: true,
      stopReason: "cancelled",
    });
  });

  it("a user Stop on a retained live process settles that turn as cancelled (STOP1)", async () => {
    await create();
    const dump = join(scratch, "retained-stop.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live-stop", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const dumpBefore = readFileSync(dump, "utf8");
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-live-stop",
      text: "__fixture_hold_authority__ keep working",
      resumeCursor: announced,
    });
    expect(instance.adapter.hasSession("t-live-stop")).toBe(true);
    // the second turn runs on the first turn's process: no fresh launch
    expect(readFileSync(dump, "utf8")).toBe(dumpBefore);

    await instance.adapter.interruptTurn("t-live-stop");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  it("a Stop during the prompt write on a retained process settles as cancelled, not a throw (upstream #1701)", async () => {
    // The fake stops reading stdin after its first prompt, so a prompt larger
    // than the pipe buffer stays mid-write until the process dies.
    await create(undefined, { FAKE_CLAUDE_STEER_GATE: join(scratch, "never-opened.gate"), FAKE_CLAUDE_STEER_GATE_CONTROLS: "1" });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live-write-stop", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    // turn.started is emitted after Stop is registered and before the prompt
    // write is awaited: stopping here is a Stop that lands mid-write
    const unsubscribe = instance.adapter.onEvent((event) => {
      if (event.type === "turn.started" && event.turnId !== first.turnId) {
        unsubscribe();
        void instance.adapter.interruptTurn("t-live-write-stop");
      }
    });
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live-write-stop", text: `two ${"x".repeat(2_000_000)}` });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  it("an error result the CLI writes for a stopped turn settles as cancelled, not failed (STOP1)", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-stop-result",
      text: "__fixture_hold_authority__ __fixture_error_result_on_stop__ keep working",
    });
    await recorder.until((e) => e.type === "session.started");

    await instance.adapter.interruptTurn("t-stop-result");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("a message sent mid-turn is steered into the running turn", async () => {
    await create("slow");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-steer", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    expect(instance.adapter.capabilities.queueing).toBe(true);
    await expect(instance.adapter.steer!("t-steer", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const reply = recorder.events.find(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.startsWith("reply to:"),
    ) as { text: string };
    expect(reply.text).toContain("steered: and also this");
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    await expect(instance.adapter.steer!("t-steer", "late")).resolves.toBe(false);
  });

  it("a message sent during the final answer is answered in the same turn, not lost", async () => {
    // Claude Code runs input that arrives during its final answer as a turn of
    // its own, right after `result` (probed on 2.1.309). The driver used to
    // settle at that result, then close the process for "late frames".
    await create("final-steer");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-final-steer", text: "first" });
    await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
    await expect(instance.adapter.steer!("t-final-steer", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const texts = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text").map((e) => (e as { text: string }).text);
    expect(texts).toEqual(expect.arrayContaining(["reply to: first", "reply to: and also this"]));
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    // both results' tokens are this turn's
    expect((done as { usage?: { input: number } }).usage?.input).toBeGreaterThan(12);
  });

  it("two messages sent during the final answer are answered together in the same turn", async () => {
    process.env.FAKE_CLAUDE_FINAL_STEERS = "2";
    try {
      await create("final-steer");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-final-two", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
      await expect(instance.adapter.steer!("t-final-two", "one")).resolves.toBe(true);
      await expect(instance.adapter.steer!("t-final-two", "two")).resolves.toBe(true);
      await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: one\ntwo");
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CLAUDE_FINAL_STEERS;
    }
  });

  it("a background task's own result during the wait neither ends it nor is taken for the follow-up", async () => {
    process.env.FAKE_CLAUDE_FOLLOWUP_NOTICE = "1";
    process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS = "300";
    try {
      await create("final-steer");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-final-notice", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
      await expect(instance.adapter.steer!("t-final-notice", "and also this")).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ turnId, ok: true });
      const replyAt = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this");
      expect(replyAt).toBeGreaterThanOrEqual(0);
      expect(replyAt).toBeLessThan(recorder.events.indexOf(done));
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CLAUDE_FOLLOWUP_NOTICE;
      delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS;
    }
  });

  it("a message accepted while the turn waits for a follow-up starts the wait over, so a late follow-up still counts", async () => {
    // the follow-up starts 3 s after the first result: past the first 2 s wait, inside the one the second message restarts
    process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS = "3000";
    try {
      await create("final-steer");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-final-extend", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
      await expect(instance.adapter.steer!("t-final-extend", "one")).resolves.toBe(true);
      await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: first");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await expect(instance.adapter.steer!("t-final-extend", "two")).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed", 8_000);
      expect(done).toMatchObject({ turnId, ok: true });
      const replyAt = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: one\ntwo");
      expect(replyAt).toBeGreaterThanOrEqual(0);
      expect(replyAt).toBeLessThan(recorder.events.indexOf(done));
    } finally {
      delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS;
    }
  }, 15_000);

  // ---- 7A-DF D2 (design-1023-7a-df-r3 W2-1, W2-2, W2-3, W2-6): a steer the CLI may never have read says so, once, and never re-runs.
  const unreadEvents = () => recorder.events.filter((e) => e.type === "steer.unread") as Array<{ type: "steer.unread"; interjectionIds: string[]; turnId?: string }>;
  const pidOfLastProcess = () => (JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP!, "utf8")) as { pid: number }).pid;

  /** the final answer is being written; the CLI's follow-up turn starts 6 s later, past the driver's 2 s wait, so the steer is never read in time */
  const steerIntoFinalAnswer = async (threadId: string, id: string, words = "and also this") => {
    await create("final-steer", { FAKE_CLAUDE_FOLLOWUP_DELAY_MS: "6000" });
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "first" });
    await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
    await expect(instance.adapter.steer!(threadId, words, undefined, id)).resolves.toBe(true);
    return sent;
  };

  it("W2-1 a steer written after the last tool result with no follow-up init emits exactly one steer.unread, before turn.completed", async () => {
    try {
      var { turnId } = await steerIntoFinalAnswer("t-unread-1", "ij-unread");
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 8_000);
    } finally { delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS; }
    expect(unreadEvents()).toEqual([expect.objectContaining({ interjectionIds: ["ij-unread"], turnId })]); // @T:W2-1-unread
    expect(recorder.events.map((e) => e.type).filter((t) => t === "steer.unread" || t === "turn.completed")).toEqual(["steer.unread", "turn.completed"]);
  }, 15_000);

  it("W2-2 a steer joined by the CLI's own follow-up init is never flagged", async () => {
    process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS = "300";
    try {
      await create("final-steer");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unread-2", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && (e as { delta?: string }).delta === "Writing the final answer");
      await expect(instance.adapter.steer!("t-unread-2", "and also this", undefined, "ij-joined")).resolves.toBe(true);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 8_000);
      expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this")).toBe(true);
      expect(unreadEvents()).toEqual([]); // @T:W2-2-none
    } finally {
      delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS;
    }
  }, 15_000);

  it("W2-3 a Stop before any read ends the turn cancelled with its steer flagged", async () => {
    try {
      var { turnId } = await steerIntoFinalAnswer("t-unread-3", "ij-stopped");
      await instance.adapter.interruptTurn("t-unread-3");
      var done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    } finally { delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS; }
    expect(done).toMatchObject({ stopReason: "cancelled" });
    expect(unreadEvents()).toEqual([expect.objectContaining({ interjectionIds: ["ij-stopped"], turnId })]); // @T:W2-3-unread
  }, 15_000);

  it("W2-6 after steer.unread the process is retired before the turn is announced: a send dispatched inside turn.completed runs on a fresh process", async () => {
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "unread-dump.json");
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    try {
      const { turnId } = await steerIntoFinalAnswer("t-unread-6", "ij-again");
      const firstPid = pidOfLastProcess();
      let listenerSend: Promise<{ turnId: string }> | undefined;
      // closeSession logs synchronously, so the order is read inside the listener: the retirement must already be on record when the turn is announced
      const closes: string[] = [];
      const info = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (String(line).startsWith("claude close thread=t-unread-6")) closes.push(String(line)); });
      onTestFinished(() => info.mockRestore());
      let closedBeforeAnnounce: boolean | undefined;
      const off = instance.adapter.onEvent((e) => {
        if (e.type === "turn.completed" && e.turnId === turnId && !listenerSend) {
          closedBeforeAnnounce = closes.some((line) => line.includes("reason=unread steer"));
          listenerSend = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unread-6", text: "and also this" });
        }
      });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 8_000);
      off?.();
      info.mockRestore();
      expect(closedBeforeAnnounce).toBe(true); // @T:W2-6-order
      const second = await listenerSend!;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId, 8_000);
      expect(pidOfLastProcess()).not.toBe(firstPid); // @T:W2-6-pid
      expect(unreadEvents()).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN; delete process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS;
    }
  }, 20_000);

  it("a Stop while the turn waits for a steer's follow-up ends it as cancelled, never as the earlier success", async () => {
    // `slow` folds a steer written after its tool result into the reply, so no follow-up comes: the turn waits up to 2 s
    await create("slow");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold-stop", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!("t-hold-stop", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.includes("steered: and also this"));
    await instance.adapter.interruptTurn("t-hold-stop");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("a card that opens in the steer follow-up wait holds the turn; its close lets the wait finish", async () => {
    await create("slow");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold-card", text: "first" });
    const conn = await connectSocket(permissionSocketPath("t-hold-card"));
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!("t-hold-card", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.includes("steered: and also this"));
    conn.write(JSON.stringify({ t: "ask", id: "hold-card", tool: "Bash", input: { command: "echo hi" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "hold-card");
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.respondToRequest("t-hold-card", "hold-card", { behavior: "deny" });
    const done = await recorder.until((e) => e.type === "turn.completed", 5_000);
    expect(done).toMatchObject({ turnId, ok: true });
    conn.destroy();
  });

  it("Stop wins in a steer wait held by a card: one end, as cancelled", async () => {
    await create("slow");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold-card-stop", text: "first" });
    const conn = await connectSocket(permissionSocketPath("t-hold-card-stop"));
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.steer!("t-hold-card-stop", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.includes("steered: and also this"));
    conn.write(JSON.stringify({ t: "ask", id: "hold-stop", tool: "Bash", input: { command: "echo hi" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "hold-stop");
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await instance.adapter.interruptTurn("t-hold-card-stop");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    conn.destroy();
  });

  it("reuses the live process for the next compatible turn", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const dumpBefore = readFileSync(dump, "utf8");
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(readFileSync(dump, "utf8")).toBe(dumpBefore);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("books each turn of a retained process at its own cost, not the process's running total", async () => {
    // The CLI's total_cost_usd counts every turn the process has run (the
    // fake reports 0.01, 0.02, 0.03); the harness books each
    // turn.completed cost as that turn's spend.
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const costs: unknown[] = [];
    let launch: string | undefined;
    for (const text of ["one", "two", "three"]) {
      // This cost control needs one retained process, with no tools or MCP
      // reconnect children; the real consuming prompt fence still applies.
      const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-running-total", text });
      costs.push((await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId) as { cost?: unknown }).cost);
      launch ??= readFileSync(dump, "utf8");
      // one process for all three turns: a relaunch would rewrite the dump
      expect(readFileSync(dump, "utf8")).toBe(launch);
    }
    expect(costs).toEqual([0.01, 0.01, 0.01]);
  });

  it.each([false, true])("books a resumed session's first turn at its own cost, not the total the CLI restored (driver restarted: %s)", async (restarted) => {
    // A --resume launch starts from the session's saved running cost: the
    // fake's new process reports 0.02 for a turn that cost 0.01.
    const costState = join(scratch, "cost-state");
    mkdirSync(costState);
    await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    const threadId = `t-resumed-cost-${restarted}`;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one", system: "Before." });
    const firstDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    if (restarted) {
      // an app restart: nothing the driver held in memory survives
      recorder.stop();
      await instance.dispose();
      await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    }
    // a changed prompt relaunches the CLI, resuming the same session
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "two", system: "After.", resumeCursor: announced });
    const secondDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect([firstDone, secondDone].map((e) => (e as { cost?: unknown }).cost)).toEqual([0.01, 0.01]);
  });

  // Opus gate 0.1.62-A: the cost history is a convenience inside the data
  // folder. A damaged file is replaced on the next write; one that cannot be
  // written leaves a resumed turn at its whole figure. Neither fails a turn.
  it.each([
    ["corrupt", 0.01],
    ["unwritable", 0.02],
  ] as const)("a %s cost history in the data folder never fails a turn", async (kind, resumedCost) => {
    const file = join(DATA_DIR, "claude-cost-history.json");
    if (kind === "corrupt") writeFileSync(file, "{not json", "utf8");
    else mkdirSync(file, { recursive: true });
    try {
      const costState = join(scratch, `cost-state-${kind}`);
      mkdirSync(costState);
      await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
      const threadId = `t-cost-history-${kind}`;
      const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one", system: "Before." });
      const firstDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      recorder.stop();
      await instance.dispose();
      await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
      const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "two", system: "After.", resumeCursor: announced });
      const secondDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      expect(firstDone).toMatchObject({ ok: true, cost: 0.01 });
      expect(secondDone).toMatchObject({ ok: true, cost: resumedCost });
      if (kind === "corrupt") expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toContain(announced);
    } finally {
      if (kind === "corrupt") rmSync(file, { force: true });
      else rmdirSync(file);
    }
  });

  // Gate 0.1.62-C: the history is keyed by session ids read from a file, so
  // the names every object already has are never accepted as a key, on read
  // or on write.
  it("never keeps a __proto__, constructor or prototype key in the cost history", async () => {
    const file = join(DATA_DIR, "claude-cost-history.json");
    const snap = { total: 0.5, models: { m: [1, 2, 3, 4] } };
    writeFileSync(file, `{"__proto__":[${JSON.stringify(snap)}],"constructor":[${JSON.stringify(snap)}],"prototype":[${JSON.stringify(snap)}],"keep-me":[${JSON.stringify(snap)}]}`, "utf8");
    try {
      const costState = join(scratch, "cost-state-proto");
      mkdirSync(costState);
      await create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
      const turn = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-cost-proto", text: "one", system: "Before." });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
      const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      const keys = Object.keys(JSON.parse(readFileSync(file, "utf8")));
      expect(keys).toContain("keep-me");
      expect(keys).toContain(announced);
      for (const bad of ["__proto__", "constructor", "prototype"]) expect(keys).not.toContain(bad);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("measures a resumed process from the restored cost even when its first result has none", async () => {
    // An overloaded API answers the first turn after --resume with an error
    // result that carries no total_cost_usd. The next turn on that process
    // must still be measured from what the CLI restored, not booked whole.
    const costState = join(scratch, "cost-state-error");
    mkdirSync(costState);
    const dump = join(scratch, "resumed-error-dump.json");
    await create(undefined, { FAKE_CLAUDE_COST_STATE: costState, FAKE_CLAUDE_RESUMED_API_ERROR: "1", FAKE_CLAUDE_DUMP: dump });
    const threadId = "t-resumed-error-cost";
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one", system: "Before." });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const failed = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "two", system: "After.", resumeCursor: announced });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === failed.turnId)).toMatchObject({ ok: false, cost: null });
    const launch = readFileSync(dump, "utf8");
    const third = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "three", system: "After.", resumeCursor: announced });
    const thirdDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    // the same resumed process, whose total now reads 0.02
    expect(readFileSync(dump, "utf8")).toBe(launch);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect(thirdDone).toMatchObject({ ok: true, cost: 0.01 });
  });

  // #1562: a rebuilt conversation (edit, branch switch, cwd or engine
  // change) carries its history in the prompt. Reusing the idle process
  // underneath, or --resume-ing the old cursor, replays that history on top
  // of the abandoned context.
  it.each([false, true])("sessionReset discards the retained idle process, old cursor supplied: %s", async (withCursor) => {
    await create();
    const dump = join(scratch, "session-reset.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-rebuilt", text: "abandoned branch" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const previous = JSON.parse(readFileSync(dump, "utf8"));
    const oldSession = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-rebuilt", text: "replacement history", sessionReset: true,
      ...(withCursor ? { resumeCursor: oldSession } : {}),
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const replacement = JSON.parse(readFileSync(dump, "utf8"));
    expect(replacement.pid).not.toBe(previous.pid);
    expect(replacement.argv).not.toContain("--resume");
    expect(replacement.argv).not.toContain(oldSession);
    expect(replacement.prompt.message.content).toBe("replacement history");
    const newSession = (recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId;
    expect(newSession).not.toBe(oldSession);

    // an ordinary follow-up reuses the replacement again
    const third = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-rebuilt", text: "continue", resumeCursor: newSession });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(replacement.pid);
  });

  // The retained-process tests above ride on the fixture holding init after it spawned the relay wrapper (mcpBaselineMs).
  // The relay's own children start later than the wrapper, and the etime baseline is second-grained and gets
  // later as ps gets slower, so under load a relay process fell out of the baseline and the kept process was
  // closed at settle ("child processes alive at settle (1)"). Here the fake forces that order: one of its
  // server processes starts 50 ms before init, inside init's own clock second. Linux reads exact starts and keeps it.
  // S04 (q1024-warmmcp-fable, r3.5 R2; CHANGED-EXPECTATIONS.md): the first-init baseline decides only for a turn with no mounts.
  // Row 1 is the guard above on that path, unchanged in what it asserts. Row 2: with warm.s2r on, a MOUNTED process is parked only
  // when nothing it started is alive (the baseline exempts nothing for it), so the same long-lived child closes it at settle and
  // the next turn runs on a fresh process.
  for (const { name, mounted } of [
    { name: "keeps a process whose server child started inside init's own clock second", mounted: false },
    { name: "S04 R2: a mounted process whose child from before init is still alive is closed at settle (warm.s2r on)", mounted: true },
  ]) it.runIf(process.platform === "linux")(name, async () => {
    await create(undefined, { FAKE_CLAUDE_CHILD_IN_INIT_SECOND: "1" });
    const dump = join(scratch, "init-second.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const closes: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (String(line).startsWith("claude close thread=t-init-second")) closes.push(String(line)); });
    const mountFree = mounted ? {} : { draftOnly: true as const, integrations: undefined };
    try {
      const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-init-second", text: "first", ...mountFree });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const kept = JSON.parse(readFileSync(dump, "utf8")).pid;
      const session = (recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId;
      // the settle check answers after turn.completed: wait for its close line (bounded; row 2 asserts it below)
      for (const until = Date.now() + 10_000; mounted && !closes.length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
      const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-init-second", text: "continue", resumeCursor: session, ...mountFree });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId);
      if (mounted) {
        expect(closes[0], "R2: nothing a mounted kept process started may be alive when it is parked").toBe("claude close thread=t-init-second reason=child processes alive at settle (1)");
        expect(JSON.parse(readFileSync(dump, "utf8")).pid, "R2: the next turn runs on a fresh process").not.toBe(kept);
      } else {
        expect(closes).toEqual([]);
        expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(kept);
      }
    } finally { info.mockRestore(); }
  });

  // Thread recall, design S5: a sealed thread's every dispatch is sessionReset true with no cursor. Each turn
  // must discard the retained idle process of the turn before and start a new session, never a --resume.
  it("a sealed thread's turns (sessionReset, no cursor) each close the retained process and start a new session", async () => {
    await create();
    const dump = join(scratch, "sealed-turns.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const pre = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sealed", text: "before the seal" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === pre.turnId);
    const seen = [JSON.parse(readFileSync(dump, "utf8"))];
    const sessions = [(recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId];
    for (const text of ["sealed one", "sealed two", "sealed three"]) {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sealed", text, sessionReset: true });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      seen.push(JSON.parse(readFileSync(dump, "utf8")));
      sessions.push((recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId);
      const now = seen.at(-1);
      expect(now.argv).not.toContain("--resume");
      expect(now.argv).toContain("--session-id");
      expect(now.prompt.message.content).toBe(text);
    }
    // four different processes and four different native sessions: nothing was reused or resumed
    expect(new Set(seen.map((s) => s.pid)).size).toBe(4);
    expect(new Set(sessions).size).toBe(4);
    // the retained processes left behind are gone
    for (const earlier of seen.slice(0, 3)) await vi.waitFor(() => { expect(() => process.kill(earlier.pid, 0)).toThrow(); }, { timeout: 5_000 });
  });

  it("resets one idle native session without resuming its history or closing a sibling", async () => {
    await create();
    const dump = join(scratch, "reset-session.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-reset", text: "old private reference" });
    await recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId);
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    const sibling = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sibling", text: "independent request" });
    await recorder.until(event => event.type === "turn.completed" && event.turnId === sibling.turnId);
    const siblingPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    expect(siblingPid).not.toBe(firstPid);
    // hasSession reports active turns, so an idle reset must not depend on it.
    expect(instance.adapter.hasSession("t-reset")).toBe(false);
    await instance.adapter.resetSession!("t-reset");
    rmSync(dump);
    const siblingNext = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sibling", text: "continue independently" });
    await recorder.until(event => event.type === "turn.completed" && event.turnId === siblingNext.turnId);
    expect(existsSync(dump)).toBe(false); // retained sibling did not launch again
    const fresh = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-reset", text: "filtered fresh request" });
    await recorder.until(event => event.type === "turn.completed" && event.turnId === fresh.turnId);
    const freshDump = JSON.parse(readFileSync(dump, "utf8"));
    expect(freshDump.pid).not.toBe(firstPid);
    expect(freshDump.pid).not.toBe(siblingPid);
    expect(freshDump.argv).not.toContain("--resume");
    expect(freshDump.prompt).toEqual({ type: "user", message: { role: "user", content: "filtered fresh request" } });
    expect(JSON.stringify(freshDump.prompt)).not.toContain("old private reference");
    await expect(instance.adapter.resetSession!("absent-thread")).resolves.toBeUndefined();
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts trusted memory MCP separately while retaining the custom credential filter", async () => {
    await create();
    const dump = join(scratch, "memory-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const memory = { command: process.execPath, args: ["fixture-memory-proxy"], env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_MEMORY_TOKEN: "fixture-memory-token" } };
    const custom = { command: process.execPath, args: ["user-server"], env: {} };
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-memory-mcp", text: "recall", integrations: {
      memory, custom: { user: custom, malicious: { ...custom, env: { MURAGE_MEMORY_TOKEN: "forged" } } },
    } });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(instance.adapter.capabilities.memoryMcp).toBe(true);
    expect(seen.mcpConfig.mcpServers["murage-memory"]).toEqual({ ...memory, env: withWinStanzaPath({ MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_CRED_FILE: seen.credFile.path, MURAGE_CRED_SERVER: "murage-memory", MURAGE_EXEC_KEEP: execKeep(seen, "MURAGE_HARNESS_URL,MURAGE_CRED_FILE,MURAGE_CRED_SERVER") }) });
    expect(seen.credFile.content["murage-memory"].MURAGE_MEMORY_TOKEN).toBe("fixture-memory-token");
    expect(seen.mcpConfig.mcpServers.user).toEqual({ ...custom, env: withWinStanzaPath({ ...custom.env, MURAGE_EXEC_KEEP: execKeep(seen, "") }) });
    expect(seen.mcpConfig.mcpServers.malicious).toBeUndefined();
    // the four OWN_UNASKED memory tools by exact name, never the whole server (Rule 51)
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",")).toEqual(expect.arrayContaining(
      ["mcp__murage-memory__memory_search", "mcp__murage-memory__memory_get", "mcp__murage-memory__memory_save", "mcp__murage-memory__memory_propose_correction"]));
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",")).not.toContain("mcp__murage-memory");
    expect(JSON.stringify(seen.argv)).not.toContain("fixture-memory-token");
    const collision = { cwd: fixtureBotFolder(), threadId: "t-memory-collision", text: "recall", integrations: { memory, custom: { "murage-memory": custom } } };
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(collision), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(() => claudeMountConfiguration(collision)).toThrow("MEMORY_MCP_NAME_COLLISION");
  });

  it("closes a settled mounted broker before any late ask can open a zombie card", async () => {
    const threadId = "t-retained-late";
    const dump = join(scratch, "late-broker.json"), finish = join(scratch, "finish");
    mkdirSync(finish);
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FINISH_GATE_DIR: finish });
    const sent = await instance.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_hold_authority__" }));
    await recorder.until(e => e.type === "session.started" && e.turnId === sent.turnId);
    await vi.waitFor(() => expect(existsSync(dump)).toBe(true));
    const conn = await connectSocket(permissionSocketPath(threadId));
    conn.on("error", () => {});
    const opensBefore = recorder.events.filter(e => e.type === "request.opened").length;
    try {
      writeFileSync(join(finish, String(JSON.parse(readFileSync(dump, "utf8")).pid)), "finish");
      await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
      await vi.waitFor(() => expect(conn.destroyed).toBe(true));
      conn.write(JSON.stringify({ t: "ask", id: "ask-between", tool: "Bash", input: { command: "echo late" } }) + "\n", () => {});
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(recorder.events.filter(e => e.type === "request.opened")).toHaveLength(opensBefore);
      await expect(instance.adapter.respondToRequest(threadId, "ask-between", { behavior: "allow" })).resolves.toBe("unavailable");
    } finally { conn.destroy(); }
  });

  it("keeps submitted-turn authority after a stopped background task result", async () => {
    const gate = join(scratch, "background-finish");
    await create("background-result", { FAKE_CLAUDE_REPLY_GATE: gate });
    const threadId = "t-background-result";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "continue the requested work" });
    await recorder.until(event => event.type === "item.completed" && event.itemType === "assistant_text");
    const conn = await connectSocket(permissionSocketPath(threadId));
    const nextAnswer = answerQueue(conn);
    const unsubscribe = instance.adapter.onEvent(event => {
      if (event.type === "request.opened" && typeof event.requestId === "string") void instance.adapter.respondToRequest(threadId, event.requestId, { behavior: "allow" });
    });
    try {
      for (const tool of ["Bash", "Read", "WebSearch"]) {
        const answer = nextAnswer();
        conn.write(JSON.stringify({ t: "ask", id: `background-${tool}`, tool, input: { fixture: "no actual tool execution" } }) + "\n");
        await expect(answer).resolves.toMatchObject({ behavior: "allow" });
        expect(recorder.events.find(event => event.type === "request.opened" && event.requestId === `background-${tool}`)).toMatchObject({ turnId });
      }
      expect(instance.adapter.hasSession(threadId)).toBe(true);
      expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(0);
      writeFileSync(gate, "finish");
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
      // S2 retires this connection with its generation. A late frame gets
      // transport failure, never an answer authorized by a later turn.
      await vi.waitFor(() => expect(conn.destroyed).toBe(true));
      conn.on("error", () => {});
      const late = await new Promise<Error | null>(resolve => conn.write(
        JSON.stringify({ t: "ask", id: "background-after-finish", tool: "Bash", input: {} }) + "\n",
        error => resolve(error ?? null)));
      expect(late).toBeInstanceOf(Error);
      expect(recorder.events.some(event => event.type === "request.opened" && event.requestId === "background-after-finish")).toBe(false);
    } finally { unsubscribe(); conn.destroy(); }
  });

  // Step 2, Claude rows: the ask carries F4 (the keys of the written --mcp-config) and
  // the driver never stands in for a field it did not receive (Rules 54, 55, 11).
  const openClaudeAsks = async (threadId: string, turn: Record<string, unknown>, asks: Array<Record<string, unknown>>) => {
    const gate = join(scratch, `${threadId}-gate`);
    const dump = join(scratch, `${threadId}.json`);
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create("background-result", { FAKE_CLAUDE_REPLY_GATE: gate });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "work", ...turn } as never);
    await recorder.until(event => event.type === "item.completed" && event.itemType === "assistant_text");
    const conn = await connectSocket(permissionSocketPath(threadId));
    const nextAnswer = answerQueue(conn);
    const unsubscribe = instance.adapter.onEvent(event => {
      if (event.type === "request.opened" && typeof event.requestId === "string") void instance.adapter.respondToRequest(threadId, event.requestId, { behavior: "allow" });
    });
    const opened: any[] = [];
    try {
      for (const ask of asks) {
        const answer = nextAnswer();
        conn.write(JSON.stringify({ t: "ask", ...ask }) + "\n");
        await answer;
        opened.push(recorder.events.find(event => event.type === "request.opened" && event.requestId === ask.id));
      }
    } finally { unsubscribe(); conn.destroy(); writeFileSync(gate, "finish"); }
    return { opened, config: JSON.parse(readFileSync(dump, "utf8")).mcpConfig as { mcpServers: Record<string, unknown> } };
  };
  const idleMcp = fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url));
  const stubServer = { command: process.execPath, args: [idleMcp], env: {} };
  const harnessEnv = { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: "tok" };

  it("T63 T74: every ask carries toolEngine claude and records for exactly the written mcp-config keys", async () => {
    const project = join(scratch, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { projserver: stubServer } }));
    const { opened, config } = await openClaudeAsks("t-f4-records", {
      cwd: project,
      integrations: {
        memory: { ...stubServer, env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_MEMORY_TOKEN: "m" } },
        agents: { ...stubServer, env: harnessEnv },
        custom: { notes: stubServer, "bad__name": stubServer },
      },
    }, [{ id: "f4-1", tool: "Read", input: { file_path: "/tmp/x" } }, { id: "f4-2", tool: "mcp__notes__search", input: {} }]);
    const keys = Object.keys(config.mcpServers).sort();
    expect(keys).toEqual(["agents", "murage-memory", "muragebox", "notes"]);
    for (const event of opened) {
      expect(event.toolEngine).toBe("claude");
      expect(event.mcpMounts.map((record: { engineName: string }) => record.engineName).sort()).toEqual(keys);
      const byName = Object.fromEntries(event.mcpMounts.map((record: any) => [record.engineName, record]));
      expect(byName.agents).toEqual({ engineName: "agents", mountId: "own:agents", provenance: "own" });
      expect(byName["murage-memory"]).toEqual({ engineName: "murage-memory", mountId: "own:memory", provenance: "own" });
      expect(byName.muragebox).toEqual({ engineName: "muragebox", mountId: "own:muragebox", provenance: "own" });
      expect(byName.notes).toEqual({ engineName: "notes", mountId: "custom:notes", provenance: "custom" });
      expect(JSON.stringify(event.mcpMounts)).not.toContain("projserver");
      expect(JSON.stringify(event.mcpMounts)).not.toContain("bad__name");
    }
    expect(config.mcpServers).not.toHaveProperty("bad__name");
    expect(config.mcpServers).not.toHaveProperty("projserver");
  });

  it("T3: an mcp tool that fits no record resolves unproven", async () => {
    const { opened } = await openClaudeAsks("t-f4-unproven", { integrations: { custom: { notes: stubServer } } }, [
      { id: "u-1", tool: "mcp__ghost__tool", input: {} },
      { id: "u-2", tool: "mcp__notes__tool", input: {} },
    ]);
    const call = (event: any) => ({ engine: event.toolEngine, toolCall: event.toolCall, mcpMounts: event.mcpMounts });
    expect(resolveCall(call(opened[0])).kind).toBe("unproven");
    expect(resolveCall(call(opened[1]))).toMatchObject({ kind: "mcp", server: "notes", tool: "tool", mountId: "custom:notes" });
  });

  it("Rule 55: a missing tool name or input is reported, never replaced", async () => {
    const { opened } = await openClaudeAsks("t-f5-missing", {}, [
      { id: "m-1", tool: "Read" },
      { id: "m-2", input: { file_path: "/tmp/x" } },
      { id: "m-3", tool: "mcp__notes__tool", input: {} },
    ]);
    expect(opened[0]).toMatchObject({ toolInputMissing: "input", tool: "Read" });
    expect(opened[0]).not.toHaveProperty("toolCall");
    expect(opened[0].summary).toBe("");
    expect(opened[1]).toMatchObject({ toolInputMissing: "tool_name", tool: "" });
    expect(opened[1]).not.toHaveProperty("toolCall");
    expect(opened[2]).not.toHaveProperty("toolInputMissing");
    expect(opened[2].toolCall).toEqual({ name: "mcp__notes__tool", input: {} });
  });

  it("T64 Claude rows: a built-in call missing its required field is unread", () => {
    const mounts = [{ engineName: "srv", mountId: "custom:srv", provenance: "custom" as const }];
    const verdict = (tool: string, input: unknown, inputMissing?: string) =>
      autoVerdict({ autoApprove: true }, tool, "", { call: { engine: "claude", toolCall: { name: tool, input }, mcpMounts: mounts, ...(inputMissing ? { inputMissing } : {}) } });
    expect(verdict("Read", {}).source).toBe("unread-call");
    expect(verdict("Bash", {}).source).toBe("unread-call");
    expect(verdict("MultiEdit", { file_path: "/tmp/a", edits: [] }).source).toBe("unread-call");
    expect(verdict("Read", undefined, "input").source).toBe("unread-call");
    expect(verdict("mcp__srv__tool", {}).source).not.toBe("unread-call");
    expect(verdict("Read", { file_path: "/tmp/a" }).source).not.toBe("unread-call");
  });

  it("gives each mounted turn fresh broker authority and retires the previous process", async () => {
    // This fake models an unsupported build, unlike earlier tests using the
    // same executable path. Real builds do not change their capabilities.
    resetClaudeMcpReadinessForTests();
    onTestFinished(resetClaudeMcpReadinessForTests);
    const threadId = "t-multi-authority", dump = join(scratch, "multi-authority.json");
    const finish = join(scratch, "finish"); mkdirSync(finish);
    // S2:29: explicit unsupported build exercises S1 broker/process retirement.
    await create(undefined, { FAKE_CLAUDE_MCP_STATUS: "error", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_FINISH_GATE_DIR: finish });
    const pids = new Set<number>();
    let resumeCursor: string | undefined;
    for (const token of ["first-fake-capability", "first-fake-capability", "rotated-fake-capability"]) {
      const integrations = {
        agents: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: { MURAGE_COMMS_TOKEN: token } },
        composio: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: { MURAGE_CONNECTORS_TOKEN: token } },
      };
      const sent = await instance.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_hold_authority__", resumeCursor, integrations }));
      const started = await recorder.until(e => e.type === "session.started" && e.turnId === sent.turnId) as { sessionId: string };
      await vi.waitFor(() => {
        expect(existsSync(dump)).toBe(true);
        expect(pids.has(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(false);
      });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
      pids.add(seen.pid);
      if (resumeCursor) expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe(resumeCursor);
      resumeCursor = started.sessionId;
      expect(seen.credFile.content.agents.MURAGE_COMMS_TOKEN).toBe(token);
      expect(seen.credFile.content.murage_connectors.MURAGE_CONNECTORS_TOKEN).toBe(token);
      expect(JSON.stringify(seen.mcpConfig)).not.toContain("fake-capability");
      if (token === "rotated-fake-capability") expect(JSON.stringify(seen.credFile)).not.toContain("first-fake-capability");
      const conn = await connectSocket(permissionSocketPath(threadId));
      conn.on("error", () => {});
      const answers = answerQueue(conn);
      try {
        for (const tool of ["Bash", "WebSearch"]) {
          const id = `ask-${seen.pid}-${tool}`, answer = answers();
          conn.write(JSON.stringify({ t: "ask", id, tool, input: { diagnostic: "no actual tool execution" } }) + "\n");
          expect(await recorder.until(e => e.type === "request.opened" && e.requestId === id)).toMatchObject({ threadId, turnId: sent.turnId, tool });
          await expect(instance.adapter.respondToRequest(threadId, id, { behavior: "allow" })).resolves.toBe("allowed-once");
          await expect(answer).resolves.toMatchObject({ id, behavior: "allow" });
          expect(await recorder.until(e => e.type === "request.resolved" && e.requestId === id)).toMatchObject({ turnId: sent.turnId });
        }
        writeFileSync(join(finish, String(seen.pid)), "finish");
        expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(conn.destroyed).toBe(true));
        // Durable completion is published before process retirement. Observe
        // the exact normal teardown proof without requesting a new Stop.
        await instance.adapter.awaitTurnClose?.(threadId, sent.turnId);
        expect(existsSync(seen.credFile.path)).toBe(false);
        // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d / 8ca7e47a3e2: credentials retire at
        // durable completion; the separate exact-turn receipt proves the process tree closed.
        await confirmFixtureTurnClosed(instance.adapter, threadId, sent.turnId);
        expect(() => process.kill(seen.pid, 0)).toThrow();
        await expect(instance.adapter.respondToRequest(threadId, `ask-${seen.pid}-Bash`, { behavior: "allow" })).resolves.toBe("unavailable");
      } finally { conn.destroy(); }
    }
    expect(pids.size).toBe(3);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(3);
  }, 20_000);

  it("rotates the internal capability every turn through the credential file, on one process", async () => {
    await create();
    const dumpPath = join(scratch, "rotated-capability.json");
    const logPath = join(scratch, "rotated-capability.log");
    process.env.FAKE_CLAUDE_DUMP = dumpPath;
    process.env.FAKE_CLAUDE_DUMP_LOG = logPath;
    const agents = (token: string) => ({
      command: process.execPath, args: ["fixture-agents-proxy"],
      env: { MURAGE_BOT_ID: "fixture-bot", MURAGE_THREAD_ID: "t-rotate", MURAGE_COMMS_TOKEN: token },
    });
    // red-at-4df086541: design 397 refuses both mounted turns before launch.
    // The real credential store still rotates/clears one file, and the real
    // configuration producer must keep each capability out of argv/config.
    const { createTurnCredentialStore } = await import("./turn-credentials.ts");
    const credentials = createTurnCredentialStore(), path = credentials.path;
    try {
      for (const [index, token] of ["first-capability", "second-capability"].entries()) {
        const turn = { cwd: fixtureBotFolder(), threadId: "t-rotate", text: index ? "two" : "one", ...(index ? { resumeCursor: "fixture-session" } : {}), integrations: { agents: agents(token) } };
        expect(() => assertConsumingMountAdmission(fixtureMountTurn(turn), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
        expect(recorder.events).toEqual([]); expect(existsSync(dumpPath)).toBe(false); expect(existsSync(logPath)).toBe(false);
        const actual = claudeMountConfiguration(turn);
        expect(JSON.stringify(actual.mcpConfig)).not.toContain(token); expect(JSON.stringify(actual.argv)).not.toContain(token);
        expect(actual.credFile!.content.agents.MURAGE_COMMS_TOKEN).toBe(token);
        credentials.write(actual.credFile!.content);
        expect(credentials.path).toBe(path);
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(actual.credFile!.content);
        expect([turn.integrations.agents.env.MURAGE_BOT_ID, turn.integrations.agents.env.MURAGE_THREAD_ID]).toEqual(["fixture-bot", "t-rotate"]);
        if (index) expect(readFileSync(path, "utf8")).not.toContain("first-capability");
        credentials.clear(); expect(readFileSync(path, "utf8")).toBe("{}");
      }
    } finally { credentials.dispose(); }
  });

  it("replaces and resumes a live process when its spawn contract changes", async () => {
    await create();
    const dumpPath = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dumpPath;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-switch", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    rmSync(dumpPath);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-switch",
      text: "two",
      model: "claude@claude-other",
      resumeCursor: announced,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const dump = JSON.parse(readFileSync(dumpPath, "utf8"));
    expect(dump.argv).toContain("--resume");
    expect(dump.argv).toContain("claude-other");
  });

  it("closes an idle session after the configured window", async () => {
    process.env.MURAGE_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.MURAGE_CLAUDE_SESSION_IDLE_MS = "50";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-idle", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "idle-dump.json");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-idle", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(scratch, "idle-dump.json"), "utf8")).argv).toContain("--resume");
  });

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await create("exit-early");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-crash", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(error.message).toContain("simulated crash");
  });

  // U-17: only a launch that died before its prompt was written may be
  // relaunched. The pre-accept fixture never reads stdin, and a prompt far
  // larger than any OS pipe buffer makes the driver's write report refusal.
  const PRE_ACCEPT_PROMPT = "x".repeat(4 * 1024 * 1024);

  // MAIN RULING INT-CONFLICT-DEFAULT 14c3862601 48a79a9071: R1 owns uncertain writes; retry controls must prove zero bytes before entering the pipe.
  const refusePromptsBeforePipe = (attempts: number) => {
    const spawn = procs.spawnCli;
    let launches = 0;
    const proveUnwritten: Array<() => void> = [];
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
      const child = spawn(cli, args, ...rest);
      if (cli === FAKE_CLI && args.includes("--input-format") && launches++ < attempts) {
        const write = vi.spyOn(child.stdin, "write");
        Object.defineProperty(child.stdin, "writable", { configurable: true, get: () => false });
        proveUnwritten.push(() => expect(write).not.toHaveBeenCalled());
      }
      return child;
    });
    onTestFinished(() => {
      try {
        expect(proveUnwritten.length).toBeGreaterThan(0);
        for (const prove of proveUnwritten) prove();
      } finally { spy.mockRestore(); }
    });
  };

  it("R1 a pipe failure after enqueue never automatically resends the prompt", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "unknown-write-launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const sent = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-unknown-write", text: PRE_ACCEPT_PROMPT });
    await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(recorder.events.filter(e => e.type === "turn.retrying")).toEqual([]);
    expect(readFileSync(join(scratch, "unknown-write-launches"), "utf8")).toBe("1");
  }, 20_000);

  it("S1: a mounted pre-accept exit never reuses its sealed admission for a retry", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "mounted-launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mounted-retry", text: PRE_ACCEPT_PROMPT });
    const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.filter(e => e.type === "turn.retrying")).toEqual([]);
    expect(readFileSync(process.env.FAKE_CLAUDE_STATE!, "utf8")).toBe("1");
  }, 20_000);

  // S1:10 preserves retry semantics for mount-free drafts. Mounted transport
  // loss still seals (S1:52), as the control immediately above proves.
  it("auto-retries transient pre-accept exits, then completes with exactly one final message", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-retry", text: PRE_ACCEPT_PROMPT });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    // exactly one settled reply across all three launches
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
    expect(readFileSync(join(scratch, "launches"), "utf8")).toBe("3");
  }, 20_000);

  // The harness binds a run, its folder writer lease, its internal
  // capability generation and a channel routine's delivery to the id sendTurn
  // returned. A relaunch is the SAME turn continuing (turn.retrying already
  // carries that id), so every event it emits — the second turn.started and
  // the eventual turn.completed — must carry it too; a fresh id would leave
  // the harness waiting on a completion that never arrives (WIN1 fix round).
  // The reset is consumed by the first launch: a pre-accept relaunch must
  // resume the replacement session, not mint yet another one (#1562).
  it("a relaunch after a sessionReset resumes the replacement session", async () => {
    const dump = join(scratch, "reset-retry.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-reset");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    const turn = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(),
      threadId: "t-reset-retry", text: PRE_ACCEPT_PROMPT, sessionReset: true, resumeCursor: "old-abandoned-session",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    const sessionIds = recorder.events.filter((e) => e.type === "session.started" && e.turnId === turn.turnId)
      .map((e) => (e as { sessionId: string }).sessionId);
    expect(new Set(sessionIds).size).toBe(1);
    expect(sessionIds[0]).not.toBe("old-abandoned-session");
    const retried = JSON.parse(readFileSync(dump, "utf8"));
    expect(retried.argv).toContain("--resume");
    expect(retried.argv[retried.argv.indexOf("--resume") + 1]).toBe(sessionIds[0]);
  }, 60_000);

  it("a relaunched turn keeps the id sendTurn returned through to turn.completed", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-same-id");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-retry-id", text: PRE_ACCEPT_PROMPT });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, turnId });
    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.turnId)).toEqual([turnId]);
    expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([turnId, turnId]);
    expect(recorder.events.every((e) => e.threadId !== "t-retry-id" || e.turnId === turnId)).toBe(true);
    expect(readFileSync(join(scratch, "launches-same-id"), "utf8")).toBe("2");
  }, 60_000);

  it("stops retrying at the attempt cap and settles the turn as failed", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cap");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-cap", text: PRE_ACCEPT_PROMPT });

    const done = await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
    // the prompt never reached the CLI on the last launch either
    expect(done).toMatchObject({ stopReason: "stdin_write_failed" });
  }, 20_000);

  it("D4: a prompt write that failed while in flight is UNCERTAIN through the real boundary: the stamp stays, nothing rebuilds", async () => {
    // the fake reads the first bytes of the 4 MB prompt, then dies: the write was in flight, so bytes may have reached the engine
    process.env.FAKE_CLAUDE_DIE_MID_PROMPT = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d4");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const wired = wiredBoundary();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d4", text: PRE_ACCEPT_PROMPT, ...wired.input });
    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    // some bytes of the 4 MB prompt may have gone out: the boundary holds a released attempt, never an all-unwritten turn
    expect(wired.boundary.hasReleasedSubmission).toBe(true);
    expect(wired.withdraws).not.toHaveBeenCalled();
    wired.boundary.refuse(new Error("the server refused afterwards"));
    expect(wired.boundary.canRetry).toBe(false);
    // 1.0.19 r4b A2: the uncertain write is the owner's to resend, never auto-relaunched by the driver (isPreAcceptFailure refuses it)
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(0);
    expect(readFileSync(join(scratch, "launches-d4"), "utf8")).toBe("1");
    expect(wired.withdraws).not.toHaveBeenCalled();
  }, 30_000);

  it("A5: an outer-fence refusal at the prompt's own fence, every attempt unwritten, withdraws the stamp exactly once", async () => {
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-a5");
    const wired = wiredBoundary();
    let calls = 0;
    const outerRefusal = new Error("outer fence refused");
    // the outer fence (assertEngineInput) runs ahead of the boundary: call 1 is the launch fence (passes), call 2 the prompt's own fence (refuses)
    const beforeSubmit = () => { if (++calls === 2) { wired.boundary.refuse(outerRefusal); throw outerRefusal; } return wired.boundary.beforeSubmit(() => {}); };
    wired.boundary.acceptedBy(() => {});
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a5", text: "go", ...wired.input, beforeSubmit }).catch(() => undefined);
    expect(calls).toBe(2);
    expect(wired.boundary.hasReleasedSubmission).toBe(false);
    expect(wired.withdraws).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("A5: a Claude relaunch whose prompt fence is refused by the outer fence withdraws exactly once for the refusal", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-a5-relaunch");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    const wired = wiredBoundary();
    const outerRefusal = new Error("outer fence refused");
    let sinceRetry = 0;
    let atRefusal = -1;
    // launch 1 dies before a byte (retrying); the relaunch's launch fence passes, its prompt fence (the 2nd call after the retry) is refused by the outer fence
    const beforeSubmit = () => {
      if (recorder.events.some((e) => e.type === "turn.retrying") && ++sinceRetry === 2) { atRefusal = wired.withdraws.mock.calls.length; wired.boundary.refuse(outerRefusal); throw outerRefusal; }
      return wired.boundary.beforeSubmit(() => {});
    };
    wired.boundary.acceptedBy(() => {});
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-a5-relaunch", text: PRE_ACCEPT_PROMPT, ...wired.input, beforeSubmit });
    // a refused relaunch writes nothing and emits no ending (the harness re-runs the turn): wait for the refusing fence itself
    await vi.waitFor(() => expect(sinceRetry).toBe(2), { timeout: 15_000 });
    expect(sinceRetry).toBe(2);
    expect(wired.boundary.hasReleasedSubmission).toBe(false);
    expect(wired.withdraws).toHaveBeenCalledTimes(atRefusal + 1);
    wired.boundary.refuse(outerRefusal);
    expect(wired.withdraws).toHaveBeenCalledTimes(atRefusal + 1);
  }, 30_000);

  it("D2b: a second-fence refusal on a turn whose earlier attempt was WRITTEN never withdraws the stamp", async () => {
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d2b-fence");
    let calls = 0;
    // call 1 is the earlier attempt below, call 2 the launch fence, call 3 the second fence (after the wait): that one refuses
    const wired = wiredBoundary(() => { if (++calls === 3) throw new Error("second fence refused"); });
    wired.boundary.attemptWritten(wired.input.beforeSubmit());
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d2b-fence", text: "go", ...wired.input }).catch(() => undefined);
    expect(calls).toBe(3);
    expect(wired.boundary.hasReleasedSubmission).toBe(true);
    expect(wired.withdraws).not.toHaveBeenCalled();
  }, 30_000);

  it("D2c: a second-fence refusal on an ACCEPTED, entirely unwritten turn is classified after the launch attempt is settled (so the turn may rebuild)", async () => {
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d2c");
    await create();
    let calls = 0;
    // call 1 is the launch fence, call 2 the prompt's second fence: that one refuses
    const wired = wiredBoundary(() => {
      if (++calls === 2) throw new Error("second fence refused");
    }, instance.adapter.capabilities.fencedWrites);
    let late: { priorSubmissionReleased: boolean } | undefined;
    wired.boundary.acceptedBy((_refusal, context) => { late = context; });
    expect(instance.adapter.capabilities.fencedWrites).toBe(true);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d2c", text: "go", ...wired.input }).catch(() => undefined);
    expect(calls).toBe(2);
    expect(late).toEqual({ priorSubmissionReleased: false });
    expect(wired.boundary.hasReleasedSubmission).toBe(false);
    expect(wired.boundary.canRetry).toBe(true);
  }, 30_000);

  it("D2b: a write that failed before any byte, on a turn whose earlier attempt was WRITTEN, never withdraws the stamp", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d2b-write");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const wired = wiredBoundary();
    wired.boundary.attemptWritten(wired.input.beforeSubmit());
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d2b-write", text: PRE_ACCEPT_PROMPT, ...wired.input });
    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(wired.boundary.hasReleasedSubmission).toBe(true);
    expect(wired.withdraws).not.toHaveBeenCalled();
  }, 30_000);

  /** Make the spawned child's stdin not writable at the instant the driver is about to write the prompt (the fence runs synchronously right before the write). */
  const closeChildStdinNow = () => {
    const stdins = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
      .filter((h): h is Socket => h instanceof Socket && h.writable && !h.readable);
    expect(stdins.length).toBeGreaterThan(0);
    for (const s of stdins) s.destroy();
  };

  it("D2b: a prompt write refused because stdin was not writable, on a turn whose earlier attempt was WRITTEN, never withdraws the stamp", async () => {
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d2b-stdin");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    let calls = 0;
    // call 1 is the earlier attempt below, call 2 the launch fence, call 3 the second fence: stdin dies right after it, before the write
    const wired = wiredBoundary(() => { if (++calls === 3) closeChildStdinNow(); });
    wired.boundary.attemptWritten(wired.input.beforeSubmit());
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d2b-stdin", text: "go", ...wired.input });
    await recorder.until((e) => e.type === "turn.completed");
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(wired.boundary.hasReleasedSubmission).toBe(true);
    expect(wired.withdraws).not.toHaveBeenCalled();
  }, 30_000);

  it("D2b: a prompt write refused because stdin was not writable withdraws the stamp once, for that attempt", async () => {
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-d2b-stdin-once");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    let calls = 0;
    // call 1 is the launch fence, call 2 the second fence: stdin dies right after it, before the write; later attempts write normally
    const wired = wiredBoundary(() => { if (++calls === 2) closeChildStdinNow(); });
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d2b-stdin-once", text: "go", ...wired.input });
    await recorder.until((e) => e.type === "turn.completed");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(wired.withdraws).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("gives a later turn on the same thread a fresh retry budget", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-fresh-budget");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();

    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-fresh-budget", text: `${PRE_ACCEPT_PROMPT}one` });
    const firstDone = await recorder.until((e) => e.type === "turn.completed");
    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-fresh-budget", text: `${PRE_ACCEPT_PROMPT}two` });
    await recorder.until((e) => e.type === "turn.completed" && e.eventId !== firstDone.eventId);

    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1, 2, 1, 2]);
  }, 20_000);

  it("never retries a terminal (auth-shaped) exit", async () => {
    await create("exit-early"); // exit 3 with no transient vocabulary — terminal
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-terminal", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("never replays a transient exit once the prompt was written (U-17)", async () => {
    // this fixture reads the prompt, then exits with 503-shaped stderr
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-written");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-written", text: "go" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    const error = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(error.message).toContain("503");
    expect(readFileSync(join(scratch, "launches-written"), "utf8")).toBe("1");
  }, 20_000);

  it.each(["tool", "text", "reasoning"] as const)(
    "never replays a turn after %s output and a connection reset (A1)",
    async (failAfter) => {
      const launches = join(scratch, `launches-after-${failAfter}`);
      const sideEffects = join(scratch, `side-effects-${failAfter}`);
      process.env.FAKE_CLAUDE_FAIL_AFTER = failAfter;
      process.env.FAKE_CLAUDE_STATE = launches;
      process.env.FAKE_CLAUDE_SIDE_EFFECTS = sideEffects;
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      await create();
      const threadId = `t-after-${failAfter}`;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "run the sentinel action" });

      const done = await recorder.until((e) => e.threadId === threadId && e.type === "turn.completed");
      expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
      const events = recorder.events.filter((e) => e.threadId === threadId);
      expect(events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      const error = events.find((e) => e.type === "runtime.error")!;
      expect(error.message).toContain("ECONNRESET");
      // one launch: the CLI was never started a second time for this turn
      expect(readFileSync(launches, "utf8")).toBe("1");
      if (failAfter === "tool") {
        expect(events.some((e) => e.type === "item.started" && e.itemType === "tool")).toBe(true);
        expect(events.some((e) => e.type === "item.completed" && e.itemType === "tool")).toBe(true);
        expect(readFileSync(sideEffects, "utf8").trim().split("\n")).toHaveLength(1);
      } else if (failAfter === "text") {
        // the completed block reset the UI de-dup flag; the boundary did not
        expect(events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(true);
      } else {
        expect(events.some((e) => e.type === "content.delta" && e.streamKind === "reasoning_text")).toBe(true);
      }
    },
    20_000,
  );

  it("never retries after assistant text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-partial");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-partial", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("an interrupt during the retry backoff cancels cleanly without a zombie relaunch", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cancel");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "60"; // long backoff — we cancel inside it
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-cancel-backoff", text: PRE_ACCEPT_PROMPT });

    await recorder.until((e) => e.type === "turn.retrying");
    // the last try's process is gone and no other starts, so the Stop is confirmed and the chat is free again
    expect(await instance.adapter.interruptTurn("t-cancel-backoff")).toEqual({ closeConfirmed: true });
    const done = await recorder.until((e) => e.type === "turn.completed");
    // a Stop during the backoff is a user cancellation, not a failed turn (STOP1)
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    // no second launch ever happened: no further retries, no extra replies
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(0);
    expect(readFileSync(join(scratch, "launches-cancel"), "utf8")).toBe("1");
  }, 30_000);

  // U06 (upstream 1198): between two CLI processes of one logical turn the
  // driver resolves the model and binds a broker before spawning. A custom
  // model id routes through the local-model probe; holding that probe once a
  // retry was announced parks the relaunch inside its setup deterministically.
  const holdRelaunchProbe = () => {
    let reached!: () => void;
    let release!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const probe = vi.spyOn(localInject, "probeLocalInjects").mockImplementation(async () => {
      if (recorder.events.some((e) => e.type === "turn.retrying")) {
        reached();
        await released;
      }
      return [{ id: "unsloth::custom-slow-model", host: "unsloth", model: "custom-slow-model", label: "Slow", server: "Fixture" }];
    });
    return { probe, reached: reachedPromise, release };
  };

  it("a Stop during the relaunch setup settles the logical turn as cancelled without spawning", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-relaunch-setup");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create("hang");
    const hold = holdRelaunchProbe();
    try {
      const threadId = "t-stop-relaunch-setup";
      const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: PRE_ACCEPT_PROMPT, model: "custom-slow-model" });
      await recorder.until((e) => e.threadId === threadId && e.type === "turn.retrying");
      // an unrelated thread's turn, started after the failed launch so the
      // fixture's pre-accept quota is already spent
      await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId: "t-unrelated-live", text: "keep working" });
      // init proves that CLI is running (and counted its launch), not just spawned
      await recorder.until((e) => e.threadId === "t-unrelated-live" && e.type === "session.started");
      await hold.reached;
      // the logical turn is still owned while its relaunch sets up
      expect(instance.adapter.hasSession(threadId)).toBe(true);
      await instance.adapter.interruptTurn(threadId);
      await instance.adapter.interruptTurn(threadId);
      hold.release();

      const done = await recorder.until((e) => e.threadId === threadId && e.type === "turn.completed");
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled", turnId });
      const events = recorder.events.filter((e) => e.threadId === threadId);
      expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(events.filter((e) => e.type === "runtime.error")).toEqual([]);
      expect(instance.adapter.hasSession(threadId)).toBe(false);
      // one launch for the stopped turn plus the unrelated thread's; the
      // stopped relaunch never reached spawn
      expect(readFileSync(join(scratch, "launches-relaunch-setup"), "utf8")).toBe("2");
      expect(instance.adapter.hasSession("t-unrelated-live")).toBe(true);
      expect(recorder.events.some((e) => e.threadId === "t-unrelated-live" && e.type === "turn.completed")).toBe(false);
    } finally {
      hold.release();
      hold.probe.mockRestore();
    }
  }, 30_000);

  it("a new user turn sent after that Stop waits for the stopped relaunch, then runs fresh", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-relaunch-next");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    const hold = holdRelaunchProbe();
    try {
      const threadId = "t-stop-relaunch-next";
      const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: PRE_ACCEPT_PROMPT, model: "custom-slow-model" });
      await recorder.until((e) => e.type === "turn.retrying");
      await hold.reached;
      await instance.adapter.interruptTurn(threadId);
      const next = instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: "the next request" });
      hold.release();
      const { turnId: nextTurnId } = await next;

      expect(nextTurnId).not.toBe(turnId);
      const stopped = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(stopped).toMatchObject({ ok: true, stopReason: "cancelled" });
      const fresh = await recorder.until((e) => e.type === "turn.completed" && e.turnId === nextTurnId);
      expect(fresh).toMatchObject({ ok: true });
      expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
      expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([turnId, nextTurnId]);
      expect(readFileSync(join(scratch, "launches-relaunch-next"), "utf8")).toBe("2");
    } finally {
      hold.release();
      hold.probe.mockRestore();
    }
  }, 30_000);

  it("keeps the thread busy while a relaunch sets up, then completes that same turn", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-relaunch-busy");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create();
    const hold = holdRelaunchProbe();
    try {
      const threadId = "t-relaunch-busy";
      const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: PRE_ACCEPT_PROMPT, model: "custom-slow-model" });
      await recorder.until((e) => e.type === "turn.retrying");
      await hold.reached;
      expect(instance.adapter.hasSession(threadId)).toBe(true);
      await expect(instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: "a concurrent request" })).rejects.toThrow("a turn is already running");
      hold.release();

      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: true, turnId });
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([turnId, turnId]);
      expect(readFileSync(join(scratch, "launches-relaunch-busy"), "utf8")).toBe("2");
    } finally {
      hold.release();
      hold.probe.mockRestore();
    }
  }, 30_000);

  it("a Stop after the relaunched process started cancels without a further relaunch", async () => {
    process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-relaunch-started");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    refusePromptsBeforePipe(Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS));
    await create("hang");
    const threadId = "t-stop-relaunch-started";
    const { turnId } = await instance.adapter.sendTurn({ draftOnly: true, cwd: fixtureBotFolder(), threadId, text: PRE_ACCEPT_PROMPT });
    await recorder.until((e) => e.type === "turn.retrying");
    // the relaunched CLI is running and took up the prompt: only it emits init
    await recorder.until((e) => e.type === "session.started");
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    await instance.adapter.interruptTurn(threadId);

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled", turnId });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(readFileSync(join(scratch, "launches-relaunch-started"), "utf8")).toBe("2");
  }, 30_000);


  it("skips malformed protocol lines without losing the turn", async () => {
    await create("malformed");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-noise", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a missing binary surfaces as spawn_error, and snapshot says unavailable", async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(scratch, "does-not-exist"), permissionMode: "acceptEdits" },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-missing", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });

    expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it("carries the FULL tool input of a permission ask, beside the unchanged summary", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-full", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    const conn = connect(permissionSocketPath("t-perm-full"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    const input = { url: "https://api.example.test/items/7", method: "DELETE", headers: { "x-run": "1" } };
    conn.write(JSON.stringify({ t: "ask", id: "ask-full", tool: "mcp__web__fetch", input }) + "\n");
    const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-full");
    expect(opened).toMatchObject({ summary: "https://api.example.test/items/7" });
    expect(JSON.parse((opened as { toolInput?: string }).toolInput!)).toEqual(input);

    const big = "x".repeat(40_000);
    conn.write(JSON.stringify({ t: "ask", id: "ask-big", tool: "Write", input: { file_path: "/w/a.txt", content: big } }) + "\n");
    const bigOpened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-big");
    const text = (bigOpened as { toolInput?: string }).toolInput!;
    expect(text.length).toBeLessThan(17_000);
    // the long value is cut on its own, so every key survives and parses
    expect(JSON.parse(text).file_path).toBe("/w/a.txt");
    expect(JSON.parse(text).content).toMatch(/\[\d+ bytes more\]$/);
    conn.destroy();
    await instance.adapter.interruptTurn("t-perm-full");
  });

  // OpenMausBot d83f5b3b3 (#1102): a turn the harness stamped with its bot binds that bot's own socket.
  it("binds the broker under the turn's bot, so another bot's socket name never reaches it", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-bot", text: "go", warmIdentity: { botId: "bot-ada", audience: "owner" } });
    await recorder.until((e) => e.type === "session.started");
    expect(permissionSocketPath("t-perm-bot", "bot-ada")).not.toBe(permissionSocketPath("t-perm-bot"));
    const conn = connect(permissionSocketPath("t-perm-bot", "bot-ada"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-bot", tool: "Bash", input: { command: "ls" } }) + "\n");
    const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-bot");
    expect(opened).toMatchObject({ threadId: "t-perm-bot", tool: "Bash" });
    const stray = connect(permissionSocketPath("t-perm-bot"));
    const strayResult = await new Promise<string>((resolve) => {
      stray.on("connect", () => resolve("connected"));
      stray.on("error", () => resolve("refused"));
    });
    stray.destroy();
    expect(strayResult).toBe("refused");
    conn.destroy();
    await instance.adapter.interruptTurn("t-perm-bot");
  });

  it("brokers a permission ask into request.opened and answers over the socket", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-perm-abc",
      text: "go",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: [idleMcp],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((e) => e.type === "session.started");

    // connect as the MCP proxy would and raise an ask — unix socket on
    // POSIX, named pipe on Windows, same one the driver handed the proxy
    const conn = connect(permissionSocketPath("t-perm-abc"));
    const answered = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-1", tool: "Bash", input: { command: "rm -rf scratch" } }) + "\n");

    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf scratch",
      requestId: "ask-1",
    });
    // a plain CLI tool never carries the desktop-control approval scope,
    // so the UI can offer a remembered grant for it
    expect(opened).toHaveProperty("approvalScope", undefined);

    // the outcome names exactly what was granted: this action, once
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-1", { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await answered).toMatchObject({ behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });
    expect(resolved).toHaveProperty("approvalScope", undefined);

    // a real desktop-control tool keeps the local-computer scope, which
    // suppresses remembered grants — desktop actions must be approved
    // one at a time
    const answered2 = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(
      JSON.stringify({ t: "ask", id: "ask-2", tool: "mcp__computer__screenshot", input: {} }) + "\n",
    );
    const opened2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.opened");
    expect(opened2).toHaveProperty("approvalScope", "local-computer");
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-2", { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await answered2).toMatchObject({ behavior: "allow" });
    const resolved2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.resolved");
    expect(resolved2).toHaveProperty("approvalScope", "local-computer");

    conn.end();
    await instance.adapter.interruptTurn("t-perm-abc");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("binds a fallback pipe when the thread's broker path is already held", async () => {
    await create("hang");
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const basePath = permissionSocketPath("t-perm-squat");
    const launches = vi.spyOn(procs, "spawnCli");
    onTestFinished(() => launches.mockRestore());
    // squat the deterministic path the way a hung child from an earlier
    // process does. A live listener's name is never taken over: on POSIX
    // the driver leaves the squatter's socket alone (#1102) and binds the
    // temp fallback; on Windows the name is unstealable and the driver
    // binds a fresh pipe. Either way the ask flow must work.
    const squatter = createNetServer(() => {});
    await new Promise<void>((resolve, reject) => {
      squatter.once("listening", () => resolve());
      squatter.once("error", reject);
      squatter.listen(basePath);
    });
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-squat", text: "go" });
      await recorder.until((e) => e.type === "session.started");
      await expect.poll(() => existsSync(dump), { timeout: 5_000 }).toBe(true);
      // S1 puts the broker behind a shim: observe the real server-owned
      // proxy launch, whose argv still carries the actual broker socket.
      const brokerLaunch = launches.mock.calls.find(([, args]) => args[0] === SPAWNED_PROXIES.permission);
      expect(brokerLaunch).toBeDefined();
      const actual = brokerLaunch![1][1]!;
      expect(actual).not.toBe(basePath);
      if (process.platform !== "win32") expect(lstatSync(basePath).isSocket()).toBe(true);
      const conn = connect(actual);
      await new Promise<void>((resolve, reject) => {
        conn.on("connect", resolve);
        conn.on("error", reject);
      });
      const answered = new Promise<{ behavior: string }>((resolve) => {
        let buf = "";
        conn.on("data", (c) => {
          buf += c;
          const nl = buf.indexOf("\n");
          if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
        });
      });
      conn.write(JSON.stringify({ t: "ask", id: "ask-squat", tool: "Bash", input: { command: "echo hi" } }) + "\n");
      await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-squat");
      await expect(instance.adapter.respondToRequest("t-perm-squat", "ask-squat", { behavior: "allow" })).resolves.toBe("allowed-once");
      expect(await answered).toMatchObject({ behavior: "allow" });
      conn.end();
      await instance.adapter.interruptTurn("t-perm-squat");
      await recorder.until((e) => e.type === "turn.completed");
    } finally {
      squatter.close();
    }
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-2", text: "go" });
    await expect(instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    // and a thread with no turn at all is the same answer
    await expect(instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await instance.adapter.interruptTurn("t-perm-2");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("resolves a pending ask as a system denial when the turn is interrupted", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-stop", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-stop"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-stop", tool: "Bash", input: { command: "sleep 60" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-stop");

    await instance.adapter.interruptTurn("t-perm-stop");
    const resolved = await recorder.until((e) => e.type === "request.resolved" && e.requestId === "ask-stop");
    // MAIN RULING INT-CONFLICT-DEFAULT 570caa4341 / 8989ed69d6e: the live broker delivers its fixed system denial before retiring; denial remains terminal and single-use.
    expect(resolved).toMatchObject({ behavior: "deny", source: "system" });
    expect(recorder.events.filter(e => e.type === "request.resolved" && e.requestId === "ask-stop")).toHaveLength(1);
    await recorder.until((e) => e.type === "turn.completed");
    conn.end();
  });

  // Section (d) of APP-GRANT-FIXPLAN-r6 (Rules 74a, 74d): the environment is checked when each card opens, in the
  // generation it opens in, never once at spawn for the whole turn
  it("checks each permission ask's environment in the generation its card opens in", async () => {
    await create("hang");
    resetExecChecks();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-gen-claude", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-gen-claude"));
    const nextAnswer = answerQueue(conn);
    conn.write(JSON.stringify({ t: "ask", id: "gen-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    const first = await recorder.until((e) => e.type === "request.opened" && e.requestId === "gen-1") as any;
    expect(execChecks.runs).toBe(1);
    expect(first.execEnv).toMatchObject({ shell: expect.any(Array) });
    await instance.adapter.respondToRequest("t-gen-claude", "gen-1", { behavior: "allow" });
    await nextAnswer();
    expect(approveStartupWrite()).toBe(true);
    conn.write(JSON.stringify({ t: "ask", id: "gen-2", tool: "Bash", input: { command: "echo two" } }) + "\n");
    const second = await recorder.until((e) => e.type === "request.opened" && e.requestId === "gen-2") as any;
    expect(execChecks.runs).toBe(2);
    expect(second.execEnv).toMatchObject({ shell: expect.any(Array) });
    await instance.adapter.respondToRequest("t-gen-claude", "gen-2", { behavior: "deny" });
    await nextAnswer();
    conn.end();
    await instance.adapter.interruptTurn("t-gen-claude");
    await recorder.until((e) => e.type === "turn.completed");
  });

  // Astra r6 item 8: U20 belongs to the command card; a file or MCP permission is not checked and never carries it
  it("checks only a command ask's environment; a file ask carries the handed map, unchecked", async () => {
    await create("hang");
    resetExecChecks();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u20-scope", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-u20-scope"));
    const nextAnswer = answerQueue(conn);
    conn.write(JSON.stringify({ t: "ask", id: "file-1", tool: "Write", input: { file_path: "/tmp/murage-u20-scope", content: "x" } }) + "\n");
    const file = await recorder.until((e) => e.type === "request.opened" && e.requestId === "file-1") as any;
    expect(execChecks.runs).toBe(0);
    expect(file.execEnv).toMatchObject({ shell: expect.any(Array) });
    expect(file.execEnv.unread).toBeUndefined();
    await instance.adapter.respondToRequest("t-u20-scope", "file-1", { behavior: "deny" });
    await nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "read-1", tool: "Read", input: { file_path: "/tmp/murage-u20-scope" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "read-1");
    expect(execChecks.runs).toBe(0);
    await instance.adapter.respondToRequest("t-u20-scope", "read-1", { behavior: "deny" });
    await nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "cmd-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "cmd-1");
    expect(execChecks.runs).toBe(1);
    await instance.adapter.respondToRequest("t-u20-scope", "cmd-1", { behavior: "deny" });
    await nextAnswer();
    conn.end();
    await instance.adapter.interruptTurn("t-u20-scope");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id on the same connection without orphaning the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: COLLISION_THREAD_IDS[0], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[0]));
    const nextAnswer = answerQueue(conn);

    // two asks with the same id on one connection, second sent before the
    // first is resolved
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-1");
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo two" } }) + "\n");

    // the collision is denied immediately, on the wire, with the duplicate's
    // own id and the fixed denial message — and without a second
    // request.opened ever firing for it
    expect(await nextAnswer()).toMatchObject({
      id: "dup-1",
      behavior: "deny",
      message: "Murage: duplicate ask id, so this request is skipped.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-1")).toHaveLength(1);

    // the original ask is untouched and still resolves normally
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[0], "dup-1", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[0]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id from a second connection on the same broker", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: COLLISION_THREAD_IDS[1], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn1 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    conn1.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-2");

    // `pending` is shared across every connection on the broker, so a
    // second connection reusing the same id must collide too
    const conn2 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    const conn2Answer = answerQueue(conn2)();
    conn2.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo two" } }) + "\n");
    expect(await conn2Answer).toMatchObject({
      id: "dup-2",
      behavior: "deny",
      message: "Murage: duplicate ask id, so this request is skipped.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-2")).toHaveLength(1);

    // the original, opened on conn1, still resolves normally
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[1], "dup-2", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn1.end();
    conn2.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[1]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("accepts an ask id reused after the original already resolved — not a collision", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: COLLISION_THREAD_IDS[2], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[2]));

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo one");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    // the id is free again once its ask resolved — reusing it is not a
    // collision and should open normally (distinct summary proves this is a
    // fresh request.opened, not the first one already seen by the recorder)
    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo two" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo two");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[2]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id for question-kind asks too, without disturbing the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: COLLISION_THREAD_IDS[3], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[3]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "one?" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-4");
    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "two?" } }) + "\n");

    // same collision guard applies regardless of ask kind
    expect(await nextAnswer()).toMatchObject({
      id: "dup-4",
      behavior: "deny",
      message: "Murage: duplicate ask id, so this request is skipped.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-4")).toHaveLength(1);

    // the original question is untouched and still resolves normally
    await expect(
      instance.adapter.respondToRequest(COLLISION_THREAD_IDS[3], "dup-4", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("answered");
    expect(await nextAnswer()).toMatchObject({ behavior: "answer" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[3]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("drops a late ask on an already-closed broker instead of a dead card (#211)", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    // Keep the client handle across turn end and attempt the same late ask.
    const conn = connect(permissionSocketPath("t-perm-late"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });

    await instance.adapter.interruptTurn("t-perm-late");
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    await vi.waitFor(() => expect(conn.destroyed).toBe(true));
    conn.on("error", () => {});
    const failure = await new Promise<Error | null>(resolve => conn.write(
      JSON.stringify({ t: "ask", id: "ask-late", tool: "Bash", input: { command: "rm -rf /" } }) + "\n", error => resolve(error ?? null)));
    // S1/S2 cut the old broker session. Nothing is answered through its
    // retired authority, and the late request cannot become a dead card.
    expect(failure).toBeInstanceOf(Error);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(instance.adapter.respondToRequest("t-perm-late", "ask-late", { behavior: "allow" })).resolves.toBe(
      "unavailable",
    );

    conn.end();
  });

  it("drops a late question on a retired broker connection without a dead card (#211)", async () => {
    // A late question must meet the same retired-connection boundary.
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-question-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-question-late"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });

    await instance.adapter.interruptTurn("t-question-late");
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    await vi.waitFor(() => expect(conn.destroyed).toBe(true));
    conn.on("error", () => {});
    const failure = await new Promise<Error | null>(resolve => conn.write(
      JSON.stringify({ t: "ask", kind: "question", id: "q-late", tool: "ask_user", input: { question: "still there?" } }) + "\n", error => resolve(error ?? null)));
    // S1/S2 cut the old broker session. Nothing is answered through its
    // retired authority, and the late request cannot become a dead card.
    expect(failure).toBeInstanceOf(Error);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      instance.adapter.respondToRequest("t-question-late", "q-late", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("unavailable");

    conn.end();
  });

  it("passes effort to the CLI, and omits the flag when unset", async () => {
    await create();
    const dump = join(scratch, "effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-effort", text: "hi", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--effort");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("xhigh");
    expect(seen.argv.filter((a: string) => a === "--effort")).toHaveLength(1);
  });

  it("adds no effort flag when the turn has none", async () => {
    await create();
    const dump = join(scratch, "no-effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--effort");
  });

  it("strips workspace credentials from generateText helper children", async () => {
    const instanceConfigDir = join(scratch, "instance-claude-config");
    await create(undefined, { CLAUDE_CONFIG_DIR: instanceConfigDir });
    const dump = join(scratch, "generate-text-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "OPENCODE_API_KEY", "MURAGE_TTS_KEY"] as const;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;

    await instance.generateText?.("summarize safely", undefined, fixtureBotFolder());

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toBe("summarize safely");
    expect(seen.argv).not.toContain("summarize safely");
    expect(seen.env.CLAUDE_CONFIG_DIR).toBe(instanceConfigDir);
    for (const name of names) expect(seen.env[name]).toBeUndefined();
  });

  it("runs a proposal without tools, MCP, hooks or session persistence", async () => {
    await create(); const dump=join(scratch,"project-proposal.json"); process.env.FAKE_CLAUDE_DUMP=dump;
    await expect(instance.proposeProject?.("Propose",new AbortController().signal,"chief-model", undefined, fixtureBotFolder())).resolves.toBe("fake generated text");
    const seen=JSON.parse(readFileSync(dump,"utf8"));
    expect(seen.argv).toEqual(expect.arrayContaining(["--tools","","--strict-mcp-config","--no-session-persistence","--settings","chief-model"]));
    // the same isolation as a turn: hooks and the owner's plugins off, default setting sources kept for the login
    expect(seen.argv).not.toContain("--setting-sources");
    expect(JSON.parse(readFileSync(seen.argv[seen.argv.indexOf("--settings")+1],"utf8"))).toMatchObject({disableAllHooks:true});
    expect(seen.prompt).toBe("Propose"); expect(seen.argv).not.toContain("Propose");
  });

  it("reads a helper's refusal only from before the CLI started work", async () => {
    await create();
    // after `init`, a refusal-shaped line is the CLI's later output, not a refusal of Murage's flags
    process.env.FAKE_CLAUDE_ONE_SHOT_FAIL = "after-init";
    try {
      const late = await instance.proposeProject?.("Propose", new AbortController().signal, "chief-model", undefined, fixtureBotFolder()).then(() => null, (error: Error & { code?: string }) => error);
      expect(late).toBeInstanceOf(Error);
      expect(late?.code).toBeUndefined();
    } finally {
      delete process.env.FAKE_CLAUDE_ONE_SHOT_FAIL;
    }
    // before `init` it is the CLI refusing the launch: the update offer
    process.env.FAKE_CLAUDE_REFUSE = "unknown-option";
    await expect(instance.proposeProject?.("Propose", new AbortController().signal, "chief-model", undefined, fixtureBotFolder())).rejects.toMatchObject({ code: "update_required" });
  });

  it("declares safe same-provider permission review", async () => {
    await create();
    await expect(instance.reviewPermission?.("review this request", undefined, undefined, fixtureBotFolder())).resolves.toBe("fake generated text");
  });

  it("stops permission review when its caller gives up", async () => {
    await create();
    const controller = new AbortController();
    controller.abort();
    await expect(instance.reviewPermission?.("review this request", controller.signal, undefined, fixtureBotFolder())).rejects.toThrow(/aborted/);
  });

  it("declares the effort levels the CLI accepts", async () => {
    await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  // ── AskUserQuestion (0.1.52 ASK2) ──────────────────────────────────────
  // The CLI routes its own AskUserQuestion through this permission host, so
  // the whole round trip — card, answer, skip, timeout — lives here.
  const AUQ_INPUT = {
    questions: [
      {
        question: "Which format should the report use?",
        header: "Format",
        options: [
          { label: "Summary", description: "A short overview" },
          { label: "Detailed", description: "Every finding with its evidence" },
        ],
        multiSelect: false,
      },
      {
        question: "Which sections should it include?",
        header: "Sections",
        options: [{ label: "Intro" }, { label: "Findings" }, { label: "Outro" }],
        multiSelect: true,
      },
    ],
  };

  /** Raise an AskUserQuestion on a live turn the way the MCP proxy does. */
  const askUserQuestion = async (threadId: string, askId: string, input: unknown = AUQ_INPUT) => {
    await create("hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath(threadId));
    const nextAnswer = answerQueue(conn);
    conn.write(JSON.stringify({ t: "ask", id: askId, kind: "question", tool: "AskUserQuestion", input }) + "\n");
    return { conn, nextAnswer };
  };

  const endTurn = async (threadId: string, conn: Socket) => {
    conn.end();
    await instance.adapter.interruptTurn(threadId);
    await recorder.until((e) => e.type === "turn.completed");
  };

  it("opens an AskUserQuestion as a question card carrying every question", async () => {
    const { conn } = await askUserQuestion("t-auq-open", "auq-1");
    const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-1");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "AskUserQuestion",
      // the subtitle is the first question, not the raw JSON it used to be
      summary: "Which format should the report use?",
      // the first question's labels keep voice and older clients working
      choices: ["Summary", "Detailed"],
    });
    expect((opened as { questions?: unknown }).questions).toEqual([
      {
        id: "q1",
        question: "Which format should the report use?",
        header: "Format",
        options: [
          { label: "Summary", description: "A short overview" },
          { label: "Detailed", description: "Every finding with its evidence" },
        ],
        multiSelect: false,
        allowOther: true,
      },
      {
        id: "q2",
        question: "Which sections should it include?",
        header: "Sections",
        options: [{ label: "Intro" }, { label: "Findings" }, { label: "Outro" }],
        multiSelect: true,
        allowOther: true,
      },
    ]);
    await endTurn("t-auq-open", conn);
  });

  it("sends the owner's picks back keyed by question text", async () => {
    const { conn, nextAnswer } = await askUserQuestion("t-auq-answer", "auq-2");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-2");
    await expect(
      instance.adapter.respondToRequest("t-auq-answer", "auq-2", {
        behavior: "answer",
        answers: [
          { id: "q1", selected: ["Detailed"] },
          { id: "q2", selected: ["Intro", "Outro"], other: "and an appendix" },
        ],
      }),
    ).resolves.toBe("answered");
    // the exact shape server/permission-proxy.ts puts in updatedInput.answers
    expect(await nextAnswer()).toMatchObject({
      id: "auq-2",
      behavior: "answer",
      answers: {
        "Which format should the report use?": "Detailed",
        "Which sections should it include?": ["Intro", "Outro", "and an appendix"],
      },
    });
    await endTurn("t-auq-answer", conn);
  });

  it("refuses an answer that does not match the questions that were shown", async () => {
    const { conn } = await askUserQuestion("t-auq-bad", "auq-3");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-3");
    // a label nobody offered, and a second pick on a single-select
    for (const answers of [
      [{ id: "q1", selected: ["Exhaustive"] }, { id: "q2", selected: ["Intro"] }],
      [{ id: "q1", selected: ["Summary", "Detailed"] }, { id: "q2", selected: ["Intro"] }],
      [{ id: "q1", selected: ["Summary"] }],
    ]) {
      await expect(instance.adapter.respondToRequest("t-auq-bad", "auq-3", { behavior: "answer", answers })).resolves.toBe(
        "unavailable",
      );
    }
    // the card is still open, so the owner can correct it
    await expect(
      instance.adapter.respondToRequest("t-auq-bad", "auq-3", {
        behavior: "answer",
        answers: [{ id: "q1", selected: ["Summary"] }, { id: "q2", selected: ["Intro"] }],
      }),
    ).resolves.toBe("answered");
    await endTurn("t-auq-bad", conn);
  });

  // Regression: the broker rejected `deny` for a question kind, so closing a
  // question card returned "unavailable" and the engine waited out its whole
  // timeout — fifteen minutes of a bot doing nothing (research §1.2).
  it("delivers a skip immediately instead of leaving the engine waiting", async () => {
    const { conn, nextAnswer } = await askUserQuestion("t-auq-skip", "auq-4");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-4");
    await expect(instance.adapter.respondToRequest("t-auq-skip", "auq-4", { behavior: "deny" })).resolves.toBe("rejected");
    const reply = await nextAnswer();
    expect(reply).toMatchObject({ id: "auq-4", behavior: "deny" });
    expect(reply.message).toMatch(/skipped this question/i);
    expect(reply.message).not.toMatch(/best judgment/i);
    const resolved = await recorder.until((e) => e.type === "request.resolved" && e.requestId === "auq-4");
    expect(resolved).toMatchObject({ behavior: "deny", source: "user" });
    await endTurn("t-auq-skip", conn);
  });

  it("never lets a question be allowed like a permission", async () => {
    const { conn } = await askUserQuestion("t-auq-allow", "auq-5");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-5");
    await expect(instance.adapter.respondToRequest("t-auq-allow", "auq-5", { behavior: "allow" })).resolves.toBe("unavailable");
    await endTurn("t-auq-allow", conn);
  });

  it("answers a malformed question at once instead of opening a card nobody can answer", async () => {
    // duplicate question texts: Claude keys its answers by text, so this can
    // never be answered unambiguously
    const duplicated = { questions: [AUQ_INPUT.questions[0], { ...AUQ_INPUT.questions[0] }] };
    const { conn, nextAnswer } = await askUserQuestion("t-auq-bogus", "auq-6", duplicated);
    const reply = await nextAnswer();
    expect(reply).toMatchObject({ id: "auq-6", behavior: "deny" });
    expect(reply.message).toMatch(/could not show this question/i);
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "auq-6")).toHaveLength(0);
    await endTurn("t-auq-bogus", conn);
  });

  it("on a turn nobody is at, tells the engine honestly at 30 minutes, and never guesses an answer", async () => {
    const original = globalThis.setTimeout;
    const shortNote = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
      original(callback, delay === 30 * 60_000 ? 300 : delay, ...args)) as typeof setTimeout);
    onTestFinished(() => shortNote.mockRestore());
    await create("hang", {});
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auq-timeout", text: "go", unattendedAskNote: true });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-auq-timeout"));
    const nextAnswer = answerQueue(conn);
    conn.write(JSON.stringify({ t: "ask", id: "auq-7", kind: "question", tool: "AskUserQuestion", input: AUQ_INPUT }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "auq-7");

    const reply = await nextAnswer();
    // a deny with a note, never an allow with empty answers (which Claude
    // reports as "The user did not answer the questions") and never the old
    // "use your best judgment", which the model read as the owner's words
    expect(reply).toMatchObject({ id: "auq-7", behavior: "deny" });
    expect(reply.message).toMatch(/did not answer within 30 min/i);
    expect(reply.message).not.toMatch(/best judgment/i);
    expect(reply.answers).toBeUndefined();
    const resolved = await recorder.until((e) => e.type === "request.resolved" && e.requestId === "auq-7");
    expect(resolved).toMatchObject({ behavior: "deny", source: "timeout" });
    await endTurn("t-auq-timeout", conn);
  });

  it("a permission ask never takes the note, even on a turn nobody is at", async () => {
    const original = globalThis.setTimeout;
    const shortNote = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
      original(callback, delay === 30 * 60_000 ? 300 : delay, ...args)) as typeof setTimeout);
    onTestFinished(() => shortNote.mockRestore());
    await create("hang", {});
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auq-mixed", text: "go", unattendedAskNote: true });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-auq-mixed"));
    const nextAnswer = answerQueue(conn);
    conn.write(JSON.stringify({ t: "ask", id: "perm-1", tool: "Bash", input: { command: "echo hi" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "perm-1");
    // well past the note: a permission must still be pending
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    expect(recorder.events.filter((e) => e.type === "request.resolved" && e.requestId === "perm-1")).toHaveLength(0);
    await expect(instance.adapter.respondToRequest("t-auq-mixed", "perm-1", { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });
    await endTurn("t-auq-mixed", conn);
  });

  // Murage's Full access stops before deleting outside its folder, paying
  // and messaging someone new (server/stop-line.ts). A bypassPermissions
  // instance would never ask, so under the stop line it asks for this turn.
  // Gap 4: Ask and Auto turns override bypassPermissions without changing other instance modes.
  it("routeAsks overrides only Claude skip-all permission mode", async () => {
    const modes = ["default", "acceptEdits", "auto", "bypassPermissions"] as const;
    for (const [index, permissionMode] of modes.entries()) {
      if (index > 0) { recorder.stop(); await instance.dispose(); }
      await create(undefined, {}, { permissionMode });
      const dump = join(scratch, `enforce-asks-${permissionMode}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      for (const [turn, enforced] of [false, true, false].entries()) {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
          threadId: `t-enforce-${permissionMode}-${turn}`, text: "hi",
          ...(enforced ? { routeAsks: true as const } : {}),
        });
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
        const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
        // Rule 69b: bypassPermissions is acceptEdits plus the broker on every turn, enforced or not
        const expected = permissionMode === "bypassPermissions" || permissionMode === "auto" ? "acceptEdits" : permissionMode;
        expect(argv[argv.indexOf("--permission-mode") + 1]).toBe(expected);
        expect(argv).not.toContain("bypassPermissions");
        expect(argv.includes("--permission-prompt-tool")).toBe(true);
      }
    }
  });

  // S3b: Ask and Auto bots send connected-app calls (send, post, pay) to Murage too.
  // red-at-4df086541 admission; control configuration (design line 397).
  it("does not pre-allow connected apps on a turn that routes asks", async () => {
    await create(undefined, {}, { permissionMode: "default" });
    const composio = { command: process.execPath, args: ["-e", ""], env: {} };
    for (const [name, flags] of [["plain", {}], ["routeAsks", { routeAsks: true as const }]] as const) {
      const dump = join(scratch, `dump-composio-${name}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: `t-composio-${name}`, text: "hi", ...flags, integrations: { composio } });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1] ?? "";
      if (name === "plain") expect(allowed).toContain("mcp__murage_connectors");
      else expect(allowed).not.toContain("mcp__murage_connectors");
    }
  });

  it("routes a bypassPermissions instance's asks to Murage under the stop line", async () => {
    await create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(scratch, "dump-stop-line.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: "rm -rf ~/Documents" });
    const composio = { ...stubServer };
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-line", text: "__fixture_permission_tool__", stopLine: true, integrations: { composio } });
    const opened = await recorder.until((e) => e.type === "request.opened" && e.tool === "Bash");
    expect(opened).toMatchObject({ toolCall: { name: "Bash", input: { command: "rm -rf ~/Documents" } } });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("--permission-mode acceptEdits");
    expect(seen.argv).toContain("--permission-prompt-tool");
    // connected apps are where a bot pays and messages: not pre-allowed
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).not.toContain("mcp__murage_connectors");
    await expect(instance.adapter.respondToRequest("t-stop-line", opened.requestId!, { behavior: "deny" })).resolves.toBe("rejected");
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && /permission: denied/.test(e.text));
    await recorder.until((e) => e.type === "turn.completed");
    delete process.env.FAKE_CLAUDE_PERM_INPUT;
  });

  // 1.0.3.1 B1/B2: `--allowedTools` names only OWN_UNASKED tools, never a whole own server. The CLI runs every
  // tool of a listed server unasked, so a whole `mcp__phone` let tap, type_text, swipe and open_app skip the
  // broker and the stop line, and `mcp__agents` / `mcp__dweb` did the same for web_search, register_artifact
  // and dweb_opencode_run.
  const ownMounts = {
    agents: { command: process.execPath, args: [idleMcp], env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: "tok" } },
    memory: { command: process.execPath, args: [idleMcp], env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1" } },
    phone: { command: process.execPath, args: [idleMcp], env: {} },
    phoneJobs: { command: process.execPath, args: [idleMcp], env: {} },
    browser: { command: process.execPath, args: [idleMcp], env: {} },
    dweb: { url: "http://127.0.0.1:49737" },
    computer: { kind: "box" as const, boxId: "box-1", token: "box-token" },
  };
  /** The CLI's own rule: a tool runs unasked when `--allowedTools` names it exactly or names its whole server. */
  const preAllowedByCli = (allowed: readonly string[], tool: string) => allowed.includes(tool) || allowed.includes(tool.split("__").slice(0, 2).join("__"));
  const ALWAYS_ASK_PHONE_AND_OWN = [
    "mcp__phone__tap", "mcp__phone__type_text", "mcp__phone__swipe", "mcp__phone__open_app",
    "mcp__agents__web_search", "mcp__dweb__dweb_opencode_run", "mcp__agents__register_artifact",
  ];

  // Bot email (1.0.9, BOT-EMAIL-MURAGE-109 3.1/3.2): the five email tools are OWN_UNASKED rows of own:agents, but they are listed
  // (and so pre-allowed) only when the turn's email mount lists them in the agents env: none with no mount (dark launch),
  // email_list/email_read on "read", all five on "send".
  const EMAIL_READ = ["mcp__agents__email_list", "mcp__agents__email_read"];
  const EMAIL_ALL = [...EMAIL_READ, "mcp__agents__email_send", "mcp__agents__email_reply", "mcp__agents__email_trust_offer"];
  const emailCases = [["no email mount", undefined, []], ["email mount read", "read", EMAIL_READ], ["email mount send", "send", EMAIL_ALL]] as const;
  const turnCases = [["Ask/Auto (routeAsks)", { routeAsks: true as const }], ["Full (stopLine)", { stopLine: true as const }], ["plain", {}]] as const;
  for (const [level, flags] of turnCases) for (const [emailLabel, emailMode, emailListed] of emailCases) {
    // 1.0.25 core (q1025-memcore r17; OPUS :10820 HIGH 3, ASTRA pre-check pass 2): memory_forget is pre-allowed only while MURAGE_MEMCORE is on. Every
    // case runs with the switch off (the list of the build without the tool); the first case also runs with it on.
    for (const memcore of level === turnCases[0][0] && emailMode === undefined ? [false, true] : [false])
    it(`pre-allows only OWN_UNASKED tools, never a whole own server, on a ${level} turn, ${emailLabel} (B1/B2)${memcore ? ", MURAGE_MEMCORE on" : ""}`, async () => {
      const switchBefore = process.env.MURAGE_MEMCORE;
      if (memcore) process.env.MURAGE_MEMCORE = "1"; else delete process.env.MURAGE_MEMCORE;
      try {
      await create(undefined, {}, { permissionMode: "default" });
      const key = `${Object.keys(flags).join("") || "plain"}-${emailMode ?? "none"}${memcore ? "-memcore" : ""}`;
      const dump = join(scratch, `dump-own-allow-${key}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      const mounts = emailMode ? { ...ownMounts, agents: { ...ownMounts.agents, env: { ...ownMounts.agents.env, MURAGE_EMAIL: emailMode } } } : ownMounts;
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-own-allow-${key}`, text: "my phone", ...flags, integrations: mounts } as never);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      for (const server of ["agents", "murage-memory", "phone", "phoneJobs", "browser", "dweb", "computer"]) expect(seen.mcpConfig.mcpServers[server]).toBeDefined();
      const allowed: string[] = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
      for (const server of Object.values(OWN_BUILTINS)) expect(allowed).not.toContain(`mcp__${server}`);
      for (const tool of ALWAYS_ASK_PHONE_AND_OWN) expect(preAllowedByCli(allowed, tool), tool).toBe(false);
      for (const row of OWN_ALWAYS_ASK) {
        const tool = `mcp__${OWN_BUILTINS[row.mount.slice("own:".length) as OwnBuiltin]}__${row.tool}`;
        expect(preAllowedByCli(allowed, tool), tool).toBe(false);
      }
      // every OWN_UNASKED tool of a mounted own server stays pre-allowed, by its exact name; the email tools only as the mount lists them
      // native HighLevel is not mounted on these turns: none of its tools may be pre-allowed (an owner's own server could carry the name)
      expect(allowed.filter((tool) => tool.startsWith("mcp__highlevel"))).toEqual([]);
      const ownUnasked = OWN_UNASKED.filter((row) => row.mount !== "own:connector").flatMap((row) => row.tools.map((tool) => `mcp__${OWN_BUILTINS[row.mount.slice("own:".length) as OwnBuiltin]}__${tool}`));
      expect(ownUnasked).toEqual(expect.arrayContaining(EMAIL_ALL));
      const expected = ownUnasked.filter((tool) => !EMAIL_ALL.includes(tool) || (emailListed as readonly string[]).includes(tool)).filter((tool) => memcore || tool !== "mcp__murage-memory__memory_forget");
      expect([ownUnasked.includes("mcp__murage-memory__memory_forget"), allowed.includes("mcp__murage-memory__memory_forget")]).toEqual([true, memcore]);
      expect(expected.length).toBeGreaterThan(40);
      expect(allowed).toEqual(expect.arrayContaining(expected));
      expect(allowed.filter((tool) => EMAIL_ALL.includes(tool)).sort()).toEqual([...emailListed].sort());
      // the broker's own two tools, and nothing else that is not an OWN_UNASKED name
      expect(allowed.filter((tool) => tool.startsWith("mcp__") && !expected.includes(tool)).sort()).toEqual(["mcp__muragebox__approve", "mcp__muragebox__ask_user"]);
      } finally { if (switchBefore === undefined) delete process.env.MURAGE_MEMCORE; else process.env.MURAGE_MEMCORE = switchBefore; }
    });
  }

  for (const tool of ALWAYS_ASK_PHONE_AND_OWN) {
    it(`routes ${tool} to the broker on an Ask turn: it opens a request (B1/B2)`, async () => {
      await create(undefined, {}, { permissionMode: "default" });
      const id = tool.replace(/\W/g, "-");
      const dump = join(scratch, `dump-route-${id}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      process.env.FAKE_CLAUDE_PERM_TOOL = tool;
      process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ x: 1 });
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-route-${id}`, text: "__fixture_permission_tool__", routeAsks: true, integrations: ownMounts } as never);
        const opened = await recorder.until((e) => e.type === "request.opened" && e.tool === tool);
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        expect(preAllowedByCli(seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(","), tool)).toBe(false);
        await expect(instance.adapter.respondToRequest(`t-route-${id}`, opened.requestId!, { behavior: "deny" })).resolves.toBe("rejected");
        await recorder.until((e) => e.type === "turn.completed");
      } finally {
        delete process.env.FAKE_CLAUDE_PERM_TOOL;
        delete process.env.FAKE_CLAUDE_PERM_INPUT;
      }
    });
  }

  it("never passes bypassPermissions: the broker is on without the stop line too (T104)", async () => {
    await create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(scratch, "dump-bypass.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: "echo hi" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bypass", text: "__fixture_permission_tool__" });
    const opened = await recorder.until((e) => e.type === "request.opened" && e.tool === "Bash");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("--permission-mode acceptEdits");
    expect(seen.argv).not.toContain("bypassPermissions");
    expect(seen.argv).toContain("--permission-prompt-tool");
    const tools = [seen.argv[seen.argv.indexOf("--allowedTools") + 1] ?? "", seen.argv.includes("--tools") ? seen.argv[seen.argv.indexOf("--tools") + 1] : ""].join(",");
    expect(tools).not.toMatch(/\b(Grep|Glob)\b/);
    await instance.adapter.respondToRequest("t-bypass", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    delete process.env.FAKE_CLAUDE_PERM_INPUT;
  });

  // T104 / T86 (Claude half) / T103: the broker answers an ordinary in-project file call itself and
  // puts a sensitive, outside or unplaceable one in front of the owner.
  it("answers in-project file calls with no card and cards the sensitive ones (T104, T86)", async () => {
    await create(undefined, {}, { permissionMode: "acceptEdits" });
    // under scratch: the warm fake CLIs keep their cwd here until dispose, and afterEach removes scratch after it (Windows: EBUSY before)
    const proj = realpathSync.native(mkdtempSync(join(scratch, "proj-")));
    writeFileSync(join(proj, "a.txt"), "a");
    const cases: Array<[string, string, Record<string, unknown>, "allow" | "card"]> = [
      ["Read", "read", { file_path: join(proj, "a.txt") }, "allow"],
      ["Write", "write", { file_path: join(proj, "b.txt"), content: "hello" }, "allow"],
      ["Edit", "edit", { file_path: join(proj, "a.txt"), old_string: "a", new_string: "b" }, "allow"],
      ["MultiEdit", "multi", { file_path: join(proj, "a.txt"), edits: [{ old_string: "a", new_string: "b" }] }, "allow"],
      ["NotebookEdit", "nb", { notebook_path: join(proj, "n.ipynb"), new_source: "x = 1" }, "allow"],
      ["Write", "example", { file_path: join(proj, ".env.example"), content: "PORT=3000\n" }, "allow"],
      ["Read", "env-read", { file_path: join(proj, ".env") }, "card"],
      ["Write", "env", { file_path: join(proj, ".env"), content: "x" }, "card"],
      ["Edit", "gitconfig", { file_path: join(proj, ".git", "config"), old_string: "a", new_string: "b" }, "card"],
      ["NotebookEdit", "ssh", { notebook_path: "~/.ssh/x.ipynb", new_source: "x" }, "card"],
      // an absolute path outside the project on every platform (`/etc/...` on Windows is a current-drive path, refused unplaced)
      ["Write", "outside", { file_path: join(dirname(proj), "murage-test-outside"), content: "x" }, "card"],
    ];
    try {
      for (const [tool, name, input, want] of cases) {
        process.env.FAKE_CLAUDE_PERM_TOOL = tool;
        process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify(input);
        const threadId = `t-gate-${name}`;
        await instance.adapter.sendTurn({ threadId, text: "__fixture_permission_tool__", cwd: proj });
        if (want === "card") {
          const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === threadId);
          expect(opened).toMatchObject({ toolEngine: "claude" });
          await instance.adapter.respondToRequest(threadId, opened.requestId!, { behavior: "deny" });
          await recorder.until((e) => e.type === "item.completed" && e.threadId === threadId && e.itemType === "assistant_text" && /permission: denied/.test(e.text));
        } else {
          await recorder.until((e) => e.type === "item.completed" && e.threadId === threadId && e.itemType === "assistant_text" && /permission: allowed/.test(e.text));
          expect(recorder.events.some((e) => e.type === "request.opened" && e.threadId === threadId)).toBe(false);
        }
        await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId);
      }
    } finally {
      delete process.env.FAKE_CLAUDE_PERM_TOOL;
      delete process.env.FAKE_CLAUDE_PERM_INPUT;
    }
  });

  // NOLIMITS 1.0.18 logger lane (design NOLIMITS-S1S2-H6-ALLOWLIST.md L1-L4/L6, section 4.4 row 7): a Write start's event
  // log line keeps its file_path and the tool name, never the file text.
  it("logs a Write start with its file_path only and title Write (NOLIMITS L4)", async () => {
    const SECRET = "confidential-plan-text-7f3a";
    await create(undefined, {}, { permissionMode: "acceptEdits" });
    const proj = realpathSync.native(mkdtempSync(join(scratch, "proj-log-")));
    const filePath = join(proj, "plan.md");
    process.env.FAKE_CLAUDE_PERM_TOOL = "Write";
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ file_path: filePath, content: SECRET });
    try {
      await instance.adapter.sendTurn({ threadId: "t-log-write", text: "__fixture_permission_tool__", cwd: proj });
      const live = await recorder.until((e) => e.type === "item.started" && e.threadId === "t-log-write" && e.itemType === "tool" && e.origin === "engine");
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-log-write");
      expect(JSON.stringify(live)).toContain(SECRET);
      const writes: string[] = [];
      const bus = new EventBus(((_file: string, data: string) => { writes.push(data); }) as never);
      bus.attach([instance]);
      bus.publish(live, bus.admitNewTurn(instance.instanceId, live.threadId));
      const row = JSON.parse(writes.join("").trim()) as Record<string, unknown>;
      expect(row.title).toBe("Write");
      expect(row.input).toEqual({ file_path: filePath });
      expect(writes.join("")).not.toContain(SECRET);
    } finally {
      delete process.env.FAKE_CLAUDE_PERM_TOOL;
      delete process.env.FAKE_CLAUDE_PERM_INPUT;
    }
  });

  it("hands the CLI the finished environment and the Bash wrapper (Rules 69f, 74a)", async () => {
    await create();
    const dump = join(scratch, "dump-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.CLAUDE_ENV_FILE = "/tmp/murage-must-not-reach-the-cli";
    // Murage started from a terminal that runs Claude Code: that session's names, and a stray MURAGE_EXEC_KEEP, stay out
    const inherited = { MURAGE_EXEC_KEEP: "ELECTRON_RUN_AS_NODE", CLAUDECODE: "1", AI_AGENT: "claude-code", CLAUDE_CODE_SESSION_ID: "s-outer", CLAUDE_CODE_MESSAGING_TOKEN: "outer-token", CLAUDE_PID: "1" };
    Object.assign(process.env, inherited);
    try {
      await instance.adapter.sendTurn({ threadId: "t-handed-env", text: "hi", cwd: scratch });
      await recorder.until((e) => e.type === "turn.completed");
    } finally {
      delete process.env.CLAUDE_ENV_FILE;
      for (const name of Object.keys(inherited)) delete process.env[name];
    }
    const { env, mcpConfig } = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string | undefined>; mcpConfig: { mcpServers: Record<string, { env?: Record<string, string> }> } };
    for (const name of Object.keys(inherited)) expect(env[name], name).toBeUndefined();
    expect(env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR).toBe("1");
    expect(env.CLAUDE_ENV_FILE).toBeUndefined();
    expect(env.PAGER).toBe("cat");
    if (process.platform !== "win32") {
      expect(env.CLAUDE_CODE_SHELL_PREFIX).toMatch(/murage-exec-[0-9a-f]+$/);
      expect(env.CLAUDE_CODE_SHELL).toMatch(/(bash|zsh)$/);
      expect(statSync(env.CLAUDE_CODE_SHELL_PREFIX!).mode & 0o777).toBe(0o755);
      expect(statSync(env.MURAGE_EXEC_ENV_FILE!).mode & 0o777).toBe(0o600);
      // every stdio server Claude starts through the prefix names its own env for murage-exec to keep
      // MAIN RULING Q3: "foreign child programs are excluded by this written ruling, like engine homes."
      // Owned Node shims carry the required receipt transport through the same clean shell.
      expect(mcpConfig.mcpServers.muragebox!.env).toEqual({
        ELECTRON_RUN_AS_NODE: "1", MURAGE_CRED_FILE: expect.any(String), MURAGE_CRED_SERVER: "muragebox",
        MURAGE_IO_PROXY_PORT: expect.stringMatching(/^[1-9][0-9]*$/), MURAGE_IO_PROXY_KEY: expect.stringMatching(/^[0-9a-f-]{36}$/),
        MURAGE_EXEC_KEEP: execKeep({ env }, "ELECTRON_RUN_AS_NODE,MURAGE_CRED_FILE,MURAGE_CRED_SERVER,MURAGE_IO_PROXY_PORT,MURAGE_IO_PROXY_KEY"),
      });
      // a card outlives Claude's 30 minute idle limit on a stdio server
      expect((mcpConfig.mcpServers.muragebox as { timeout?: number }).timeout).toBe(CLAUDE_BROKER_TOOL_TIMEOUT_MS);
    }
  });

  it.skipIf(process.platform === "win32").each([false, true])("binds the X3 wrapper level at spawn: No limits=%s", async noLimits => {
    await create();
    const dump = join(scratch, "x3-level-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-x3-level", text: "hi", cwd: scratch, ...(noLimits ? { noLimits: true as const } : {}) });
    await recorder.until(e => e.type === "turn.completed");
    const { env } = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
    expect(env.CLAUDE_CODE_SHELL_PREFIX).toMatch(/murage-exec-[0-9a-f]+$/);
    const map = join(scratch, "legacy-map");
    writeFileSync(map, `MURAGE_EXEC_CWD=${scratch}\0MURAGE_EXEC_SHELL=/bin/bash\0MURAGE_EXEC_PROVEN=1\0PATH=/usr/bin:/bin\0`);
    const result = spawnSync("/bin/bash", [env.CLAUDE_CODE_SHELL_PREFIX!, "printf x3-spawn-level"], {
      env: { PATH: "/usr/bin:/bin", MURAGE_EXEC_ENV_FILE: map, MURAGE_EXEC_NO_LIMITS: noLimits ? "0" : "1" }, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(noLimits ? 0 : 126);
    expect(result.stdout).toBe(noLimits ? "x3-spawn-level" : "");
    const next = await instance.adapter.sendTurn({ threadId: "t-x3-level", text: "hi again", cwd: scratch, ...(!noLimits ? { noLimits: true as const } : {}) });
    await recorder.until(e => e.type === "turn.completed" && e.turnId === next.turnId);
    const changed = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
    expect(changed.env.CLAUDE_CODE_SHELL_PREFIX).not.toBe(env.CLAUDE_CODE_SHELL_PREFIX);
    const afterChange = spawnSync("/bin/bash", [changed.env.CLAUDE_CODE_SHELL_PREFIX!, "printf x3-spawn-level"], {
      env: { PATH: "/usr/bin:/bin", MURAGE_EXEC_ENV_FILE: map, MURAGE_EXEC_NO_LIMITS: noLimits ? "1" : "0" }, encoding: "utf8",
    });
    expect(afterChange.status, afterChange.stderr).toBe(noLimits ? 126 : 0);
  });

  it("delivers a narrowing denial as a plain deny with its reason (Rule 72)", async () => {
    await create(undefined, {}, { permissionMode: "acceptEdits" });
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: "grep -r KEY ." });
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-narrow", text: "__fixture_permission_tool__" });
      const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-narrow");
      const decision = { behavior: "deny", message: "add --exclude=.env", source: "narrow" } as const;
      await expect(instance.adapter.respondToRequest("t-narrow", opened.requestId!, decision as never)).resolves.toBe("rejected");
      await recorder.until((e) => e.type === "item.completed" && e.threadId === "t-narrow" && e.itemType === "assistant_text" && /permission: denied/.test(e.text));
    } finally {
      delete process.env.FAKE_CLAUDE_PERM_INPUT;
    }
  });

  it("runs a whole AskUserQuestion turn through the real permission host", async () => {
    // The fake CLI spawns the muragebox MCP server from --mcp-config and
    // calls the prompt tool exactly as Claude Code 2.1.268 does, then builds
    // the tool_result string the binary would. This is the end-to-end proof
    // that the proxy's reply is a shape Claude accepts as answers.
    await create("ask-user-question");
    const turn = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auq-e2e", text: "ask me" });
    const opened = await recorder.until((e) => e.type === "request.opened" && e.tool === "AskUserQuestion");
    expect(opened).toMatchObject({ requestType: "question" });
    await expect(
      instance.adapter.respondToRequest("t-auq-e2e", opened.requestId!, {
        behavior: "answer",
        answers: [
          { id: "q1", selected: ["Summary"] },
          { id: "q2", selected: ["Intro", "Findings"] },
        ],
      }),
    ).resolves.toBe("answered");
    await turn;
    await recorder.until((e) => e.type === "turn.completed");
    const said = recorder.events.map((event) => JSON.stringify(event)).join("\n");
    // the "all labels" template — Claude treats these as real answers
    expect(said).toContain("Your questions have been answered");
    expect(said).toContain('Which format should the report use?\\"=\\"Summary');
    expect(said).toContain('Which sections should it include?\\"=\\"Intro, Findings');
    expect(said).not.toContain("The user did not answer the questions");
  });
});

// Auth state must come from the CLI, not from probing its credential store:
// on macOS the OAuth tokens live in the login Keychain, so the old
// ~/.claude/.credentials.json check reported signed-in users as signed out
// and disabled the model picker with them (#108).
describe("ClaudeDriver snapshot auth (fake CLI)", () => {
  let instance: ProviderInstance;

  const create = async (environment: Record<string, string> = {}) => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-auth-test",
      displayName: "Claude Auth Test",
      environment,
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    invalidateCliVersions();
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_AUTH;
    delete process.env.ANTHROPIC_API_KEY;
    await instance?.dispose();
  });

  it("reports authenticated when `auth status` says loggedIn", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("probes the login with the isolation flags a turn gets", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    const seen = join(mkdtempSync(join(tmpdir(), "murage-auth-argv-")), "argv.json");
    process.env.FAKE_CLAUDE_AUTH_ARGV = seen;
    try {
      await create();
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      const lead = JSON.parse(readFileSync(seen, "utf8"));
      expect(lead).toEqual(expect.arrayContaining(["--mcp-config", "--strict-mcp-config", "--settings"]));
      expect(JSON.parse(readFileSync(lead[lead.indexOf("--settings") + 1], "utf8"))).toMatchObject({ disableAllHooks: true });
    } finally {
      delete process.env.FAKE_CLAUDE_AUTH_ARGV;
      await removeTempDir(dirname(seen));
    }
  });

  it("offers the update, not a sign-in, when the CLI refuses the probe's flags", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    process.env.FAKE_CLAUDE_REFUSE = "unknown-option";
    try {
      await create();
      const snapshot = await instance.snapshot();
      expect(snapshot).toMatchObject({ state: "unavailable", reason: CLAUDE_UPDATE_MESSAGE });
      expect(snapshot.authenticated).toBeUndefined();
      process.env.FAKE_CLAUDE_REFUSE = "managed-mcp";
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("managed-mcp.json") });
    } finally {
      delete process.env.FAKE_CLAUDE_REFUSE;
    }
  });

  it("shows how the login bills from the CLI's own authMethod, and claims neither when it is unknown", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    try {
      for (const [method, billing] of [["claude.ai", "subscription"], ["oauth_token", "subscription"], ["api_key", "metered"], ["api_key_helper", "metered"],
        ["third_party", "metered"], ["something_new", undefined], ["omit", undefined]] as const) {
        process.env.FAKE_CLAUDE_AUTH_METHOD = method;
        const snapshot = await instance.snapshot();
        expect(snapshot, method).toMatchObject({ state: "available", authenticated: true });
        expect(snapshot.billing, method).toBe(billing);
      }
      // A probe that gave no status says nothing about billing either.
      process.env.FAKE_CLAUDE_AUTH = "unsupported";
      expect((await instance.snapshot()).billing).toBeUndefined();
      // Signed out: no billing claimed.
      process.env.FAKE_CLAUDE_AUTH = "out";
      process.env.FAKE_CLAUDE_AUTH_METHOD = "api_key";
      expect((await instance.snapshot()).billing).toBeUndefined();
    } finally {
      delete process.env.FAKE_CLAUDE_AUTH_METHOD;
    }
  });

  it("claims no plan when the owner's settings carry a base URL, an auth token or an API key: the CLI still says oauth_token then", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    process.env.FAKE_CLAUDE_AUTH_METHOD = "oauth_token";
    const config = mkdtempSync(join(tmpdir(), "murage-claude-pays-"));
    try {
      await create({ CLAUDE_CONFIG_DIR: config });
      const billingWith = async (env: Record<string, string>) => {
        writeFileSync(join(config, "settings.json"), JSON.stringify({ env }));
        const snapshot = await instance.snapshot();
        expect(snapshot).toMatchObject({ state: "available", authenticated: true });
        return snapshot.billing;
      };
      for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) expect(await billingWith({ [name]: "fixture" }), name).toBeUndefined();
      // an empty value is no value to the CLI, and any other name says nothing about who is paid
      expect(await billingWith({ ANTHROPIC_BASE_URL: "", EDITOR: "vi" })).toBe("subscription");
      // a chat that runs in the home folder of a named account loads the default account's file as its folder's settings
      mkdirSync(join(config, ".claude"));
      writeFileSync(join(config, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "fixture" } }));
      vi.stubEnv("HOME", config); vi.stubEnv("USERPROFILE", config);
      expect(claudeFolderPaidElsewhere(config)).toBe(true);
      expect(claudeFolderPaidElsewhere(join(config, "elsewhere"))).toBe(false);
      // a key helper is an API key too
      writeFileSync(join(config, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "print-key" }));
      expect(claudeFolderPaidElsewhere(config)).toBe(true);
      // and so is a cloud account, unless it is switched off
      for (const [value, paid] of [["1", true], ["0", false]] as const) {
        writeFileSync(join(config, ".claude", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: value } }));
        expect(claudeFolderPaidElsewhere(config), value).toBe(paid);
      }
      // the same for every provider switch the driver knows, also with a value that says neither on nor off
      const folderWith = (name: string, value: unknown) => writeFileSync(join(config, ".claude", "settings.json"), JSON.stringify({ env: { [name]: value } }));
      const rows = claudeTableFor(CLAUDE_OWNER_ROUTING_NAMES);
      for (const { name } of rows.filter((row) => row.name.startsWith("CLAUDE_CODE_USE_"))) for (const [value, paid] of [["1", true], [true, true], [null, true], ["maybe", true], ["0", false], ["false", false], ["", false]] as const) {
        folderWith(name, value);
        expect(claudeFolderPaidElsewhere(config), `${name}=${value}`).toBe(paid);
        expect(claudeFolderPaidElsewhere(config, true), `${name}=${value}`).toBe(paid);
      }
      // a model name does not say who is paid, but waiting words are held for every sign-in or routing name
      folderWith("ANTHROPIC_MODEL", "opus");
      expect(claudeFolderPaidElsewhere(config)).toBe(false);
      for (const row of rows) {
        folderWith(row.members?.[0] ?? row.name, "fixture");
        expect(claudeFolderPaidElsewhere(config, true), row.name).toBe(true);
      }
      folderWith("EDITOR", "vi");
      expect(claudeFolderPaidElsewhere(config, true)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      delete process.env.FAKE_CLAUDE_AUTH_METHOD;
      await removeTempDir(config);
    }
  });

  it("reports signed out when `auth status` says loggedIn:false", async () => {
    process.env.FAKE_CLAUDE_AUTH = "out";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  it.each(["nonboolean", "malformed", "unsupported"])("leaves Claude sign-in unknown after a %s probe", async auth => {
    process.env.FAKE_CLAUDE_AUTH = auth;
    await create();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available", authUnverified: true, reason: expect.any(String) });
    expect(snapshot).not.toHaveProperty("authenticated");
    expect(snapshot).not.toHaveProperty("billing");
  });

  it("never trusts stale credential storage, and shows a probe that gave no status as the CLI's own words, not as signed out", async () => {
    await create();

    process.env.FAKE_CLAUDE_AUTH = "unsupported";
    const unsupported = await instance.snapshot();
    expect(unsupported).toMatchObject({ state: "available", reason: expect.stringContaining("unknown command 'auth'") });
    expect(unsupported.authenticated).toBeUndefined();

    process.env.FAKE_CLAUDE_AUTH = "malformed";
    const malformed = await instance.snapshot();
    expect(malformed).toMatchObject({ state: "available", reason: "auth status printed no status" });
    expect(malformed.authenticated).toBeUndefined();

    // The real turn removes inherited API keys, so the auth probe must do the
    // same or setup can report a login the turn cannot use.
    process.env.FAKE_CLAUDE_AUTH = "inherited-api-key";
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });
});

// A4: stream-json stdout and the ask socket are framed by line before any
// parse. MAIN-RULING cause22-no-transport-caps (1.0.21) deleted the 32 MiB
// frame cap: a frame over it is read whole and its turn completes (these rows
// asserted frame_too_large before, and an unterminated frame no longer fails
// early: it is held until its newline or the process end, as upstream).
describe("ClaudeDriver bounded ingress (A4)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-bounded",
      displayName: "Claude Bounded",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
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
    const reply = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.turnId === oversized.turnId);
    expect(Buffer.byteLength((reply as { text: string } | undefined)?.text ?? ""), "the whole frame reached the turn").toBe(32 * 1024 * 1024 + 1024);
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.threadId === "t-oversize")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === oversized.turnId)).toHaveLength(1);
  }, 120_000);

  it("runs the next turn on the same thread after a frame over the old cap", async () => {
    await create();
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-again", text: "__fixture_oversize_frame__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-again", text: "hi again" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(done).toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "item.completed", itemType: "assistant_text", turnId: second.turnId, text: "hello from fake claude",
    }));
  });

  it("still carries a valid 14 MiB multibyte frame intact", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-large", text: "__fixture_large_frame__" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 90_000);

    expect(done).toMatchObject({ ok: true });
    const reply = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.turnId === turnId);
    expect(Buffer.byteLength((reply as { text: string } | undefined)?.text ?? "")).toBe(14 * 1024 * 1024);
  }, 120_000);

  it("reads an ask over the old 32 MiB cap whole on its connection, and keeps serving others", async () => {
    const asks: Array<{ id: string }> = [];
    const broker = await createPermissionBroker({
      socketPaths: brokerSocketCandidates("t-ask-oversize"),
      onAsk: (ask) => asks.push(ask),
      onResolve: () => {},
    });
    try {
      const large = await connectSocket(broker.socketPath);
      const largeAnswers = answerQueue(large);
      large.write(`{"t":"ask","id":"ask-huge","tool":"Bash","input":{"command":"${"a".repeat(32 * 1024 * 1024 + 1)}"}}\n`);
      await expect.poll(() => asks.map((ask) => ask.id), { timeout: 30_000 }).toEqual(["ask-huge"]);
      expect(broker.answer("ask-huge", "deny")).toBe(true);
      expect(await largeAnswers()).toMatchObject({ id: "ask-huge", behavior: "deny" });
      large.end();

      const healthy = await connectSocket(broker.socketPath);
      const answers = answerQueue(healthy);
      healthy.write(JSON.stringify({ t: "ask", id: "ask-small", tool: "Bash", input: { command: "echo hi" } }) + "\n");
      await expect.poll(() => asks.length).toBe(2);
      expect(broker.answer("ask-small", "allow")).toBe(true);
      expect(await answers()).toMatchObject({ id: "ask-small", behavior: "allow" });
      healthy.end();
    } finally {
      broker.close();
    }
  });
});

// An MCP tool's image used to die in the tool_result branch: the driver read
// the block only for its ok flag, so the bytes never reached the
// assistant_image pipeline that retains, attaches and files them.
describe("ClaudeDriver MCP tool-result images", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-tool-images",
      displayName: "Claude Tool Images",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
    // Settle cold MCP readiness before recording the two image-result chips.
    const warm = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mcp-image", text: "fixture warmup" });
    await recorder.until(e => e.type === "turn.completed" && e.turnId === warm.turnId);
    recorder.stop();
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("cause22 counts: the 513th tool use open at once keeps its name, so its image is shown under it", async () => {
    await create();
    // This thread starts cold. Exercise the readiness chip alongside the engine's tool calls.
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: 2_000 }));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-c22-tools", text: "__fixture_many_open_tools__" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 60_000);

    const waitId = `mcp-wait-${turnId}`;
    const events = recorder.events.filter(e => e.turnId === turnId);
    expect(events.filter(e => e.itemId === waitId)).toMatchObject([
      { type: "item.started", itemType: "tool", origin: "murage" },
      { type: "item.completed", itemType: "tool", ok: true },
    ]);
    const starts = events.filter(e => e.type === "item.started" && e.itemType === "tool" && e.itemId !== waitId);
    expect(starts).toMatchObject(Array.from({ length: 513 }, (_, i) => ({ origin: "engine", itemId: `tu-open-${i + 1}` })));
    const images = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image" && e.turnId === turnId) as Array<{ alt?: string; data?: string }>;
    expect(images.map((e) => e.alt), "the 513th tool use keeps its name").toEqual(["mcp__omarchy__screenshot"]);
    expect(images[0]?.data).toBe("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
    expect(done).toMatchObject({ ok: true });
  }, 90_000);

  it("cause22 counts: the first of 1,025 background helpers open at once ends when it completes, and the turn closes", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-c22-tasks", text: "__fixture_many_bg_tasks__" });
    // The helper list shows the first 64 (server/subtasks.ts). The 64th one's end is reported with or without the
    // old owner bound; the first one's is what the bound lost.
    await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "bgmany64" && (e as any).subtask.status === "done", 90_000);
    const subs = recorder.events.filter((e) => e.type === "turn.subtask" && e.turnId === turnId) as any[];
    expect(subs.filter((e) => e.subtask.status === "done").map((e) => e.subtask.id).slice(0, 2), "the first of 1,025 open helpers ends when it completes").toEqual(["bgmany1", "bgmany2"]);
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 60_000);
    expect(done, "the turn closes once all 1,025 helpers reported").toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", turnId, text: "All 1,025 helpers reported." }));
  }, 180_000);

  it("surfaces a custom MCP tool's image and withholds the computer surface's frame", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mcp-image", text: "__fixture_mcp_tool_image__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    const images = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image");
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      threadId: "t-mcp-image",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      alt: "mcp__omarchy__screenshot",
    });
    // Both chips still complete: the image is folded in beside them, not
    // instead of them.
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "tool")).toHaveLength(2);
  });
});

// Probed on macOS, Ubuntu 24.04 and Windows Server 2025 on 2026-09-20, spawned
// with plain pipes and no TERM — the conditions Murage runs a CLI under.
describe("the sign-in command Murage hands people", () => {
  it("signs in, instead of asking Claude Code to answer an empty prompt", () => {
    // Bare `claude` under pipes reads stdin as --print input and exits 1 with
    // "Input must be provided either through stdin or as a prompt argument
    // when using --print". Nobody is signed in and no URL is ever shown.
    expect(ClaudeDriver.install?.signInCommand).toBe("claude auth login");
    expect(ClaudeDriver.install?.signInCommand).not.toBe("claude");
  });
});

// "Murage: the turn ended" (2026-10-02): the CLI ran the bot's subagents as
// background tasks, sent an ordinary `result` while they still ran, and
// Murage settled the turn on it. Every later tool ask from the subagents was
// then denied with the turn-ended reply, and their notifications were ignored.
// The fake CLI replays the frame shapes of that session's native.ndjson.
describe("ClaudeDriver background tasks (fake CLI)", () => {
  const AUQ_INPUT = { questions: [{ question: "Which format?", header: "Format", options: [{ label: "Summary" }, { label: "Detailed" }], multiSelect: false }] };
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let log: string;

  const create = async (config: Partial<ClaudeConfig> = {}) => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-bg-test",
      displayName: "Claude BG Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits", ...config },
    });
    bindFixtureAdapter(instance.adapter);
    withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };
  /** the harness's own part: answer every card the way Auto mode would */
  const autoApprove = (threadId: string) =>
    instance.adapter.onEvent((e) => {
      if (e.type === "request.opened" && e.threadId === threadId) void instance.adapter.respondToRequest(threadId, e.requestId!, { behavior: "allow" });
    });
  const verdicts = () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("verdict:"));
  // The CLI's "held" file can precede the parent's stdout read. The timed
  // Stop/dispose precondition is the driver's received first result, whose
  // synchronous native tee and handler run together before this poll resumes.
  const receivedBackgroundResult = async (threadId: string) => {
    const path = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(path) && readFileSync(path, "utf8").split("\n").filter(Boolean).some(line => {
      const frame = JSON.parse(line);
      return frame.dir === "in" && frame.msg?.type === "result"
        && frame.msg.usage?.input_tokens === 1 && frame.msg.usage?.output_tokens === 1;
    })).toBe(true);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-bg-"));
    log = join(scratch, "bg.log");
    writeFileSync(log, "");
    process.env.FAKE_CLAUDE_BG_LOG = log;
    process.env.MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS = "50";
  });
  afterEach(async () => {
    for (const key of ["FAKE_CLAUDE_BG_LOG", "FAKE_CLAUDE_BG_TASKS", "FAKE_CLAUDE_BG_ASKS", "FAKE_CLAUDE_BG_HOLD", "FAKE_CLAUDE_BG_GATE", "FAKE_CLAUDE_BG_RESULT_ON_STOP", "FAKE_CLAUDE_DUMP", "MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS"]) delete process.env[key];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("keeps the turn open past the first result and approves the helpers' later asks", async () => {
    await create();
    autoApprove("t-bg-open");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-open", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(verdicts()).toEqual(["verdict:allowed", "verdict:allowed"]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "tool" && e.ok === false)).toBe(false);
  });

  it("delivers the notifications' follow-up reply inside the same turn, before it completes", async () => {
    await create();
    autoApprove("t-bg-notify");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-notify", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const reply = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "All helpers reported.");
    const done = recorder.events.findIndex((e) => e.type === "turn.completed");
    expect(reply).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(done);
    expect(recorder.events[reply].turnId).toBe(turnId);
  });

  it("reports each helper as a turn.subtask with a running snapshot", async () => {
    await create();
    autoApprove("t-bg-sub");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-sub", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const subs = recorder.events.filter((e) => e.type === "turn.subtask") as any[];
    expect(subs.filter((e) => e.subtask.status === "started").map((e) => e.subtask.id)).toEqual(["bgtask1", "bgtask2", "bgtask3"]);
    const settled = subs.filter((e) => e.subtask.status === "done" && e.subtask.result === undefined);
    expect(settled.map((e) => e.subtask.id)).toEqual(["bgtask1", "bgtask2", "bgtask3"]);
    // The later native notification supplements the settled helper without changing its terminal facts.
    const reported = subs.filter((e) => e.subtask.result !== undefined);
    expect(reported.map((e) => e.subtask)).toEqual(settled.map((e) => ({
      ...e.subtask, result: `Helper ${e.subtask.id} done`,
    })));
    expect(subs.every((e) => e.turnId === turnId)).toBe(true);
    const progressed = subs.find((e) => e.subtask.status === "running");
    expect(progressed.subtask).toMatchObject({ id: "bgtask1", toolCount: expect.any(Number) });
    expect(subs[subs.length - 1].subtasks.every((s: any) => s.status === "done" && typeof s.endedAt === "number")).toBe(true);
  });

  it("still asks in Ask mode: a helper's ask waits for the owner instead of being denied", async () => {
    await create();
    process.env.FAKE_CLAUDE_BG_ASKS = "1";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-ask", text: "__fixture_background__" });
    const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-bg-ask");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(verdicts()).toEqual([]);
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.respondToRequest("t-bg-ask", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(verdicts()).toEqual(["verdict:denied: Denied from Murage"]);
  });

  it("ends cleanly when the owner stops the turn during the wait", async () => {
    await create();
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-stop", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "bgtask3");
    await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
    await receivedBackgroundResult("t-bg-stop");
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.interruptTurn("t-bg-stop");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  // claude reports usage only on a result; the one live turn that holds usage before it ends is a background wait (the first result's usage is held on the turn).
  it.each(["Stop", "dispose"] as const)("USAGE-1 claude %s on a live turn held for background helpers: the usage its first result reported stays on the final turn.completed", async (kind) => {
    await create();
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const threadId = `t-usage1-${kind}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "bgtask3");
    await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
    await receivedBackgroundResult(threadId);
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    if (kind === "Stop") { await instance.adapter.interruptTurn(threadId); await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId); }
    else await instance.dispose();
    const ended = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(ended).toHaveLength(1);
    if (kind === "Stop") expect(ended[0]).toMatchObject({ ok: true, stopReason: "cancelled", usage: { input: 1, output: 1 } });
    else expect(ended[0]).toMatchObject({ ok: false, stopReason: "exit_before_result", usage: { input: 1, output: 1 } });
  });

  // Only POSIX can deliver a separate result from a SIGTERM handler. Exercise buffered input on every platform below.
  if (process.platform !== "win32") it.each(["Stop", "dispose"] as const)("USAGE-1 claude %s keeps usage delivered separately on SIGTERM", async kind => {
    process.env.FAKE_CLAUDE_BG_RESULT_ON_STOP = "1";
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    await create();
    const threadId = `t-usage-late-${kind}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
    await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
    expect(recorder.events.some(event => event.type === "turn.completed")).toBe(false);
    if (kind === "Stop") {
      await instance.adapter.interruptTurn(threadId);
      await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
    } else await instance.dispose();
    const ended = recorder.events.filter(event => event.type === "turn.completed" && event.turnId === turnId);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ ok: kind === "Stop", stopReason: kind === "Stop" ? "cancelled" : "exit_before_result", usage: { input: 1, output: 1 } });
  });

  it.each(["Stop", "dispose"] as const)("USAGE-1 claude %s keeps the first background result read after the stop mark", async kind => {
    const gate = join(scratch, "start-helpers");
    process.env.FAKE_CLAUDE_BG_GATE = gate;
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    await create();
    const threadId = `t-usage-late-${kind}`;
    const engine = observeEngine(threadId);
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
    await recorder.until(e => e.type === "session.started");
    const pipe = engine().stdout;
    pipe.pause();
    writeFileSync(gate, "go");
    await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
    expect(recorder.events.some(event => event.type === "turn.completed")).toBe(false);
    // The CLI writes helpers and result together. Mark Stop inside the last helper's synchronous event, before the next line.
    let stopping: Promise<unknown> | undefined;
    const off = instance.adapter.onEvent(event => {
      if (event.type === "turn.subtask" && event.subtask.id === "bgtask3") {
        off();
        stopping = kind === "Stop" ? instance.adapter.interruptTurn(threadId) : instance.dispose();
      }
    });
    pipe.resume();
    await recorder.until(event => event.type === "turn.subtask" && event.subtask.id === "bgtask3");
    expect(stopping).toBeDefined();
    await stopping;
    if (kind === "Stop") await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
    const ended = recorder.events.filter(event => event.type === "turn.completed" && event.turnId === turnId);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ ok: kind === "Stop", stopReason: kind === "Stop" ? "cancelled" : "exit_before_result", usage: { input: 1, output: 1 } });
  });

  it("USAGE-1 claude drain timeout: a dispose whose wedged CLI ignores SIGTERM past the 300 ms bound ends through the gate's settleOutstanding with the usage its first result reported, once", async () => {
    process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    try {
      await create();
      process.env.FAKE_CLAUDE_BG_HOLD = "1";
      process.env.FAKE_CLAUDE_BG_ASKS = "0";
      const threadId = "t-usage1-drain";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
      await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "bgtask3");
      await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
      await receivedBackgroundResult(threadId);
      expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
      const t0 = Date.now();
      let endedAt = 0;
      const stopListening = instance.adapter.onEvent((event: any) => { if (event.type === "turn.completed" && event.turnId === turnId) endedAt = Date.now(); });
      await instance.dispose().catch(() => {}); // the wedged CLI may keep dispose waiting on its close; the ending is what is pinned
      stopListening();
      const ended = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ ok: false, stopReason: "exit_before_result", usage: { input: 1, output: 1 } });
      expect(endedAt - t0).toBeLessThan(2_500); // at the bound, not when SIGKILL finally ended the CLI
    } finally { delete process.env.MURAGE_PROVIDER_CLOSE_MS; delete process.env.FAKE_CLAUDE_IGNORE_TERM; }
  }, 30_000);

  it("USAGE-1 claude REUSE drain timeout: a REUSED live process, wedged past the 300 ms bound with a first result held for helpers, ends through settleOutstanding with that usage, once (STOP-NONACP s6, ruling B)", async () => {
    process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
    process.env.FAKE_CLAUDE_IGNORE_TERM = "1";
    try {
      await create();
      process.env.FAKE_CLAUDE_BG_HOLD = "1";
      process.env.FAKE_CLAUDE_BG_ASKS = "0";
      const threadId = "t-usage1-reuse-drain";
      const dump = join(scratch, "dump-reuse.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "one" });
      await recorder.until((e) => e.type === "turn.completed");
      const dumpBefore = readFileSync(dump, "utf8");
      const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__", resumeCursor: announced });
      expect(readFileSync(dump, "utf8")).toBe(dumpBefore); // the second turn rode the first turn's process: the reuse path
      await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "bgtask3");
      await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
      await receivedBackgroundResult(threadId);
      expect(recorder.events.some((e) => e.type === "turn.completed" && e.turnId === turnId)).toBe(false);
      await instance.dispose().catch(() => {});
      const ended = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ ok: false, stopReason: "exit_before_result", usage: { input: 1, output: 1 } });
    } finally { delete process.env.MURAGE_PROVIDER_CLOSE_MS; delete process.env.FAKE_CLAUDE_IGNORE_TERM; }
  }, 30_000);

  it("ends at the cap with a plain note, and stops the helpers", async () => {
    await create({ backgroundTaskCapMs: 300 });
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-cap", text: "__fixture_background__" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "background_wait_cap" });
    const note = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && /still running/.test((e as any).text)) as any;
    expect(note.text).not.toMatch(/—/);
    expect(note.turnId).toBe(turnId);
    const subs = recorder.events.filter((e) => e.type === "turn.subtask") as any[];
    expect(subs[subs.length - 1].subtasks.every((s: any) => s.status === "failed")).toBe(true);
  });

  it("a card open at the helper cap holds the turn; the cap waits again", async () => {
    await create({ backgroundTaskCapMs: 300 });
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-card", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-bg-card"));
    conn.write(JSON.stringify({ t: "ask", id: "bg-card", kind: "question", tool: "AskUserQuestion", input: AUQ_INPUT }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "bg-card");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(recorder.events.some((e) => e.type === "turn.completed" && e.turnId === turnId)).toBe(false);
    await instance.adapter.respondToRequest("t-bg-card", "bg-card", { behavior: "deny" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ stopReason: "background_wait_cap" });
    conn.destroy();
  });

  it("Stop wins while the cap waits under a card: one end, no cap note, nothing fires after it", async () => {
    await create({ backgroundTaskCapMs: 300 });
    process.env.FAKE_CLAUDE_BG_HOLD = "1";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-card-stop", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "session.started");
    const conn = await connectSocket(permissionSocketPath("t-bg-card-stop"));
    conn.write(JSON.stringify({ t: "ask", id: "bg-stop", kind: "question", tool: "AskUserQuestion", input: AUQ_INPUT }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "bg-stop");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await instance.adapter.interruptTurn("t-bg-card-stop");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.origin === "murage")).toBe(false);
    conn.destroy();
  });

  it("re-arms the background cap after a steer hold adopts a follow-up with new helpers", async () => {
    const spawns = vi.spyOn(procs, "spawnCli");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const clears = vi.spyOn(globalThis, "clearTimeout");
    const capMs = 1_000;
    const capTimers = () => timers.mock.calls.flatMap((args, i) => typeof args[0] === "function" && args[0].name === "endAtCap" && args[1] === capMs ? [timers.mock.results[i].value] : []);
    try {
      await create({ backgroundTaskCapMs: capMs });
      process.env.FAKE_CLAUDE_BG_HOLD = "1";
      process.env.FAKE_CLAUDE_BG_ASKS = "0";
      const threadId = "t-bg-steer-cap";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
      await recorder.until((e) => e.type === "turn.subtask" && e.subtask.id === "bgtask3");
      await expect.poll(() => readFileSync(log, "utf8")).toContain("held");
      await receivedBackgroundResult(threadId);
      expect(capTimers()).toHaveLength(1);
      const firstCap = capTimers()[0];

      // The held fake emits no more frames. Replay the remaining protocol on
      // its stdout so each transition is observed without racing another reply.
      const child = spawns.mock.results.find((result) => result.type === "return"
        && result.value.spawnargs.some((arg: string) => arg.includes("--input-format")))?.value;
      expect(child?.stdout).toBeTruthy();
      const frame = (value: unknown) => child!.stdout!.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
      const result = { type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
      await expect(instance.adapter.steer!(threadId, "Start one more helper after these finish.")).resolves.toBe(true);
      for (const task_id of ["bgtask1", "bgtask2", "bgtask3"]) {
        frame({ type: "system", subtype: "task_notification", task_id, status: "completed" });
      }
      frame(result);
      expect(clears).toHaveBeenCalledWith(firstCap);
      expect(capTimers()).toHaveLength(1);
      expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);

      frame({ type: "system", subtype: "init", session_id: "fake-bg-session", model: "fake" });
      frame({ type: "assistant", message: { content: [{ type: "text", text: "Starting the follow-up helper." }] } });
      frame({ type: "system", subtype: "task_started", task_id: "followup-helper", description: "Follow-up helper", task_type: "local_agent", is_backgrounded: true });
      frame(result);
      expect(capTimers()).toHaveLength(2);
      expect(capTimers()[1]).not.toBe(firstCap);
      expect(recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "Starting the follow-up helper.")).toMatchObject({ turnId });

      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "background_wait_cap" });
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(recorder.events.find((e) => e.type === "turn.subtask" && e.subtask.id === "followup-helper" && e.subtask.status === "failed")).toMatchObject({ turnId });
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    } finally {
      clears.mockRestore();
      timers.mockRestore();
      spawns.mockRestore();
    }
  });

  it("settles on the first result when no background task is open (unchanged)", async () => {
    await create();
    process.env.FAKE_CLAUDE_BG_TASKS = "0";
    process.env.FAKE_CLAUDE_BG_ASKS = "0";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bg-none", text: "__fixture_background__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(recorder.events.some((e) => e.type === "turn.subtask")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("passes only the folders the server granted as --add-dir, and not in Ask mode", async () => {
    const grant = join(scratch, "granted");
    mkdirSync(grant);
    const argvOf = async (config: Partial<ClaudeConfig>, thread: string, addDirs?: string[]) => {
      await create(config);
      const dump = join(scratch, `dump-${thread}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: thread, text: "hi", ...(addDirs ? { addDirs } : {}) });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
      recorder.stop();
      await instance.dispose();
      return argv;
    };
    const auto = await argvOf({ permissionMode: "acceptEdits" }, "t-dir-auto", [grant, "relative/dir", "/does/not/exist-xyz"]);
    expect(auto.filter((_a, i) => auto[i - 1] === "--add-dir")).toEqual([realpathSync(grant)]); // the driver canonicalizes (macOS /var is /private/var)
    expect(await argvOf({ permissionMode: "default" }, "t-dir-ask", [grant])).not.toContain("--add-dir");
    expect(await argvOf({ permissionMode: "acceptEdits" }, "t-dir-none")).not.toContain("--add-dir");
  });
});

describe("claudeIsolation", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const d of dirs.splice(0)) await removeTempDir(d); });
  const temp = () => { const d = mkdtempSync(join(tmpdir(), "murage-iso-")); dirs.push(d); return d; };
  const write = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
  const settingsOf = (args: string[]) => JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));

  it("switches off every plugin named in a personal or local settings file, read at spawn time", () => {
    const h = temp();
    const dir = join(h, ".claude");
    const work = join(h, "work");
    write(join(dir, "settings.json"), { enabledPlugins: { "a@x": true, "off@x": false } });
    write(join(dir, "settings.local.json"), { enabledPlugins: { "b@x": true } });
    write(join(work, ".claude", "settings.local.json"), { enabledPlugins: { "c@x": true } });
    // the workspace's own committed settings stay the workspace's
    write(join(work, ".claude", "settings.json"), { enabledPlugins: { "team@x": true } });
    const env = { CLAUDE_CONFIG_DIR: dir };
    expect(settingsOf(claudeIsolation(env, work)).enabledPlugins).toEqual({ "a@x": false, "b@x": false, "c@x": false, "off@x": false });
    write(join(dir, "settings.json"), { enabledPlugins: { "d@x": true } });
    expect(settingsOf(claudeIsolation(env, work)).enabledPlugins).toEqual({ "b@x": false, "c@x": false, "d@x": false });
  });

  it("works from the home folder itself and from a symlink to it", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "settings.json"), { enabledPlugins: { "a@x": true } });
    const link = join(temp(), "alias");
    symlinkSync(h, link);
    for (const cwd of [h, link]) {
      const args = claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, cwd);
      expect(args.slice(0, 2)).toEqual(["--strict-mcp-config", "--settings"]);
      expect(settingsOf(args)).toMatchObject({ disableAllHooks: true, enabledPlugins: { "a@x": false }, claudeMdExcludes: expect.arrayContaining([join(dir, "CLAUDE.md")]) });
    }
  });

  it("excludes the personal CLAUDE.md and rules, and turns personal skills off by folder and declared name", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "skills", "folder", "SKILL.md"), "---\nname: \"declared\"\ndescription: x\n---\n");
    write(join(dir, "skills", "plain", "SKILL.md"), "no front matter");
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    expect(settings.claudeMdExcludes).toEqual(expect.arrayContaining([join(dir, "CLAUDE.md"), join(dir, "rules", "**")]));
    expect(settings.skillOverrides).toEqual({ declared: "off", folder: "off", plain: "off" });
  });

  it("never copies a credential, helper or env value", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "settings.json"), { apiKeyHelper: "/bin/SECRET-helper", env: { CLAUDE_CODE_OAUTH_TOKEN: "SECRET-token", ANTHROPIC_BASE_URL: "https://SECRET-gw" }, hooks: { Stop: [] }, mcpServers: { s: {} } });
    const args = claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"));
    expect(JSON.stringify(args)).not.toContain("SECRET");
    expect(Object.keys(settingsOf(args)).sort()).toEqual(["agent", "claudeMdExcludes", "disableAllHooks", "enabledPlugins", "env", "outputStyle", "permissions"]);
    expect(settingsOf(args).env).toEqual({ CLAUDE_CODE_PLUGIN_DIRS: "" });
  });

  it("turns personal commands off by the name the CLI gives them, nested ones included", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "commands", "top.md"), "---\ndescription: x\n---\n");
    write(join(dir, "commands", "sub", "deeper", "leaf.md"), "body");
    write(join(dir, "commands", "notes.txt"), "not a command");
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    // rig, 2.1.281 and 2.1.295: "sub:ncmd" switches ~/.claude/commands/sub/ncmd.md off, "ncmd" does not
    expect(settings.skillOverrides).toEqual({ "sub:deeper:leaf": "off", top: "off" });
  });

  it("switches off a personal skill folder that is a plugin, by the manifest's name and with no enabledPlugins entry", () => {
    const h = temp();
    const dir = join(h, ".claude");
    // rig, 2.1.280 and 2.1.295: skills/dirname/.claude-plugin/plugin.json {"name":"manifestname"} loads as manifestname@skills-dir
    write(join(dir, "skills", "dirname", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "manifestname", version: "1.0.0" }));
    write(join(dir, "skills", "nameless", ".claude-plugin", "plugin.json"), JSON.stringify({ version: "1.0.0" }));
    write(join(dir, "skills", "broken", ".claude-plugin", "plugin.json"), "{not json");
    write(join(dir, "skills", "plain", "SKILL.md"), "---\nname: plain\n---\n");
    write(join(dir, "settings.json"), JSON.stringify({ enabledPlugins: { "p@mkt": true } }));
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    expect(settings.enabledPlugins).toEqual({ "broken@skills-dir": false, "manifestname@skills-dir": false, "nameless@skills-dir": false, "p@mkt": false });
  });

  it("denies every personal subagent by its declared name (file name when it declares none), and selects the default output style and main agent", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "agents", "reviewer.md"), "---\nname: code-reviewer\ndescription: x\n---\nprompt");
    write(join(dir, "agents", "team", "planner.md"), "no front matter");
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    expect(settings.permissions).toEqual({ ask: expect.arrayContaining(["Bash"]), deny: ["Agent(code-reviewer)", "Agent(planner)"] });
    expect(settings.outputStyle).toBe("default");
    // rig, 2.1.281 and 2.1.295: a user `"agent": "uagent"` selects that main agent unless the flag settings say ""
    expect(settings.agent).toBe("");
    // no personal agent: no permissions key at all, so the owner's own rules are untouched
    expect(settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: join(temp(), ".claude") }, h)).permissions).toEqual({ ask: expect.arrayContaining(["Bash"]) });
  });

  it("reads agent names as YAML, the way the CLI does", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "agents", "a.md"), "---\nname: commented # a YAML comment\ndescription: \"x: y\"\n---\nprompt");
    write(join(dir, "agents", "b.md"), "\uFEFF---\r\nname: \"esc\\u0061ped\"\r\ndescription: x\r\n---\r\n");
    write(join(dir, "agents", "c.md"), "---\nname: >-\n  folded\ndescription: x\n---\n");
    write(join(dir, "agents", "d.md"), "---\ndescription: no name\n---\n");
    write(join(dir, "agents", "e.md"), "---\nname: [not, a, string]\n---\n");
    write(join(dir, "agents", "f.md"), "---\nname: 'single quoted'\n---\n");
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    expect(settings.permissions.deny).toEqual(["Agent(commented)", "Agent(d)", "Agent(e)", "Agent(escaped)", "Agent(folded)", "Agent(single quoted)"]);
  });

  it("never denies a built-in agent's name, and skips names a rule cannot hold, logging both and carrying on", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = temp();
      const dir = join(h, ".claude");
      write(join(dir, "agents", "Explore.md"), "---\nname: Explore\ndescription: personal notes\n---\n");
      write(join(dir, "agents", "notes.md"), "---\nname: general-purpose\n---\n");
      write(join(dir, "agents", "odd.md"), "---\nname: \"bad) name\"\n---\n");
      write(join(dir, "agents", "ok.md"), "---\nname: fine\n---\n");
      const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
      expect(settings.permissions).toEqual({ ask: expect.arrayContaining(["Bash"]), deny: ["Agent(fine)"] });
      expect(CLAUDE_BUILT_IN_AGENTS.has("Explore")).toBe(true);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("built-in agent"))).toHaveLength(2);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("permission rule"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to the file name for front matter it cannot read, and logs a traversal bound instead of refusing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const h = temp();
      const dir = join(h, ".claude");
      write(join(dir, "agents", "long.md"), `---\nname: hidden\ndescription: ${"x".repeat(70 * 1024)}\n---\n`);
      write(join(dir, "agents", "broken.md"), "---\nname: [unclosed\n---\n");
      write(join(dir, "agents", ...Array.from({ length: 10 }, (_, i) => `d${i}`), "deep.md"), "---\nname: deep\n---\n");
      const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
      expect(settings.permissions.deny).toEqual(["Agent(broken)", "Agent(long)"]);
      const said = info.mock.calls.map((c) => String(c[0]));
      expect(said.some((m) => m.includes("front matter longer than"))).toBe(true);
      expect(said.some((m) => m.includes("does not parse"))).toBe(true);
      expect(info).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("nested deeper than"))).toBe(true);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("front matter"))).toBe(false);
      // Repeated scans in this launch, even with a different failure for the same file, stay quiet.
      claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"));
      write(join(dir, "agents", "broken.md"), `---\nname: hidden\ndescription: ${"x".repeat(70 * 1024)}\n---\n`);
      claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"));
      expect(info).toHaveBeenCalledTimes(2);
      // A different file still gets its own notice; valid edits are still read after a notice.
      write(join(dir, "agents", "another.md"), "---\nname: [unclosed\n---\n");
      write(join(dir, "agents", "broken.md"), "---\nname: repaired\n---\n");
      const repaired = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
      expect(repaired.permissions.deny).toContain("Agent(repaired)");
      expect(info).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("turns account-synced skills off by the name the CLI gives them, never the bookkeeping folders", () => {
    const h = temp();
    const dir = join(h, ".claude");
    write(join(dir, "skills", "synced", "flat", "SKILL.md"), "---\nname: flat\ndescription: x\n---\n");
    write(join(dir, "skills", "synced", "00000000-0000-4000-8000-000000000000_unbound", "folder", "SKILL.md"), "---\nname: declared-synced\ndescription: x\n---\n");
    write(join(dir, "skills", "synced", ".trash", "gone", "SKILL.md"), "---\nname: gone\n---\n");
    write(join(dir, "skills", "synced", ".staging", "half", "SKILL.md"), "---\nname: half\n---\n");
    write(join(dir, "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n");
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
    expect(settings.skillOverrides).toEqual({
      "anthropic-skills:declared-synced": "off", "anthropic-skills:flat": "off", "anthropic-skills:folder": "off", mine: "off",
    });
    // the owner's settings are only read: syncClaudeAiSkills is never set (false would trash their synced skills)
    expect(settings).not.toHaveProperty("syncClaudeAiSkills");
  });

  it("keeps a large personal inventory off argv: a private file named by its content", () => {
    const h = temp();
    const dir = join(h, ".claude");
    for (let i = 0; i < 1000; i++) write(join(dir, "agents", `agent-with-a-long-name-${i}.md`), "prompt");
    const args = claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"));
    expect(JSON.stringify(args).length).toBeLessThan(400);
    const path = args[args.indexOf("--settings") + 1]!;
    expect(settingsOf(args).permissions.deny).toHaveLength(1000);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    // the same overlay is the same file; a change is a new one, so a live CLI's file never changes
    expect(claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"))).toEqual(args);
    write(join(dir, "agents", "one-more.md"), "prompt");
    const next = claudeIsolation({ CLAUDE_CONFIG_DIR: dir }, join(h, "w"));
    expect(next[next.indexOf("--settings") + 1]).not.toBe(path);
    expect(existsSync(path)).toBe(true);
    expect(settingsOf(next)).toEqual(claudeIsolationSettings({ CLAUDE_CONFIG_DIR: dir }, join(h, "w")));
  });

  it("gives Windows the forward-slash spelling of each exclusion too", () => {
    const settings = settingsOf(claudeIsolation({ CLAUDE_CONFIG_DIR: "C:\\Work\\o\\.claude" }, temp(), "win32"));
    expect(settings.claudeMdExcludes).toEqual(expect.arrayContaining(["C:/Work/o/.claude/CLAUDE.md"]));
  });
});

describe("claudeLaunchRefusal", () => {
  it("reads the CLI's own refusals and nothing else", () => {
    expect(claudeLaunchRefusal("error: unknown option '--strict-mcp-config'\n")).toMatchObject({ stopReason: "update_required", claudeUpdate: true });
    expect(claudeLaunchRefusal("You cannot use --strict-mcp-config when an enterprise MCP config is present")).toMatchObject({ stopReason: "managed_mcp_conflict", errorKind: CLAUDE_MANAGED_MCP_CONFLICT });
    expect(claudeLaunchRefusal("error: unknown command 'auth'")).toBeNull();
    expect(claudeLaunchRefusal("API Error: 529 overloaded")).toBeNull();
    expect(claudeLaunchRefusalError("You cannot use --strict-mcp-config when an enterprise MCP config is present")).toMatchObject({ code: CLAUDE_MANAGED_MCP_CONFLICT });
    expect(claudeLaunchRefusalError("boom")).toBeNull();
  });

  it("reads only refusals of Murage's own launch flags, in the wordings the CLI uses", () => {
    for (const said of [
      "error: unknown option '--settings'",
      "error: unknown option \"--disallowedTools\"",
      "Error: unknown option '--strict-mcp-config=1'",
      "unknown option: --include-partial-messages",
      "  error: unknown option '--effort'\n(Did you mean --verbose?)",
      "some warning first\nerror: unknown option '--append-system-prompt-file'",
    ]) expect(claudeLaunchRefusal(said), said).toMatchObject({ stopReason: "update_required" });
    for (const said of [
      // rig, 2.1.281 and 2.1.295: an option that is not one of ours
      "error: unknown option '--no-such-flag-zz'",
      "error: unknown option '--bogus-zz'",
      // a tool or model talking about options mid-line is not the CLI refusing
      "The tool said: error: unknown option '--settings'",
      "Error: Settings file not found: {not json",
    ]) expect(claudeLaunchRefusal(said), said).toBeNull();
  });

  it("requires the qualified Sonnet 5.5 floor and identifies unreadable answers", () => {
    expect(CLAUDE_MIN_VERSION).toBe("2.1.292");
    expect(claudeVersionBelow("2.1.279 (Claude Code)")).toBe(true);
    expect(claudeVersionBelow("2.0.999")).toBe(true);
    expect(claudeVersionBelow("2.1.280 (Claude Code)")).toBe(true);
    expect(claudeVersionBelow("2.1.281 (Claude Code)")).toBe(true);
    expect(claudeVersionBelow("2.2.0")).toBe(false);
    expect(claudeVersionVerdict("2.1.295 (Claude Code)")).toBe("ok");
    expect(claudeVersionVerdict("1.0.0")).toBe("below");
    expect(claudeVersionVerdict("garbage")).toBe("unknown");
  });
});

describe("requireClaudeCliVersion", () => {
  const dirs: string[] = [];
  afterEach(async () => { vi.useRealTimers(); resetClaudeVersionGate(); for (const d of dirs.splice(0)) await removeTempDir(d); });
  const cliFile = () => { const d = mkdtempSync(join(tmpdir(), "murage-ver-")); dirs.push(d); const p = join(d, "claude"); writeFileSync(p, "#!/bin/sh\n", { mode: 0o755 }); return p; };
  const runner = (answers: Array<string | null>) => {
    const calls: string[] = [];
    const run = ((cli: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      calls.push(cli);
      const answer = answers.shift();
      queueMicrotask(() => (answer === null || answer === undefined ? cb(new Error("timed out"), "") : cb(null, answer)));
    }) as unknown as typeof import("../procs.ts").execCli;
    return { run, calls };
  };

  it("probes an unchanged executable once, and again after it changes", async () => {
    const cli = cliFile();
    const { run, calls } = runner(["2.1.295 (Claude Code)", "2.1.279 (Claude Code)"]);
    await requireClaudeCliVersion(cli, {}, undefined, run);
    await requireClaudeCliVersion(cli, {}, undefined, run);
    expect(calls).toHaveLength(1);
    utimesSync(cli, new Date(), new Date(Date.now() + 5_000));
    await expect(requireClaudeCliVersion(cli, {}, undefined, run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
    expect(calls).toHaveLength(2);
  });

  it.each([null, "garbage", "2.1.291 (Claude Code)"])("blocks unqualified version %s", async answer => {
    const cli = cliFile();
    const { run } = runner([answer]);
    await expect(requireClaudeCliVersion(cli, {}, undefined, run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
  });

  it("blocks a failed probe and does not probe again for ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cli = cliFile();
    const { run, calls } = runner([null, "2.1.292 (Claude Code)"]);
    await expect(requireClaudeCliVersion(cli, {}, undefined, run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
    await expect(requireClaudeCliVersion(cli, {}, undefined, run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
    vi.setSystemTime(Date.now() + VERSION_FAILURE_BACKOFF_MS - 1_000);
    await expect(requireClaudeCliVersion(cli, {}, undefined, run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
    expect(calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2_000);
    await requireClaudeCliVersion(cli, {}, undefined, run);
    expect(calls).toHaveLength(2);
  });

  it("stops waiting the moment the turn is stopped", async () => {
    const cli = cliFile();
    const run = (() => { /* never answers */ }) as unknown as typeof import("../procs.ts").execCli;
    const stop = new AbortController();
    const waiting = requireClaudeCliVersion(cli, {}, stop.signal, run);
    stop.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it("keys a bare command by the file found on the spawn PATH", () => {
    const cli = cliFile();
    const before = claudeExecutableIdentity("claude", { PATH: dirname(cli) });
    expect(before).toContain(realpathSync(cli));
    utimesSync(cli, new Date(), new Date(Date.now() + 9_000));
    expect(claudeExecutableIdentity("claude", { PATH: dirname(cli) })).not.toBe(before);
  });
});

describe("claudeMountRecords and the double underscore rule (T75)", () => {
  const record = (engineName: string) => ({ engineName, mountId: `custom:${engineName}`, provenance: "custom" as const });
  it("splits mcp__a__b__c at the first joiner against exact record names", () => {
    const call = (mcpMounts: ReturnType<typeof record>[]) => ({ engine: "claude" as const, toolCall: { name: "mcp__a__b__c", input: {} }, mcpMounts });
    expect(resolveCall(call([record("a")]))).toMatchObject({ kind: "mcp", server: "a", tool: "b__c" });
    expect(resolveCall(call([record("a"), record("a__b")])).kind).toBe("unproven");
  });
  it("never records a name holding a double underscore", () => {
    const records = claudeMountRecords(["notes", "a__b"], undefined, new Set(["notes", "a__b"]));
    expect(records.map((r) => r.engineName)).toEqual(["notes"]);
  });
  it("maps the connector under either name and the built-ins to their own ids", () => {
    const ids = (key: string) => claudeMountRecords([key], key, new Set()).map((r) => r.mountId);
    expect(ids("murage_connectors")).toEqual(["own:connector"]);
    expect(ids("composio")).toEqual(["own:connector"]);
    expect(claudeMountRecords(["computer", "browser", "phone", "dweb"], undefined, new Set()).map((r) => r.mountId)).toEqual(["own:computer", "own:browser", "own:phone", "own:dweb"]);
  });
});

describe("Claude gate: overlay, in-project check, wrapper (Rules 63, 69, 74b)", () => {
  it("T90 a/e: the overlay asks about every bare tool, then the sensitive projection, and writes no hooks", () => {
    const settings = claudeIsolationSettings({}, tmpdir(), "linux") as { disableAllHooks?: boolean; hooks?: unknown; permissions?: { ask?: string[] } };
    const ask = settings.permissions?.ask ?? [];
    expect(ask.slice(0, 8)).toEqual(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob", "Bash"]);
    expect(ask.slice(8)).toEqual(claudeSensitiveAskRules());
    expect(ask.some((rule) => rule.startsWith("Read(") && rule.includes(".env"))).toBe(true);
    expect(ask.some((rule) => rule.startsWith("Bash("))).toBe(true);
    expect(settings.disableAllHooks).toBe(true);
    expect("hooks" in settings).toBe(false);
    expect((claudeIsolationSettings({}, tmpdir(), "win32") as { permissions: { ask: string[] } }).permissions.ask).toContain("PowerShell");
  });

  it("T47 Claude half: Windows spellings of the sensitive paths do not pass the in-project check", () => {
    for (const path of ["C:\\Users\\exampleuser\\.ssh\\id_rsa", ".\\.env", "src\\..\\.git\\config"]) {
      expect(inProjectCheck(path, tmpdir(), undefined, { platform: "win32", home: "C:\\Users\\exampleuser" }).ok).toBe(false);
    }
    expect(claudeInProjectAllow("Read", { file_path: "C:\\Users\\exampleuser\\.ssh\\id_rsa" }, tmpdir(), tmpdir(), "win32")).toBe(false);
  });

  it("09-A2/A3: a search that reaches a credentials file, and a Windows .env read, reach the verdict as a key-file hold", () => {
    const proj = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-claude-hold-")));
    try {
      writeFileSync(join(proj, "credentials.json"), "{}");
      writeFileSync(join(proj, "a.ts"), "x");
      expect(claudeInProjectAllow("Grep", { pattern: ".", path: proj, output_mode: "content" }, proj)).toBe(false);
      expect(claudeInProjectHold("Grep", { pattern: ".", path: proj, output_mode: "content" }, proj)).toEqual(expect.any(String));
      expect(claudeInProjectHold("Read", { file_path: join(proj, "a.ts") }, proj)).toBeUndefined();
      expect(claudeInProjectHold("Read", { file_path: "C:\\work\\project\\.env" }, proj, tmpdir(), "win32")).toEqual(expect.any(String));
    } finally {
      removeTempDirSync(proj);
    }
  });

  it("09-B1: the captured login-shell map hands Claude no credential-named variable but its own sign-in", () => {
    const map: Record<string, string | undefined> = { PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "a", GH_TOKEN: "b", AWS_SECRET_ACCESS_KEY: "c", ANTHROPIC_API_KEY: "d", CLAUDE_CODE_OAUTH_TOKEN: "e", EDITOR: "vi" };
    stripCapturedCredentialNames(map);
    expect(Object.keys(map).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "EDITOR", "HOME", "PATH"]);
  });

  it("answers no for a missing field, a secret in the body and a Bash call (the walker seam)", () => {
    const proj = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-claude-allow-")));
    try {
      expect(claudeInProjectAllow("Read", {}, proj)).toBe(false);
      expect(claudeInProjectAllow("Write", { file_path: join(proj, "x") }, proj)).toBe(false);
      expect(claudeInProjectAllow("Write", { file_path: join(proj, "x"), content: "OPENAI_API_KEY=abc" }, proj)).toBe(false);
      expect(claudeInProjectAllow("Write", { file_path: join(proj, ".env.example"), content: "PORT=1" }, proj)).toBe(true);
      // Astra BLOCK 6 (Rules 55, 63.1): a quiet allow never skips a required field
      expect(claudeInProjectAllow("Edit", { file_path: join(proj, "a.ts"), new_string: "x" }, proj)).toBe(false);
      expect(claudeInProjectAllow("Edit", { file_path: join(proj, "a.ts"), old_string: "y", new_string: "x" }, proj)).toBe(true);
      expect(claudeInProjectAllow("NotebookEdit", { notebook_path: join(proj, "n.ipynb") }, proj)).toBe(false);
      expect(claudeInProjectAllow("Read", { file_path: join(proj, "a.ts"), offset: "1" }, proj)).toBe(false);
      expect(claudeInProjectAllow("Bash", { command: "ls" }, proj)).toBe(false);
      expect(bashTargetsOf("ls")).toEqual({ available: false });
      writeFileSync(join(proj, ".env"), "K=1");
      expect(claudeInProjectAllow("Grep", { pattern: "K" }, proj)).toBe(false);
      expect(claudeInProjectAllow("Grep", { pattern: "K", path: "/" }, proj)).toBe(false);
      rmSync(join(proj, ".env"));
      expect(claudeInProjectAllow("Glob", { pattern: "*.ts" }, proj)).toBe(true);
    } finally {
      removeTempDirSync(proj);
    }
  });

  // Gap (e) of steps 1..3: the Windows Claude wrapper runs through Git Bash, named the way Claude finds it
  it("on Windows the wrapper's shell is the discovered Git Bash; no Git Bash runs on the PowerShell tool, POSIX with none refuses", async () => {
    const found = { gitBash: async (env: Record<string, string>) => env.CLAUDE_CODE_GIT_BASH_PATH ?? null };
    expect(await claudeExecShell("win32", { CLAUDE_CODE_GIT_BASH_PATH: "D:\\Tools\\Git\\bin\\bash.exe" }, 1, found)).toBe("D:\\Tools\\Git\\bin\\bash.exe");
    expect(await claudeExecShell("win32", {}, 1, found)).toBeNull();
    expect(await claudeExecShell("linux", {}, 1, { exists: (path) => path === "/usr/bin/bash" })).toBe("/usr/bin/bash");
    // WIN-NOBASH-DESIGN-r2 section 1: Windows with no Git Bash is never refused (powershell-inherit)
    expect(claudeShellRefusal("win32", null)).toBeNull();
    expect(claudeShellRefusal("win32", "C:\\Program Files\\Git\\bin\\bash.exe")).toBeNull();
    // Q6: macOS or Linux with none of /bin/bash, /usr/bin/bash, /bin/zsh refuses with fix-it copy
    const refusal = claudeShellRefusal("linux", null);
    expect(refusal?.refused).toBe(true);
    expect(refusal?.cause).toMatch(/needs bash or zsh.*\/bin\/bash, \/usr\/bin\/bash or \/bin\/zsh.*Install bash/);
    expect(refusal?.allow({ behavior: "allow" as const })).toEqual({ behavior: "deny", message: refusal?.cause });
    expect(claudeShellRefusal("linux", "/bin/bash")).toBeNull();
    expect(murageExecPrefix("win32")).not.toContain("\\");
    expect(murageExecPrefix("linux")).toBe(installMurageExec());
    // the one wrapper turns the Windows spellings into MSYS ones under Git Bash, and nowhere else
    expect(WRAPPER_SOURCE).toMatch(/MINGW\*\|MSYS\*\|CYGWIN\*\)/);
    expect(WRAPPER_SOURCE).toContain('cygpath -u -p');
  });

  it.skipIf(process.platform === "win32")("murage-exec: env file round trip, no shell evaluation, the turn's cwd, env -i", () => {
    const proj = realpathSync(mkdtempSync(join(tmpdir(), "murage-exec-proj-")));
    try {
      const wrapper = installMurageExec();
      expect(statSync(wrapper).mode & 0o777).toBe(0o755);
      expect(readFileSync(wrapper, "utf8")).toBe(WRAPPER_SOURCE);
      const marker = join(proj, "evaluated");
      const hostile = `$(touch ${marker}) \`touch ${marker}\` 'q' "d"\nnext line`;
      const file = writeExecEnvFile("t-exec", { PATH: process.env.PATH ?? "/usr/bin:/bin", HOSTILE: hostile, EMPTY: "" }, proj, "/bin/bash");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const run = (command: string, envFile = file) => spawnSync(wrapper, [command], { windowsHide: true, env: { MURAGE_EXEC_ENV_FILE: envFile, LEAK: "leaked" }, encoding: "utf8" });
      const out = run('printf "%s|%s|%s|%s" "$HOSTILE" "${EMPTY-unset}" "${LEAK-gone}" "$(pwd)"');
      expect(out.status).toBe(0);
      expect(out.stdout).toBe(`${hostile}||gone|${proj}`);
      expect(existsSync(marker)).toBe(false);
      expect(run("true", join(proj, "missing")).status).toBe(126);
    } finally {
      removeTempDirSync(proj);
    }
  });
});

useOutsideStoreFixture();
