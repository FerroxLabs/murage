import * as procs from "../procs.ts";
import * as botState from "../cloud-home/bot-state.ts";
import { antigravityMountRecords } from "./antigravity-relay.ts";
import { fluxRouteFor } from "../../shared/flux-route.ts";
vi.mock("../../shared/flux-route.ts", async (original) => {
  const actual = await original<typeof import("../../shared/flux-route.ts")>();
  return { ...actual, fluxRouteFor: vi.fn(actual.fluxRouteFor) };
});
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Antigravity driver contract tests, run against the scripted fake `agy` CLI
// in server/testing/fake-agy-cli.ts: normalize the print-mode stream-json turn
// into canonical events, and report availability from `agy --version`.
//
// The fake CLI is a shebang script Windows cannot exec directly;
// spawnCli resolves it to `node <script>`, so these run everywhere.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { HELD_RELAY_PID, holdBotRelay } from "../testing/held-relay-fixture.ts";
import { decorateOwnerTurnInstance, setOwnerTurnResolver } from "../harness/power-owner-adapter.ts";
import { relayHeld } from "./cli-mount-relay.ts";
import { ENGINE_STDERR_CAPTURE_CHARS } from "./acp/core.ts";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordMountedFixtureEvents as recordEvents, type EventRecorder } from "../testing/admitted-events.ts";
import {
  ANTIGRAVITY_BROWSER_MCP_KEY,
  ANTIGRAVITY_AGENTS_MCP_KEY,
  ANTIGRAVITY_COMPUTER_MCP_KEY,
  ANTIGRAVITY_PRINT_TIMEOUT,
  AntigravityDriver,
  antigravityAgentsMcpServer,
  antigravityComputerMcpServer,
  antigravityMcpServers,
  ANTIGRAVITY_CUSTOM_MCP_PREFIX,
  supportsAntigravityStreamInput,
  readAntigravityModelCatalog,
  parseAntigravityModelsOutput,
  catalogFromAgyList,
  STATIC_ANTIGRAVITY_MODELS,
} from "./antigravity.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { TURN_ASK_FENCE_RULES } from "../../shared/ask-wording.ts";
import { ASK_STOP_REASON } from "./ask-stop.ts";
import { W3 } from "../testing/sr11-words.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");

describe("Antigravity stream input compatibility", () => {
  it("P2 mounts the real browser proxy", () => {
    const browser={command:'node',args:['browser-proxy'],env:{MURAGE_BROWSER_TOKEN:'fixture'}};
    const servers=antigravityMcpServers({browser});
    expect(servers[ANTIGRAVITY_BROWSER_MCP_KEY]).toEqual(browser);
    expect(antigravityMountRecords(servers,{computer:ANTIGRAVITY_COMPUTER_MCP_KEY,agents:ANTIGRAVITY_AGENTS_MCP_KEY,browser:ANTIGRAVITY_BROWSER_MCP_KEY})).toContainEqual({engineName:ANTIGRAVITY_BROWSER_MCP_KEY,mountId:'own:browser',provenance:'own'});
    expect(antigravityMcpServers({})[ANTIGRAVITY_BROWSER_MCP_KEY]).toBeUndefined();
  });
  it("requires the release that introduced stream-JSON stdin", () => {
    expect(supportsAntigravityStreamInput("1.1.14")).toBe(false);
    expect(supportsAntigravityStreamInput("1.1.15")).toBe(true);
    expect(supportsAntigravityStreamInput("1.2.0-beta.1")).toBe(true);
    expect(supportsAntigravityStreamInput("not-semver")).toBe(false);
  });
});

describe("agy 1.4.3 model list", () => {
  it("uses unknown live ids with readable labels instead of stale fallback rows", () => {
    const catalog = catalogFromAgyList(parseAntigravityModelsOutput("gemini-fixture-next-high\t  \n"));
    expect(catalog).toEqual({ default: "gemini-fixture-next-high", source: "live", options: [
      { id: "gemini-fixture-next-high", label: "Gemini Fixture Next High" },
    ] });
    expect(catalogFromAgyList([{ id: "provider-fixture", label: "Chosen vendor label" }]).options[0].label).toBe("Chosen vendor label");
  });
  const live = "gemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-4-argon-high\tGemini 4 Argon (High)\nFetching available models...\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n";
  it("parses the CLI list and ignores progress lines", () => {
    expect(parseAntigravityModelsOutput(live).map(({ id }) => id)).toEqual(["gemini-4-argon-medium", "gemini-4-argon-high", "gpt-oss-120b-medium"]);
  });
  it("defaults to a model the CLI listed", () => {
    const catalog = catalogFromAgyList(parseAntigravityModelsOutput(live));
    expect(catalog.options.map(({ id }) => id)).toContain(catalog.default);
    expect(catalogFromAgyList(parseAntigravityModelsOutput("only-one\tOnly")).default).toBe("only-one");
  });
  it("static default is in the 1.4.3 list", () => {
    expect(STATIC_ANTIGRAVITY_MODELS.default).toBe("gemini-4-argon-high");
  });
});

describe("readAntigravityModelCatalog", () => {
  it("includes the confirmed Gemini 3.8 Flash variants without changing the default", () => {
    const catalog = readAntigravityModelCatalog({ HOME: join(tmpdir(), "murage-agy-missing-home") });
    expect(catalog.default).toBe("gemini-4-argon-high");
    // MAIN RULING 1114-MODELS-FRESH: the vendor now publishes this exact agy slug.
    expect(catalog.options.map(({ id }) => id)).toContain("gemini-3.1-pro-high");
    expect(catalog.options.filter(({ id }) => id.startsWith("gemini-3.8-flash-"))).toEqual([
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    ]);
  });

  it("returns the official list when settings are missing", () => {
    expect(readAntigravityModelCatalog({ HOME: join(tmpdir(), "murage-agy-missing-home") })).toEqual(
      STATIC_ANTIGRAVITY_MODELS,
    );
  });

  it("tags extra settings models as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-catalog-"));
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ customModels: [{ id: "local-gemini", displayName: "Local Gemini" }] }),
    );
    try {
      const catalog = readAntigravityModelCatalog({ HOME: home });
      expect(catalog.options.slice(0, STATIC_ANTIGRAVITY_MODELS.options.length)).toEqual(STATIC_ANTIGRAVITY_MODELS.options);
      expect(catalog.options.at(-1)).toEqual({ id: "local-gemini", label: "Local Gemini", custom: true });
    } finally {
      removeTempDirSync(home);
    }
  });
});

describe("Antigravity decodeConfig", () => {
  it("publishes the official installer for every supported platform", () => {
    expect(AntigravityDriver.install).toMatchObject({
      command: {
        darwin: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        win32: "irm https://antigravity.google/cli/install.ps1 | iex",
      },
    });
  });

  it("defaults to the agy binary and fullAuto on", () => {
    expect(AntigravityDriver.decodeConfig({})).toEqual({ cli: "agy", fullAuto: true });
    expect(AntigravityDriver.decodeConfig(undefined)).toEqual({ cli: "agy", fullAuto: true });
  });
  it("fullAuto defaults to true, only false when explicitly set", () => {
    expect(AntigravityDriver.decodeConfig({}).fullAuto).toBe(true);
    expect(AntigravityDriver.decodeConfig({ fullAuto: false }).fullAuto).toBe(false);
    expect(AntigravityDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
  });
  it("rejects invalid types (throws → shadow snapshot)", () => {
    expect(() => AntigravityDriver.decodeConfig({ cli: 5 })).toThrow(/invalid cli/);
    expect(() => AntigravityDriver.decodeConfig({ fullAuto: "yes" })).toThrow(/invalid fullAuto/);
  });
});

// 1.0.3: the turn spawn asks for the Windows engine job (procs.ts engineJob). engineJob answers only on Windows, so here it is
// a stand-in and every spawnCli job argument is recorded; the real spawnCli still runs (off Windows a job changes nothing).
// Each call names a fresh job, as engineJob does: on Windows spawnCli really creates the named job, and a second launch while a
// first (warm) one still holds the same name is refused with EEXIST by design (procs.ts createPipJob).
const jobProbe = vi.hoisted(() => ({ issued: [] as Array<{ name: string }>, jobs: [] as unknown[], badCli: null as string | null, hostPower: false, treeHeldOnce: false, lastPid: 0, treeUnconfirmed: false }));
// q1024-steerquar: the held relay's stand-in engine and mount children (testing/held-relay-fixture.ts HELD_RELAY_PID; a literal, as a mock factory may not import procs' importers).
const heldRelayPid = vi.hoisted(() => 2_000_000_017);
vi.mock("../procs.ts", async (original) => {
  const actual = await original<typeof import("../procs.ts")>();
  return {
    ...actual,
    // q1024-relayquar: the stand-in pid names no process, so it is "alive" here, or its hold would clear at once (cli-mount-relay.ts childGone).
    pidAlive: (pid: number) => pid === heldRelayPid || actual.pidAlive(pid),
    killCliTree: (...args: Parameters<typeof actual.killCliTree>) => { if (args[0].pid !== heldRelayPid) actual.killCliTree(...args); },
    awaitCliTreeStopped: (...args: Parameters<typeof actual.awaitCliTreeStopped>) => {
      if (args[0].pid === heldRelayPid) return Promise.resolve(false);
      // SR11 S-i (Stop row): a row can make every tree close read as unconfirmed (the child really ends; only the confirmation is missing)
      if (jobProbe.treeUnconfirmed) return actual.awaitCliTreeStopped(...args).then(() => false);
      // SR11 S-i: the turn child's tree reads as not confirmed stopped once (the engine's close is unconfirmed), then as itself
      if (jobProbe.treeHeldOnce && args[0].pid === jobProbe.lastPid) { jobProbe.treeHeldOnce = false; return Promise.resolve(false); }
      return actual.awaitCliTreeStopped(...args);
    },
    cliTreeStoppedSignal: (...args: Parameters<typeof actual.cliTreeStoppedSignal>) => args[0].pid === heldRelayPid ? new Promise<true>(() => {}) : actual.cliTreeStoppedSignal(...args),
    engineJob: () => { const job = { name: `Local\\murage-pip-eng-probe-${process.pid}-${jobProbe.issued.length}` }; jobProbe.issued.push(job); return job; },
    spawnCli: (...args: Parameters<typeof actual.spawnCli>) => { jobProbe.jobs.push(args[3]); return ((child) => { jobProbe.lastPid = child.pid ?? 0; return child; })(actual.spawnCli(...(jobProbe.badCli ? ([jobProbe.badCli, ...args.slice(1)] as typeof args) : args))); },
    // USAGE-1 (ruling U): a row can make the turn child read as a host-power refusal
    hostPowerRefused: (child: Parameters<typeof actual.hostPowerRefused>[0]) => jobProbe.hostPower || actual.hostPowerRefused(child),
  };
});

// STOP-NONACP: openAntigravityRelay is the await a Stop must be read after; the gate holds it open so the Stop lands inside it.
const relayGate = vi.hoisted(() => ({ hold: null as Promise<void> | null }));
vi.mock("./antigravity-relay.ts", async (original) => {
  const actual = await original<typeof import("./antigravity-relay.ts")>();
  return {
    ...actual,
    openAntigravityRelay: async (...args: Parameters<typeof actual.openAntigravityRelay>) => {
      if (relayGate.hold) await relayGate.hold;
      return actual.openAntigravityRelay(...args);
    },
  };
});

describe("Antigravity turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async (fullAuto = true) => {
    instance = await AntigravityDriver.create({
      instanceId: "agy-test",
      displayName: "Antigravity Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_AGY_DUMP;
    delete process.env.FAKE_AGY_VERSION;
    recorder?.stop();
    await instance?.dispose();
  });

  it("shows a not-found failure after one launch and leaves resending to the owner", async () => {
    const message = "[404 Not Found] Requested entity was not found.";
    vi.stubEnv("FAKE_AGY_RESULT_FAILED", JSON.stringify({ message }));
    vi.stubEnv("FAKE_AGY_TOOL_CALLS", "[]");
    const launches = vi.spyOn(procs, "spawnCli");
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "one-launch", text: "go", routeAsks: true });
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(launches.mock.calls.filter(([, args]) => args.includes("--input-format"))).toHaveLength(1);
      expect(done).toMatchObject({ ok: false, stopReason: "FAILED" });
      expect(recorder.events.filter(e => e.type === "runtime.error")).toMatchObject([{ message: expect.stringContaining(message) }]);
    } finally { launches.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("P1 retains exact native parameters on ACTIVE tools", async () => {
    const input={command:'printf "exact  bytes"',cwd:'/fixture',nested:{keep:['a','b']}};
    process.env.FAKE_AGY_TOOL_CALLS=JSON.stringify([{name:'run_command',args:input}]);
    try{
      await create();const sent=await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:'p1-agy',text:'fixture'});
      await recorder.until(e=>e.type==='turn.completed'&&e.turnId===sent.turnId);
      expect(recorder.events.find(e=>e.type==='item.started'&&e.itemType==='tool'&&e.origin==='engine')).toMatchObject({input});
    }finally{delete process.env.FAKE_AGY_TOOL_CALLS;}
  });

  it("R3 reviewer witness: antigravity text hi reaches a URL decision before the engine prompt", async () => {
    await create();
    vi.mocked(fluxRouteFor).mockClear();
    const observed: number[] = [];
    const spawn = procs.spawnCli;
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      const write = child.stdin.end;
      child.stdin.end = ((...params: unknown[]) => {
        try {
          const frame = JSON.parse(String(params[0]));
          if (frame.event === "user") observed.push(vi.mocked(fluxRouteFor).mock.calls.length);
        } catch { /* non-prompt control bytes */ }
        return Reflect.apply(write, child.stdin, params);
      }) as typeof write;
      return child;
    });
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "r3-antigravity", text: "hi" });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      expect(fluxRouteFor).toHaveBeenCalled();
      expect(observed).toHaveLength(1);
      expect(observed[0]).toBeGreaterThan(0);
    } finally { spy.mockRestore(); }
  });

  it("reports exactly one usage total for each of two turns",async()=>{
    await create();
    for(let n=0;n<2;n++){const sent=await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId:"usage-two",text:"hi",model:"gemini-3.1-pro-high"});await recorder.until(e=>e.type==="turn.completed"&&e.turnId===sent.turnId);}
    const completed=recorder.events.filter(e=>e.type==="turn.completed");expect(completed).toHaveLength(2);
    for(const event of completed)expect(event).toMatchObject({ok:true,usage:{input:105,output:20}});
  });

  it("normalizes a full print-mode turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-happy", text: "hi", model: "gemini-3.1-pro-high" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(jobProbe.issued.length).toBeGreaterThan(0);
    expect(jobProbe.jobs).toContainEqual(jobProbe.issued.at(-1)); // the turn CLI was started in the engine job

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "item.started", // tool ACTIVE
      "item.completed", // tool DONE
      "thread.token-usage.updated", // agent_response usage
      "content.delta", // result.response
      "item.completed", // assistant_text
      "thread.token-usage.updated", // result usage
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "antigravityAgent")).toBe(true);

    const session = recorder.events.find((e) => e.type === "session.started")!;
    expect((session as any).sessionId).toBe("conv-fake-123");

    expect(recorder.events.find(e=>e.type==='item.started'&&e.itemType==='tool'&&e.origin==='engine')).toMatchObject({input:{}});
    const tool = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "tool")!;
    expect((tool as any).ok).toBe(true);

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 105, output: 20 });

    const text = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")!;
    expect((text as any).text).toBe("done from fake agy");

    const done = recorder.events.at(-1)!;
    // result.usage is the turn total (the per-step figures precede it)
    expect(done).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 105, output: 20 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("settles a user Stop as cancelled with no runtime error, never exit_before_result (STOP1)", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-stop-"));
    const readyFile = join(home, "ready");
    instance = await AntigravityDriver.create({
      instanceId: "agy-stop",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_DELAY_MS: "10000", FAKE_AGY_READY_FILE: readyFile },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop", text: "hold" });
      await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
      await instance.adapter.interruptTurn("t-stop");
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", turnId, ok: true, stopReason: "cancelled" });
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
      expect(instance.adapter.hasSession("t-stop")).toBe(false);
    } finally {
      removeTempDirSync(home);
    }
  }, 10_000);

  // SR11 S-i (MAIN-RULING n4:22120, words n4:22121 (A)): an engine whose close is not confirmed says so with the way out (a new chat, or a
  // restart when something else has to wait), and names no Stop: nobody pressed one here. Entry: adapter.sendTurn, the driver's own close.
  it("SR11 S-i: an engine close that is not confirmed tells the chat it stays busy and how to carry on, naming no Stop", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-sr11-"));
    instance = await AntigravityDriver.create({ instanceId: "agy-sr11", displayName: undefined, environment: { HOME: home }, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    recorder = recordEvents(instance.adapter);
    jobProbe.treeHeldOnce = true;
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sr11", text: "hello" });
      await expect.poll(() => (recorder.events.find((e) => e.type === "runtime.error") as any)?.message, { timeout: 8_000 }).toBe(W3("Antigravity"));
      expect(jobProbe.treeHeldOnce).toBe(false);
    } finally {
      jobProbe.treeHeldOnce = false;
      removeTempDirSync(home);
    }
  }, 10_000);

  // SR11 S-i (antigravity.ts child close, tree close unconfirmed): the chat says W3 with the engine named and no Stop.
  it("SR11 S-i: a child whose tree close is never confirmed says the engine-named not-closed sentence, with no Stop in it", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-unconfirmed-"));
    const readyFile = join(home, "ready");
    instance = await AntigravityDriver.create({
      instanceId: "agy-unconfirmed",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_DELAY_MS: "10000", FAKE_AGY_READY_FILE: readyFile },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    jobProbe.treeUnconfirmed = true;
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unconfirmed", text: "hold" });
      await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
      void instance.adapter.interruptTurn("t-unconfirmed").catch(() => {});
      const closing: any = await recorder.until((e) => e.type === "runtime.error");
      expect(closing.message).toBe(W3("Antigravity")); expect(closing.message).not.toMatch(/Stop/);
    } finally {
      jobProbe.treeUnconfirmed = false;
      removeTempDirSync(home);
    }
  }, 15_000);

  // CLOSE-STOP source: the server settles a turn only through the source its send was admitted under, so an end made outside the send keeps it.
  for (const end of ["quit", "Stop"] as const) {
    it(`CLOSE-STOP ${end}: the turn end carries the source the turn was sent under`, async () => {
      const home = mkdtempSync(join(tmpdir(), "murage-agy-source-"));
      const readyFile = join(home, "ready");
      instance = await AntigravityDriver.create({
        instanceId: "agy-source",
        displayName: undefined,
        environment: { HOME: home, FAKE_AGY_DELAY_MS: "10000", FAKE_AGY_READY_FILE: readyFile },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      const source = { admission: "close-end-source" } as never;
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "hold", sourceContext: source });
        await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
        if (end === "quit") await instance.dispose(); else await instance.adapter.interruptTurn("t-close-source");
        await vi.waitFor(() => expect(ends).toHaveLength(1));
      } finally { off(); removeTempDirSync(home); }
      expect(ends).toEqual([source]);
    }, 10_000);
  }

  // CLOSE-STOP-1014: a turn only the close (quit, restart) ended reads as the engine closing, never as the owner's Stop.
  for (const stopFirst of [false, true]) {
    it(`CLOSE-STOP ${stopFirst ? "Stop then quit: the owner's Stop, once, with no error" : "quit alone: the engine closing, delivered before dispose resolves"}`, async () => {
      const home = mkdtempSync(join(tmpdir(), "murage-agy-close-"));
      const readyFile = join(home, "ready");
      instance = await AntigravityDriver.create({
        instanceId: "agy-close",
        displayName: undefined,
        environment: { HOME: home, FAKE_AGY_DELAY_MS: "10000", FAKE_AGY_READY_FILE: readyFile },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      recorder = recordEvents(instance.adapter);
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close", text: "hold" });
        await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
        if (stopFirst) await instance.adapter.interruptTurn("t-close");
        await instance.dispose();
        const ends = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
        const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId).map((e: any) => e.message);
        if (stopFirst) {
          expect(ends).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
          expect(errors).toEqual([]);
        } else {
          expect(ends).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
          expect(errors).toEqual([expect.stringContaining("closed")]);
          expect(errors[0]).toContain("before it finished its reply");
        }
      } finally {
        removeTempDirSync(home);
      }
    }, 20_000); // Windows: the job stop alone takes about 8 s here (same before CLOSE-STOP), as the Codex close tests allow
  }

  it("a child that dies before result without a Stop still settles exit_before_result with an error", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-crash-"));
    instance = await AntigravityDriver.create({
      instanceId: "agy-crash",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_CRASH_BEFORE_RESULT: "1" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-crash", text: "go" });
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: false, stopReason: "exit_before_result" });
      const errors = recorder.events.filter((e) => e.type === "runtime.error").map((e) => (e as any).message as string);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^Antigravity( Test)? closed \(exit code 3\) before it finished its reply/);
      expect(errors[0]).toContain("simulated crash");
    } finally {
      removeTempDirSync(home);
    }
  }, 10_000);

  // Print mode cannot ask, so at Auto and under Murage's Full access stop line
  // (server/stop-line.ts) this engine skips agy's own permissions only with
  // Murage's relay hook in front of every tool (antigravity-relay.ts, its
  // `--log-file` read before the prompt). Without routeAsks or the stop line the
  // instance's own setting stands.
  it("M304 Antigravity never combines full room replay with an unconfirmed conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-room-"));
    const dump = join(dir, "turn.json");
    process.env.FAKE_AGY_DUMP = dump;
    try {
      await create(false);
      for (const room of [true, false]) {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-conversation",
          resumeCursor: "conv-fake-123", text: room ? "earlier row\npeer reply" : "direct",
          ...(room ? { roomMember: true as const, roomResumeText: "peer reply" } : {}) });
        expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
        const { argv, prompt } = JSON.parse(readFileSync(dump, "utf8"));
        expect(argv.includes("--conversation")).toBe(!room);
        expect(prompt).toContain(room ? "earlier row\npeer reply" : "direct");
      }
    } finally { await removeTempDir(dir); }
  });

  it("routeAsks runs a skip-all instance through the relay, and leaves an asking one in accept-edits", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-enforce-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    try {
      for (const fullAuto of [false, true]) {
        if (fullAuto) { recorder.stop(); await instance.dispose(); }
        await create(fullAuto);
        for (const [turn, enforced] of [false, true, false].entries()) {
          const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
            threadId: `t-enforce-${fullAuto}-${turn}`, text: "hi",
            ...(enforced ? { routeAsks: true as const } : {}),
          });
          await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
          const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
          expect(argv.includes("--dangerously-skip-permissions")).toBe(fullAuto);
          expect(argv.includes("accept-edits")).toBe(!fullAuto);
          expect(argv.includes("--log-file")).toBe(fullAuto && enforced);
        }
      }
    } finally { await removeTempDir(scratch); }
  });

  it.each([true, false] as const)("under the stop line skips agy's permissions only with the relay hook (stopLine %s)", async (stopLine) => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-stop-line-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    await create();
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-stop-line-${stopLine}`, text: "go", ...(stopLine ? { stopLine: true as const } : {}) });
      await recorder.until((event) => event.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv).toContain("--dangerously-skip-permissions");
      expect(seen.argv.includes("--log-file")).toBe(stopLine);
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("never skips permissions for an Ask bot; an Auto bot goes through the relay", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-route-asks-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    await create();
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-route-asks", text: "go", routeAsks: true, askLevel: true });
      await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-route-asks");
      const ask = JSON.parse(readFileSync(dump, "utf8"));
      expect(ask.argv).toContain("accept-edits");
      expect(ask.argv).not.toContain("--dangerously-skip-permissions");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-route-auto", text: "go", routeAsks: true });
      await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-route-auto");
      const auto = JSON.parse(readFileSync(dump, "utf8"));
      expect(auto.argv).toContain("--dangerously-skip-permissions");
      expect(auto.argv).toContain("--log-file");
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("sends a Windows-sized room prompt over stdin instead of argv", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-long-prompt-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    await create();
    const system = `room instructions\n${"context-0123456789".repeat(8_000)}`;
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-long-prompt",
        text: "review the video",
        system,
        model: "gemini-3.1-pro-high",
      });
      await recorder.until((event) => event.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      // q1024-toolgaps2: no agents server is mounted on this turn, so the rule line is the fenced-block one
      expect(seen.prompt).toBe(`${system}\n\n${TURN_ASK_FENCE_RULES}\n\nreview the video`);
      expect(seen.argv).toContain("--input-format");
      expect(seen.argv).not.toContain("--print");
      expect(JSON.stringify(seen.argv)).not.toContain("room instructions");
      expect(JSON.stringify(seen.argv).length).toBeLessThan(8_000);
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("runs a turn on activity alone: agy's own print timeout is out of reach and the driver arms no clock of its own", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-no-cap-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    await create();
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-cap", text: "go" });
      await recorder.until((event) => event.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const at = seen.argv.indexOf("--print-timeout");
      expect(at).toBeGreaterThan(-1);
      expect(seen.argv[at + 1]).toBe(ANTIGRAVITY_PRINT_TIMEOUT);
      // beyond the longest silence limit an owner can set (24 hours), so the
      // thread's silence watch is always what stops a quiet turn
      expect(Number(/^(\d+)h$/.exec(ANTIGRAVITY_PRINT_TIMEOUT)?.[1])).toBeGreaterThan(24);
      // no fixed per-turn deadline (the old 11-minute backstop)
      expect(timers.mock.calls.filter(([, ms]) => typeof ms === "number" && ms >= 60_000)).toEqual([]);
    } finally {
      timers.mockRestore();
      await removeTempDir(scratch);
    }
  });

  it("reports agy steps the chat does not show as activity, so the silence watch sees the turn working", async () => {
    process.env.FAKE_AGY_EXTRA_STEPS = "1";
    try {
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live", text: "go" });
      await recorder.until((event) => event.type === "turn.completed");
      // planner, the response step, then two growths of it; repeats add nothing
      expect(recorder.events.filter((e) => e.type === "item.updated")).toHaveLength(4);
      expect(recorder.events.filter((e) => e.type === "item.updated").every((e) => (e as any).itemType === "reasoning" && (e as any).tokens === null)).toBe(true);
    } finally {
      delete process.env.FAKE_AGY_EXTRA_STEPS;
    }
  });

  it("reports nothing for a step line written after the result, so a closing child never feeds the next turn's silence watch", async () => {
    process.env.FAKE_AGY_POST_RESULT_STEP = "1";
    try {
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-after", text: "go" });
      await recorder.until((event) => event.type === "turn.completed");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const done = recorder.events.findIndex((event) => event.type === "turn.completed");
      expect(recorder.events.slice(done + 1).filter((event) => event.type === "item.updated")).toEqual([]);
    } finally {
      delete process.env.FAKE_AGY_POST_RESULT_STEP;
    }
  });

  it("a Stop that lands while the engine version is still being read ends the turn before it starts", async () => {
    instance = await AntigravityDriver.create({
      instanceId: "agy-early-stop",
      displayName: undefined,
      environment: { FAKE_AGY_VERSION_DELAY_MS: "800" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-early", text: "go" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await instance.adapter.interruptTurn("t-early");
    const { turnId } = await sent;
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.some((e) => e.type === "turn.started")).toBe(false);
  });

  describe("STOP-NONACP: a Stop while the relay opens", () => {
    const withRelayHeld = async (kind: "Stop" | "Stop All" | "dispose" | "none", threadId: string) => {
      const home = mkdtempSync(join(tmpdir(), "murage-agy-relay-stop-"));
      const readyFile = join(home, "dump.json");              // the fake agy dumps its argv on every run; only a turn run carries the skip-permissions flag
      instance = await AntigravityDriver.create({
        instanceId: "agy-relay-stop",
        displayName: undefined,
        environment: { HOME: home, FAKE_AGY_DUMP: readyFile },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      recorder = recordEvents(instance.adapter);
      let release!: () => void;
      relayGate.hold = new Promise<void>((resolve) => { release = resolve; });
      try {
        // a relay turn: Full access under the stop line
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", stopLine: true });
        await new Promise((resolve) => setTimeout(resolve, 200));          // past the version read, inside the relay open
        if (kind === "Stop") await instance.adapter.interruptTurn(threadId);
        else if (kind === "Stop All") await instance.adapter.stopAll!();
        const disposing = kind === "dispose" ? instance.dispose() : null;
        release();
        const { turnId } = await sending;
        await disposing;
        return { turnId, readyFile, home };
      } finally { relayGate.hold = null; release(); }
    };

    it.each(["Stop", "Stop All"] as const)("%s: settles cancelled, spawns no agy and writes nothing to it", async (kind) => {
      const { turnId, readyFile, home } = await withRelayHeld(kind, `t-relay-${kind === "Stop" ? "stop" : "stopall"}`);
      try {
        const done = await recorder.until((e) => e.type === "turn.completed");
        expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
        expect(recorder.events.filter((e) => e.turnId === turnId).map((e) => e.type)).toEqual(["turn.completed"]);   // one receipt: a pre-prompt Stop emits no turn.started on either branch (antigravity.test.ts:449 pin)
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(existsSync(readyFile) && JSON.parse(readFileSync(readyFile, "utf8")).argv.includes("--dangerously-skip-permissions")).toBe(false);   // no turn was spawned
        expect(recorder.events.some((e) => e.type === "item.updated" || e.type === "content.delta")).toBe(false);
        expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
        expect(instance.adapter.hasSession(`t-relay-${kind === "Stop" ? "stop" : "stopall"}`)).toBe(false);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    // CLOSE-STOP-1014: the dispose is read again after the relay open (listeners are cleared by the dispose, so only the spawn is observable)
    it("a dispose while the relay opens spawns no agy and writes nothing to it", async () => {
      const { readyFile, home } = await withRelayHeld("dispose", "t-relay-dispose");
      try {
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(existsSync(readyFile) && JSON.parse(readFileSync(readyFile, "utf8")).argv.includes("--dangerously-skip-permissions")).toBe(false);
        expect(instance.adapter.hasSession("t-relay-dispose")).toBe(false);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("control: with no Stop the same relay turn spawns agy and runs to its end", async () => {
      const { turnId, readyFile, home } = await withRelayHeld("none", "t-relay-control");
      try {
        const done = await recorder.until((e) => e.type === "turn.completed");
        // (the fake agy's relay turn ends on its own: it runs a tool without the check; the point is that the turn was spawned)
        expect(done).toMatchObject({ turnId, ok: true });
        expect(JSON.parse(readFileSync(readyFile, "utf8")).argv).toContain("--dangerously-skip-permissions");
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);
  });

  // STOP-NONACP s4 (design r3 + r3.1 + Astra r4 items 5 and 6): an asked Stop ends a turn that has not spawned as the stopped pair,
  // a dispose nobody asked ends it as the engine closing, and both are read after every await (version, relay open). Antigravity's
  // ruled pre-prompt shape stands: one turn.completed and no turn.started. Each row asserts what was delivered BEFORE dispose resolved.
  describe("STOP-NONACP s4: gate rows", () => {
    type Seen = { type: string; ok?: unknown; stopReason?: unknown; message?: unknown; disposeDone: boolean };
    const gateInstance = async (name: string, environment: Record<string, string>) => {
      const home = mkdtempSync(join(tmpdir(), `murage-agy-${name}-`));
      instance = await AntigravityDriver.create({
        instanceId: `agy-${name}`,
        displayName: undefined,
        environment: { HOME: home, ...environment },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      recorder = recordEvents(instance.adapter);
      // snapshots taken inside emit, so "before dispose resolved" is read at the event, not after the fact
      const state = { disposeDone: false };
      const seen: Seen[] = [];
      instance.adapter.onEvent((event: any) => {
        if (event.type === "runtime.error" || event.type === "turn.completed" || event.type === "turn.started") {
          seen.push({ type: event.type, ok: event.ok, stopReason: event.stopReason, message: event.message, disposeDone: state.disposeDone });
        }
      });
      return { home, seen, state };
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const shape = (seen: Seen[]) => seen.map((s) => (s.type === "turn.completed" ? `${s.type}:${s.ok}:${s.stopReason}` : s.type));

    it("A1 dispose while the relay opens spawns no agy and ends engine-closing before dispose resolves (M8e)", async () => {
      const dump = join(tmpdir(), `murage-agy-a1-${process.pid}-${Date.now()}.json`);
      const { home, seen, state } = await gateInstance("a1", { FAKE_AGY_DUMP: dump });
      let release!: () => void;
      relayGate.hold = new Promise<void>((resolve) => { release = resolve; });
      const spawnsBefore = jobProbe.jobs.length;
      try {
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a1", text: "go", stopLine: true });
        await sleep(200);                                       // past the version read, inside the relay open
        const disposing = instance.dispose().then(() => { state.disposeDone = true; });
        release();
        await sending;
        await disposing;
        expect(shape(seen)).toEqual(["runtime.error", "turn.completed:false:exit_before_result"]);   // engine-closing, no turn.started, never "disposed"
        expect(String(seen[0]!.message)).toMatch(/closed/);
        expect(seen.every((s) => s.disposeDone === false)).toBe(true);
        expect(jobProbe.jobs.length).toBe(spawnsBefore);        // no agy spawned
        expect(existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).argv.includes("--dangerously-skip-permissions")).toBe(false);
        expect(instance.adapter.hasSession("t-a1")).toBe(false);
      } finally { relayGate.hold = null; release(); removeTempDirSync(home); rmSync(dump, { force: true }); }
    }, 15_000);

    it.each(["Stop", "Stop All"] as const)("A2 %s during versionForTurn then an unsupported CLI: the pair, no error card (M8f)", async (kind) => {
      const { home, seen } = await gateInstance("a2", { FAKE_AGY_VERSION_DELAY_MS: "800", FAKE_AGY_VERSION: "1.1.14" });
      try {
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a2", text: "go" });
        await sleep(150);
        if (kind === "Stop") await instance.adapter.interruptTurn("t-a2"); else await instance.adapter.stopAll!();
        const { turnId } = await sending;
        await recorder.until((e) => e.type === "turn.completed");
        expect(shape(seen)).toEqual(["turn.completed:true:cancelled"]);      // the pair, not unsupported_cli, no runtime.error card
        expect(recorder.events.filter((e) => e.turnId === turnId && e.type === "turn.completed")).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("A2b dispose during versionForTurn then an unsupported CLI: engine-closing before dispose resolves, no version card", async () => {
      const { home, seen, state } = await gateInstance("a2b", { FAKE_AGY_VERSION_DELAY_MS: "800", FAKE_AGY_VERSION: "1.1.14" });
      try {
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a2b", text: "go" });
        await sleep(150);
        const disposing = instance.dispose().then(() => { state.disposeDone = true; });
        await sending;
        await disposing;
        expect(shape(seen)).toEqual(["runtime.error", "turn.completed:false:exit_before_result"]);
        expect(String(seen[0]!.message)).toMatch(/closed/);
        expect(String(seen[0]!.message)).not.toMatch(/agy update/);
        expect(seen.every((s) => s.disposeDone === false)).toBe(true);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("control: with no stop an unsupported CLI still shows its version card and one receipt", async () => {
      const { home, seen } = await gateInstance("a2c", { FAKE_AGY_VERSION: "1.1.14" });
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a2c", text: "go" });
        await recorder.until((e) => e.type === "turn.completed");
        expect(shape(seen)).toEqual(["runtime.error", "turn.completed:false:unsupported_cli"]);
        expect(String(seen[0]!.message)).toMatch(/1\.1\.15\+.*agy update/);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it.each(["Stop", "Stop All"] as const)("A3 %s before spawn: the pair, spawn count 0", async (kind) => {
      const { home, seen } = await gateInstance("a3", { FAKE_AGY_VERSION_DELAY_MS: "800" });
      const spawnsBefore = jobProbe.jobs.length;
      try {
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a3", text: "go" });
        await sleep(150);
        if (kind === "Stop") await instance.adapter.interruptTurn("t-a3"); else await instance.adapter.stopAll!();
        await sending;
        await recorder.until((e) => e.type === "turn.completed");
        await sleep(300);
        expect(shape(seen)).toEqual(["turn.completed:true:cancelled"]);
        expect(jobProbe.jobs.length).toBe(spawnsBefore);
        expect(instance.adapter.hasSession("t-a3")).toBe(false);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    // memred3: a room's cancelled dispatch asks for the exact turn's close after the handback (index.ts acceptedRoomCleanupFailed:
    // interruptTurn, then awaitTurnTeardown). A turn a Stop ended while starting spawned nothing, so that close is confirmed, never
    // "restart Murage before continuing"; the next message starts a turn and no engine process is left.
    it("memred3: a Stop before the engine process exists, 20 times: the exact turn's close confirms, the next message runs, no process is left", async () => {
      const { home } = await gateInstance("memred3", {});
      const spawnsBefore = jobProbe.jobs.length;
      const threadId = "t-memred3-early";
      try {
        for (let round = 0; round < 20; round++) {
          const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: `go ${round}` });
          void instance.adapter.interruptTurn(threadId).catch(() => {});
          const { turnId } = await sent;
          expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
          const stopped = await instance.adapter.interruptTurn(threadId, turnId).catch((error: unknown) => ({ closeConfirmed: false, reason: String(error) }));
          const closeConfirmed = (stopped as { closeConfirmed?: boolean } | undefined)?.closeConfirmed === true
            || (await instance.adapter.awaitTurnTeardown?.(threadId, turnId))?.closeConfirmed === true;
          expect({ round, closeConfirmed }).toEqual({ round, closeConfirmed: true });
          expect(instance.adapter.hasSession(threadId)).toBe(false);
        }
        expect(jobProbe.jobs.length).toBe(spawnsBefore);
        const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "the next message" });
        expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
        await instance.adapter.stopAll!();
        expect(jobProbe.jobs.length).toBeGreaterThan(spawnsBefore);
        expect(() => process.kill(jobProbe.lastPid, 0)).toThrow();
        expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 60_000);

    it("H115 Stop releases a turn waiting for the Cloud login epoch", async () => {
      const { home } = await gateInstance("cloud-epoch-stop", {});
      const priorRole = process.env.MURAGE_CLOUD_ROLE;
      const restoreRole = () => {
        if (priorRole === undefined) delete process.env.MURAGE_CLOUD_ROLE;
        else process.env.MURAGE_CLOUD_ROLE = priorRole;
      };
      let finishProbe!: (state: botState.BotStateQuery) => void;
      const probe = new Promise<botState.BotStateQuery>(resolve => { finishProbe = resolve; });
      const query = vi.spyOn(botState, "queryCloudBotState").mockReturnValue(probe);
      const beforeSubmit = vi.fn();
      const threadId = "cloud-epoch-stop";
      try {
        expect((await instance.snapshot()).state).toBe("available");
        process.env.MURAGE_CLOUD_ROLE = "home";
        const sending = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "first", beforeSubmit,
          warmIdentity: { botId: "fixture-bot", audience: "owner" } });
        void sending.catch(() => {});
        await vi.waitFor(() => expect(query).toHaveBeenCalledWith("fixture-bot"));
        await instance.adapter.interruptTurn(threadId);
        const first = await Promise.race([sending, sleep(1_500).then(() => null)]);
        expect(first, "Stopped turn still waits for the login-epoch read").not.toBeNull();
        const stoppedEvents = () => recorder.events.filter(e => e.turnId === first!.turnId);
        expect(stoppedEvents(), "The stopped turn emits exactly one cancellation receipt").toEqual([
          expect.objectContaining({ type: "turn.completed", ok: true, stopReason: "cancelled" }),
        ]);
        expect(await instance.adapter.interruptTurn(threadId, first!.turnId)).toEqual({ closeConfirmed: true });

        restoreRole();
        const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "next" });
        expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
        finishProbe({ tombstoned: false, engines: {} });
        await probe;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(beforeSubmit, "The stopped turn cannot submit after the shared probe answers").not.toHaveBeenCalled();
        expect(stoppedEvents()).toHaveLength(1);
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        finishProbe({ tombstoned: false, engines: {} });
        restoreRole();
        query.mockRestore();
        await instance.dispose();
        removeTempDirSync(home);
      }
    }, 15_000);

    it("A4 live child dispose: the closing ending is delivered before dispose resolves, once", async () => {
      const home0 = mkdtempSync(join(tmpdir(), "murage-agy-a4-ready-"));
      const readyFile = join(home0, "ready");
      const { home, seen, state } = await gateInstance("a4", { FAKE_AGY_DELAY_MS: "10000", FAKE_AGY_READY_FILE: readyFile });
      const spawnsBefore = jobProbe.jobs.length;
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-a4", text: "hold" });
        await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
        expect(jobProbe.jobs.length).toBe(spawnsBefore + 1);
        const disposing = instance.dispose().then(() => { state.disposeDone = true; });
        await disposing;
        expect(shape(seen)).toEqual(["turn.started", "runtime.error", "turn.completed:false:exit_before_result"]);
        expect(seen.filter((s) => s.type !== "turn.started").every((s) => s.disposeDone === false)).toBe(true);
        expect(String(seen[1]!.message)).toMatch(/closed/);
        expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
      } finally { removeTempDirSync(home); removeTempDirSync(home0); }
    }, 20_000);

    // USAGE-1 antigravity (MurageMain ruling B, 11-08): the usage agy last reported rides the Stop and dispose endings; a result that arrives brings the one usage.
    // The fake writes the per-step usage (input 100 + cache 5, output 20), then waits with no result (FAKE_AGY_HOLD_AFTER_USAGE).
    it("USAGE-1 antigravity an asked Stop after the step usage: the cancelled ending carries the last reported usage, once", async () => {
      const { home, seen } = await gateInstance("u1s", { FAKE_AGY_HOLD_AFTER_USAGE: "1" });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1s", text: "go" });
        await recorder.until((e) => e.type === "thread.token-usage.updated" && e.turnId === turnId);
        await instance.adapter.interruptTurn("t-u1s");
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(shape(seen)).toEqual(["turn.started", "turn.completed:true:cancelled"]);
        const done = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(done).toHaveLength(1);
        expect(done[0]).toMatchObject({ ok: true, stopReason: "cancelled", usage: { input: 105, output: 20 } });
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("USAGE-1 antigravity dispose after the step usage: the engine-closing ending carries the last reported usage before dispose resolves", async () => {
      const { home, seen, state } = await gateInstance("u1d", { FAKE_AGY_HOLD_AFTER_USAGE: "1" });
      const endings: Array<{ usage: unknown; stopReason: unknown; disposeDone: boolean }> = [];
      instance.adapter.onEvent((event: any) => { if (event.type === "turn.completed") endings.push({ usage: event.usage, stopReason: event.stopReason, disposeDone: state.disposeDone }); });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1d", text: "go" });
        await recorder.until((e) => e.type === "thread.token-usage.updated" && e.turnId === turnId);
        await instance.dispose().then(() => { state.disposeDone = true; });
        expect(shape(seen)).toEqual(["turn.started", "runtime.error", "turn.completed:false:exit_before_result"]);
        expect(endings).toEqual([{ usage: { input: 105, output: 20 }, stopReason: "exit_before_result", disposeDone: false }]);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("USAGE-1 antigravity no double count: a result that arrives brings the one usage, its own", async () => {
      const { home } = await gateInstance("u1r", { FAKE_AGY_RESULT_OUTPUT: "77" });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1r", text: "go" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        const done = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(done).toHaveLength(1);
        expect((done[0] as any).usage).toEqual({ input: 105, output: 77 }); // the result's total, not the step's {105, 20}, never both
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    // USAGE-1 antigravity (MurageMain ruling U, 11-08): every ending after the turn ran carries the usage agy already reported, once:
    // the Ask-stop halt, a child that crashed on its own, and the gate's settleOutstanding after a drain timeout. A spawn error and a
    // host-power refusal carry none. (a) to (d) below.
    const onlyEnding = (turnId: string) => {
      const done = recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toHaveLength(1);
      return done[0] as any;
    };

    it("USAGE-1 antigravity (a) Ask-stop halt after a step usage: the ask-stop ending carries the last reported usage, once", async () => {
      const { home } = await gateInstance("u1a", { FAKE_AGY_USAGE_FIRST: "1", FAKE_AGY_HOLD_AFTER_USAGE: "1" });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1a", text: "go", routeAsks: true, askLevel: true });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        await sleep(300); // a second ending, or a late result, would show here
        const done = onlyEnding(turnId);
        expect(done).toMatchObject({ ok: true, stopReason: ASK_STOP_REASON, usage: { input: 105, output: 20 } });
        expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("USAGE-1 antigravity (b) self-crash after a step usage (the child exits on its own, nobody asked, no dispose): the ending carries the usage, once", async () => {
      const { home } = await gateInstance("u1c", { FAKE_AGY_CRASH_AFTER_USAGE: "1" });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1c", text: "go" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        const done = onlyEnding(turnId);
        expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result", usage: { input: 105, output: 20 } });
        const errors = recorder.events.filter((e) => e.type === "runtime.error").map((e) => String((e as any).message));
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/closed \(exit code 3\) before it finished its reply/);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("USAGE-1 antigravity (c) a spawn error and a host-power refusal end with NO usage, even after a step usage was reported", async () => {
      // spawn error: the CLI path cannot be started
      const bad = await gateInstance("u1e", {});
      try {
        jobProbe.badCli = join(bad.home, "no-such-agy");
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1e", text: "go" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        const done = onlyEnding(turnId);
        expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
        expect(done.usage).toBeUndefined();
      } finally { jobProbe.badCli = null; removeTempDirSync(bad.home); }
      recorder.stop(); await instance.dispose();
      // host-power refusal: the child reported a usage, then ended on its own and read as the wrapper's refusal
      const { home } = await gateInstance("u1h", { FAKE_AGY_CRASH_AFTER_USAGE: "1" });
      try {
        jobProbe.hostPower = true;
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1h", text: "go" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(recorder.events.some((e) => e.type === "thread.token-usage.updated" && e.turnId === turnId)).toBe(true); // a usage was reported
        const done = onlyEnding(turnId);
        expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
        expect(done.usage).toBeUndefined();
      } finally { jobProbe.hostPower = false; removeTempDirSync(home); }
    }, 20_000);

    it("USAGE-1 antigravity (d) a dispose whose child ignores the stop signals: the drain times out at 300 ms and the settleOutstanding ending carries the usage, once", async () => {
      const closeMs = process.env.MURAGE_PROVIDER_CLOSE_MS;
      process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
      const { home, state } = await gateInstance("u1w", { FAKE_AGY_HOLD_AFTER_USAGE: "1", FAKE_AGY_IGNORE_SIGTERM: "1" });
      const endings: Array<{ usage: unknown; stopReason: unknown; disposeDone: boolean; at: number }> = [];
      instance.adapter.onEvent((event: any) => { if (event.type === "turn.completed") endings.push({ usage: event.usage, stopReason: event.stopReason, disposeDone: state.disposeDone, at: Date.now() }); });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-u1w", text: "go" });
        await recorder.until((e) => e.type === "thread.token-usage.updated" && e.turnId === turnId);
        const t0 = Date.now();
        await instance.dispose().then(() => { state.disposeDone = true; });
        expect(endings).toHaveLength(1);
        expect(endings[0]).toMatchObject({ usage: { input: 105, output: 20 }, stopReason: "exit_before_result", disposeDone: false });
        expect(endings[0]!.at - t0).toBeLessThan(2_500); // the bound, not the child: the child ignores SIGTERM for 3 s (CLI_TERM_GRACE_MS) before SIGKILL
        await sleep(300);
        expect(endings).toHaveLength(1);
        expect(onlyEnding(turnId)).toMatchObject({ usage: { input: 105, output: 20 } });
      } finally {
        if (closeMs === undefined) delete process.env.MURAGE_PROVIDER_CLOSE_MS; else process.env.MURAGE_PROVIDER_CLOSE_MS = closeMs;
        removeTempDirSync(home);
      }
    }, 20_000);

    it("control: a plain turn starts, runs to its result and ends once", async () => {
      const { home, seen } = await gateInstance("ctl", {});
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ctl", text: "hi" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(shape(seen)).toEqual(["turn.started", "turn.completed:true:SUCCESS"]);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);

    it("control: dispose with no turn resolves with nothing emitted, and a second dispose is harmless", async () => {
      const { home, seen } = await gateInstance("idle", {});
      try {
        await instance.dispose();
        await instance.dispose();
        expect(seen).toEqual([]);
        await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-idle", text: "late" })).rejects.toThrow(/disposed/);
      } finally { await instance.dispose(); removeTempDirSync(home); }
    }, 15_000);
  });

  it("strips ambient routing switches from the agy child env", async () => {
    // agy reads none of these today, but it is one of the five spawn paths
    // that spread `...process.env`; the strip is uniform across all of them
    // rather than resting on that staying true.
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-routing-"));
    const dump = join(scratch, "dump.json");
    const ambient = {
      ANTHROPIC_BASE_URL: "https://leftover.example",
      ANTHROPIC_AUTH_TOKEN: "sk-leftover-should-not-route",
      ANTHROPIC_MODEL: "leftover-model",
      OPENAI_BASE_URL: "https://leftover.example/v1",
      OPENAI_MODEL: "leftover-openai-model",
    } as const;
    const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
    process.env.FAKE_AGY_DUMP = dump;
    try {
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routing", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      for (const name of Object.keys(ambient)) expect(seen.env[name]).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await removeTempDir(scratch);
    }
  });

  it("respondToRequest resolves `unavailable` — no interactive permission channel, so the caller denies", async () => {
    await create();
    await expect(instance.adapter.respondToRequest("t-happy", "req-1", { behavior: "allow" })).resolves.toBe("unavailable");
  });

  it("explains how to update an agy version that cannot receive prompts safely", async () => {
    process.env.FAKE_AGY_VERSION = "1.1.14";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old-agy", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "runtime.error",
        message: expect.stringMatching(/1\.1\.15\+.*agy update/),
      }),
      expect.objectContaining({ type: "turn.completed", ok: false, stopReason: "unsupported_cli" }),
    ]));
  });
});

describe("Antigravity snapshot", () => {
  it("reports available with the CLI version against the fake", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-snap",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("available");
    expect(snap.version).toBe("1.1.22");
    // agy auth is keyring-backed with no reliable file marker, so the snapshot
    // must NOT claim signed-in from a mere directory — authenticated stays unset.
    expect((snap as any).authenticated).toBeUndefined();
    await instance.dispose();
  });

  it("a missing binary is unavailable", async () => {
    const instance = await AntigravityDriver.create({
      instanceId: "agy-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "definitely-not-a-real-agy-binary", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("unavailable");
    await instance.dispose();
  });

  it("marks pre-stream-input versions unavailable with an update action", async () => {
    process.env.FAKE_AGY_VERSION = "1.1.14";
    const instance = await AntigravityDriver.create({
      instanceId: "agy-old",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await expect(instance.snapshot()).resolves.toMatchObject({
        state: "unavailable",
        version: "1.1.14",
        reason: expect.stringMatching(/1\.1\.15\+.*agy update/),
      });
    } finally {
      await instance.dispose();
      delete process.env.FAKE_AGY_VERSION;
    }
  });

  // Upstream #3433: a slow --version probe on a busy machine never reads as "not installed".
  it("a slow version probe keeps the last version; without one it names the timeout, not a missing CLI", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const dir = mkdtempSync(join(tmpdir(), "murage-agy-slow-probe-"));
    const delayFile = join(dir, "version-delay");
    process.env.FAKE_AGY_VERSION_DELAY_FILE = delayFile;
    const create = (instanceId: string) => AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const instance = await create("agy-slow-probe");
    const fresh = await create("agy-slow-probe-fresh");
    try {
      await expect(instance.snapshot()).resolves.toMatchObject({ state: "available", version: "1.1.22" });
      // Past the 8 second probe timeout.
      writeFileSync(delayFile, "9000");
      const [held, none] = await Promise.all([instance.snapshot(), fresh.snapshot()]);
      expect(held).toMatchObject({ state: "available", version: "1.1.22" });
      expect(none).toMatchObject({ state: "unavailable", reason: expect.stringContaining("took longer than 8 seconds") });
    } finally {
      delete process.env.FAKE_AGY_VERSION_DELAY_FILE;
      await instance.dispose();
      await fresh.dispose();
      removeTempDirSync(dir);
    }
  }, 30_000);

  it("strips workspace credentials from snapshot and helper children", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-env-"));
    const dump = join(scratch, "dump.json");
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "OPENCODE_API_KEY", "MURAGE_TTS_KEY"] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    process.env.FAKE_AGY_DUMP = dump;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;
    const instance = await AntigravityDriver.create({
      instanceId: "agy-env",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.snapshot();
      for (const name of names) expect(JSON.parse(readFileSync(dump, "utf8")).env[name]).toBeUndefined();

      await instance.generateText?.("summarize safely", undefined, fixtureBotFolder());
      for (const name of names) expect(JSON.parse(readFileSync(dump, "utf8")).env[name]).toBeUndefined();
    } finally {
      await instance.dispose();
      delete process.env.FAKE_AGY_DUMP;
      for (const name of names) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
      removeTempDirSync(scratch);
    }
  });

  it("keeps long generateText prompts off argv too", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-agy-long-helper-"));
    const dump = join(scratch, "dump.json");
    const instance = await AntigravityDriver.create({
      instanceId: "agy-long-helper",
      displayName: undefined,
      environment: { FAKE_AGY_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const prompt = `summarize\n${"helper-context-0123456789".repeat(6_000)}`;
    try {
      await expect(instance.generateText?.(prompt, undefined, fixtureBotFolder())).resolves.toBe("done from fake agy");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.prompt).toBe(prompt);
      expect(seen.argv).toContain("--input-format");
      expect(JSON.stringify(seen.argv)).not.toContain("helper-context");
      expect(JSON.stringify(seen.argv).length).toBeLessThan(8_000);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });
});

describe("Antigravity Murage MCP config", () => {
  const boxIntegrations = {
    computer: {
      kind: "box" as const,
      boxId: "bx_1",
      token: "box-tok",
      control: { url: "http://127.0.0.1:9/control", token: "ctl-tok" },
    },
  };
  const boxEntry = () => antigravityComputerMcpServer(boxIntegrations)!;
  const agentsIntegrations = (token = "agents-tok") => ({
    agents: {
      command: process.execPath,
      args: [SPAWNED_PROXIES.agents],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        MURAGE_HARNESS_URL: "http://127.0.0.1:8799",
        MURAGE_COMMS_TOKEN: token,
        MURAGE_BOT_ID: "gemini-bot",
        MURAGE_THREAD_ID: "thread-1",
      },
    },
  });
  const agentsEntry = (token = "agents-tok") => ({
    command: process.execPath,
    args: [SPAWNED_PROXIES.agents],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      MURAGE_HARNESS_URL: "http://127.0.0.1:8799",
      MURAGE_COMMS_TOKEN: token,
      MURAGE_BOT_ID: "gemini-bot",
      MURAGE_THREAD_ID: "thread-1",
    },
  });

  it("builds the cloud-box spec on the shared computer proxy (never path-resolved locally)", () => {
    expect(antigravityComputerMcpServer(boxIntegrations)).toEqual({
      command: process.execPath,
      args: [SPAWNED_PROXIES.computer],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        MURAGEBOX_BOX_ID: "bx_1",
        MURAGEBOX_BOX_TOKEN: "box-tok",
        MURAGE_CONTROL_URL: "http://127.0.0.1:9/control",
        MURAGE_CONTROL_TOKEN: "ctl-tok",
      },
    });
  });

  it("builds the teammate proxy spec and combines it atomically with the computer mount", () => {
    const integrations = { ...boxIntegrations, ...agentsIntegrations("turn-secret") };
    expect(antigravityAgentsMcpServer(integrations)).toEqual(agentsEntry("turn-secret"));
    expect(antigravityMcpServers(integrations)).toEqual({
      [ANTIGRAVITY_COMPUTER_MCP_KEY]: boxEntry(),
      [ANTIGRAVITY_AGENTS_MCP_KEY]: agentsEntry("turn-secret"),
    });
    expect(antigravityMcpServers(undefined)).toEqual({});
  });

  it("passes a Local VM / VPS stdio connection through unchanged, and yields null without a computer", () => {
    expect(
      antigravityComputerMcpServer({
        localComputer: { command: "/opt/cua", args: ["--mcp"], env: { CUA_SOCKET: "/tmp/cua.sock" } },
      }),
    ).toEqual({ command: "/opt/cua", args: ["--mcp"], env: { CUA_SOCKET: "/tmp/cua.sock" } });
    expect(antigravityComputerMcpServer({})).toBeNull();
    expect(antigravityComputerMcpServer(undefined)).toBeNull();
  });

  it("advertises computer and teammate MCP only on full-auto instances, and never localComputerMcp", async () => {
    const fullAuto = await AntigravityDriver.create({
      instanceId: "agy-caps-full",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const acceptEdits = await AntigravityDriver.create({
      instanceId: "agy-caps-safe",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(fullAuto.adapter.capabilities.computerMcp).toBe(true);
      expect(fullAuto.adapter.capabilities.agentsMcp).toBe(true);
      expect(fullAuto.adapter.capabilities.customMcp).toBe(true);
      // accept-edits print mode auto-denies tools that would prompt, so a
      // mount there could never fire — the capability must not be offered.
      expect(acceptEdits.adapter.capabilities.computerMcp).toBe(false);
      expect(acceptEdits.adapter.capabilities.agentsMcp).toBe(false);
      expect(acceptEdits.adapter.capabilities.customMcp).toBe(false);
      // The host desktop needs per-action human approval; print mode has no
      // approval channel in any mode.
      expect(fullAuto.adapter.capabilities.localComputerMcp).toBeUndefined();
      expect(acceptEdits.adapter.capabilities.localComputerMcp).toBeUndefined();
    } finally {
      await fullAuto.dispose();
      await acceptEdits.dispose();
    }
  });

  const customIntegrations = () => ({
    custom: {
      comfy: {
        command: process.execPath, args: [SPAWNED_PROXIES.remoteMcp, "--server", "comfy"], env: {},
        harnessEnv: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: "http://127.0.0.1:8799", MURAGE_MCP_TOKEN: "turn-tok" },
      },
      notes: { command: "npx", args: ["-y", "@x/notes"], env: { NOTES_TOKEN: "n" } },
      forged: { command: "x", args: [], env: { MURAGE_MCP_TOKEN: "forged" } },
    },
  });

  it("mounts the owner's servers under murage-custom- keys, merged with the harness environment (MCP-LINK T9)", () => {
    expect(antigravityMcpServers(customIntegrations())).toEqual({
      [`${ANTIGRAVITY_CUSTOM_MCP_PREFIX}comfy`]: {
        command: process.execPath, args: [SPAWNED_PROXIES.remoteMcp, "--server", "comfy"],
        env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: "http://127.0.0.1:8799", MURAGE_MCP_TOKEN: "turn-tok" },
      },
      [`${ANTIGRAVITY_CUSTOM_MCP_PREFIX}notes`]: { command: "npx", args: ["-y", "@x/notes"], env: { NOTES_TOKEN: "n" } },
    });
  });

  // q1024-steerquar (antigravity driver path, OPUS 583d64b809 H3 + H2, ASTRA 356cdf85f9): through the registry's owner decorator, the
  // owner's mounted send runs past a held bot relay, and its relay starts no second copy of the custom integration (Antigravity names
  // it murage-custom-<name>) whose held mount child is unconfirmed; an unheld one starts; a guest send and the held relay stay fenced.
  it("q1024-steerquar antigravity: the owner's mounted send passes a held relay without a second copy of its unconfirmed integration", async () => {
    expect(HELD_RELAY_PID, "fixture: the mocked pid is the held engine").toBe(heldRelayPid);
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const marks = mkdtempSync(join(tmpdir(), "steerquar-agy-"));
    const environment = { FAKE_AGY_RESULT_GATE_FILE: join(marks, "guest-calendar") };
    const instance = await AntigravityDriver.create({ instanceId: "agy-steerquar", displayName: undefined, environment, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    const recorder = recordEvents(instance.adapter);
    const integration = (name: string) => ({ command: process.execPath, args: ["-e", "require('fs').appendFileSync(process.argv[1], 'started\\n'); process.stdin.resume()", join(marks, name)], env: {} });
    const starts = (name: string) => existsSync(join(marks, name)) ? readFileSync(join(marks, name), "utf8").split("\n").filter(Boolean).length : 0;
    const botId = `steerquar-agy-${randomUUID()}`;
    const held = await holdBotRelay(botId, { "murage-custom-notes": integration("notes-held") });
    setOwnerTurnResolver(threadId => threadId.startsWith("owner-"));
    try {
      const adapter = decorateOwnerTurnInstance(instance).adapter;
      const integrations = (calendar: string) => ({ custom: { notes: integration("notes"), calendar: integration(calendar) } });
      const guest = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "guest-agy-quar", text: "one", stopLine: true, integrations: integrations("guest-calendar"), warmIdentity: { botId, audience: "non-owner" } });
      environment.FAKE_AGY_RESULT_GATE_FILE = join(marks, "owner-calendar");
      const owner = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "owner-agy-quar", text: "one", integrations: integrations("owner-calendar"), warmIdentity: { botId, audience: "owner" } })
        .then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
      expect(owner, "the owner's send is never refused by the held relay").not.toMatch(/^refused:/);
      const [guestDone, ownerDone] = await Promise.all([
        recorder.until(e => e.type === "turn.completed" && e.turnId === guest.turnId, 20_000),
        recorder.until(e => e.type === "turn.completed" && e.turnId === owner, 20_000),
      ]);
      expect(guestDone).toMatchObject({ threadId: "guest-agy-quar" });
      expect(ownerDone).toMatchObject({ threadId: "owner-agy-quar", ok: true });
      expect([starts("guest-calendar"), starts("owner-calendar")], "the free integration starts once per turn").toEqual([1, 1]);
      expect(starts("notes"), "no second copy of the integration whose held child is unconfirmed").toBe(0);
      expect(relayHeld(held), "the held relay stays quarantined").toBe(true);
    } finally { setOwnerTurnResolver(() => false); recorder.stop(); await instance.dispose(); rmSync(marks, { recursive: true, force: true }); }
  }, 40_000);

  // q1024-steerquar (FABLE 5f77117f74 H2 site): Antigravity mounts the computer and teammate servers under its reserved keys
  // murage-computer / murage-agents (antigravity.ts ANTIGRAVITY_COMPUTER_MCP_KEY / ANTIGRAVITY_AGENTS_MCP_KEY), not "computer" /
  // "agents". A held, unconfirmed child under either key gets no second copy on the owner's send; one key at a time, so each row
  // proves its own key, while the other key, unheld, still starts.
  it.each([["murage-computer", "murage-agents"], ["murage-agents", "murage-computer"]])("q1024-steerquar antigravity: no second copy of a held %s child on the owner's send", async (heldKey, freeKey) => {
    expect(HELD_RELAY_PID, "fixture: the mocked pid is the held engine").toBe(heldRelayPid);
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const marks = mkdtempSync(join(tmpdir(), "steerquar-agy-keys-"));
    const instance = await AntigravityDriver.create({ instanceId: "agy-steerquar-keys", displayName: undefined,
      environment: { FAKE_AGY_RESULT_GATE_FILE: join(marks, freeKey) }, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    const recorder = recordEvents(instance.adapter);
    const integration = (name: string) => ({ command: process.execPath, args: ["-e", "require('fs').appendFileSync(process.argv[1], 'started\\n'); process.stdin.resume()", join(marks, name)], env: {} });
    const starts = (name: string) => existsSync(join(marks, name)) ? readFileSync(join(marks, name), "utf8").split("\n").filter(Boolean).length : 0;
    const botId = `steerquar-agy-keys-${randomUUID()}`;
    const held = await holdBotRelay(botId, { [heldKey]: integration("held") });
    setOwnerTurnResolver(threadId => threadId.startsWith("owner-"));
    try {
      const adapter = decorateOwnerTurnInstance(instance).adapter;
      const integrations = { localComputer: integration("murage-computer"), agents: integration("murage-agents") };
      const owner = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "owner-agy-keys", text: "one", integrations, warmIdentity: { botId, audience: "owner" } })
        .then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
      expect(owner, "the owner's send is never refused by the held relay").not.toMatch(/^refused:/);
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === owner, 20_000), "the owner's turn runs to its reply").toMatchObject({ threadId: "owner-agy-keys", ok: true });
      expect(starts(freeKey), "the reserved-key mount the held relay did not have starts for the owner").toBe(1);
      expect(starts(heldKey), "no second copy of the reserved-key mount whose held child is unconfirmed").toBe(0);
      expect(relayHeld(held), "the held relay stays quarantined").toBe(true);
    } finally { setOwnerTurnResolver(() => false); recorder.stop(); await instance.dispose(); rmSync(marks, { recursive: true, force: true }); }
  }, 40_000);

  // q1024-steerquar (ASTRA 0faec876bb High, the other direction): a bot switched from Codex to Antigravity. The held relay ran the
  // computer / teammate process as "computer" / "agents"; Antigravity mounts the same process as murage-computer / murage-agents.
  it.each([["computer", "murage-computer", "murage-agents"], ["agents", "murage-agents", "murage-computer"]])("q1024-steerquar antigravity after Codex: no second copy of a held %s child as %s", async (heldName, agyKey, freeKey) => {
    expect(HELD_RELAY_PID, "fixture: the mocked pid is the held engine").toBe(heldRelayPid);
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const marks = mkdtempSync(join(tmpdir(), "steerquar-agy-switch-"));
    const instance = await AntigravityDriver.create({ instanceId: "agy-steerquar-switch", displayName: undefined,
      environment: { FAKE_AGY_RESULT_GATE_FILE: join(marks, freeKey) }, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    const recorder = recordEvents(instance.adapter);
    const integration = (name: string) => ({ command: process.execPath, args: ["-e", "require('fs').appendFileSync(process.argv[1], 'started\\n'); process.stdin.resume()", join(marks, name)], env: {} });
    const starts = (name: string) => existsSync(join(marks, name)) ? readFileSync(join(marks, name), "utf8").split("\n").filter(Boolean).length : 0;
    const botId = `steerquar-agy-switch-${randomUUID()}`;
    const held = await holdBotRelay(botId, { [heldName]: { ...integration(agyKey), env: { FIXTURE_TURN_TOKEN: "earlier-turn" } } });
    setOwnerTurnResolver(threadId => threadId.startsWith("owner-"));
    try {
      const adapter = decorateOwnerTurnInstance(instance).adapter;
      const integrations = { localComputer: integration("murage-computer"), agents: integration("murage-agents") };
      const owner = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "owner-agy-switch", text: "one", integrations, warmIdentity: { botId, audience: "owner" } })
        .then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
      expect(owner, "the owner's send is never refused by the held relay").not.toMatch(/^refused:/);
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === owner, 20_000), "the owner's turn runs to its reply").toMatchObject({ threadId: "owner-agy-switch", ok: true });
      expect(starts(freeKey), "the integration the held relay did not have starts for the owner").toBe(1);
      expect(starts(agyKey), "no second copy of the integration whose held Codex child is unconfirmed").toBe(0);
      expect(relayHeld(held), "the held relay stays quarantined").toBe(true);
    } finally { setOwnerTurnResolver(() => false); recorder.stop(); await instance.dispose(); rmSync(marks, { recursive: true, force: true }); }
  }, 40_000);

  it("never mounts custom servers without full auto, where print mode cannot ask", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "murage-agy-custom-safe-"));
    const dump = join(home, "mcp-at-spawn.json");
    const instance = await AntigravityDriver.create({
      instanceId: "agy-custom-off", displayName: undefined,
      environment: { HOME: home, FAKE_AGY_MCP_DUMP: dump },
      enabled: true, config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-custom-off", text: "no tools", integrations: customIntegrations() });
      await recorder.until((event) => event.type === "turn.completed");
      const atSpawn = JSON.parse(readFileSync(dump, "utf8"));
      expect(JSON.stringify(atSpawn)).not.toContain("turn-tok");
      expect(Object.keys(atSpawn?.mcpServers ?? {}).filter((key) => key.startsWith(ANTIGRAVITY_CUSTOM_MCP_PREFIX))).toEqual([]);
    } finally {
      recorder.stop();
      await instance.dispose();
      removeTempDirSync(home);
    }
  });

  it("does not mount token-bearing Murage tools in safe mode even when a caller supplies them", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "murage-agy-mcpsafe-"));
    const dump = join(home, "mcp-at-spawn.json");
    const instance = await AntigravityDriver.create({
      instanceId: "agy-mcp-safe",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_MCP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-mcp-safe",
        text: "do not expose tools",
        integrations: { ...boxIntegrations, ...agentsIntegrations("must-not-leak") },
      });
      await recorder.until((event) => event.type === "turn.completed");

      const atSpawn = JSON.parse(readFileSync(dump, "utf8"));
      expect(atSpawn?.mcpServers?.[ANTIGRAVITY_COMPUTER_MCP_KEY]).toBeUndefined();
      expect(atSpawn?.mcpServers?.[ANTIGRAVITY_AGENTS_MCP_KEY]).toBeUndefined();
      expect(JSON.stringify(atSpawn)).not.toContain("must-not-leak");
    } finally {
      recorder.stop();
      await instance.dispose();
      removeTempDirSync(home);
    }
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

it('P-MOUNTS Antigravity mounts memory and connected apps with trusted broker identities',()=>{
 const memory={command:'fixture-memory',args:['--stdio'],env:{FIXTURE:'memory'}};
 const composio={command:'fixture-apps',args:['--stdio'],env:{FIXTURE:'apps'}};
 const servers=antigravityMcpServers({memory,composio});
 expect(servers['murage-memory']).toEqual(memory);
 expect(servers['murage_connectors']).toEqual(composio);
 expect(antigravityMountRecords(servers,{computer:ANTIGRAVITY_COMPUTER_MCP_KEY,agents:ANTIGRAVITY_AGENTS_MCP_KEY,memory:'murage-memory',connector:'murage_connectors'})).toEqual([
  {engineName:'murage-memory',mountId:'own:memory',provenance:'own'},
  {engineName:'murage_connectors',mountId:'own:connector',provenance:'own'},
 ]);
});

// AGY-ON-CLOUD design section 4 items 3 and 4 (tests 6 of section 9): a refusal for sign-in is one structured 401 and the
// signin_required stop; a tool's HTTP 403 or prose that merely says "unauthenticated" is not one.
describe("Antigravity sign-in refusal classification", () => {
  const run = async (environment: Record<string, string>) => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-auth-"));
    const driver = await AntigravityDriver.create({ instanceId: "agy-auth", displayName: undefined, environment: { HOME: home, ...environment }, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    const seen = recordEvents(driver.adapter);
    try {
      await driver.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auth", text: "go" });
      const done = await seen.until((e) => e.type === "turn.completed");
      return { done, errors: seen.events.filter((e) => e.type === "runtime.error") as any[] };
    } finally { await driver.dispose(); removeTempDirSync(home); }
  };
  const refused = { authRequired: true, providerError: { httpStatus: 401, kind: "authentication" } };
  it("stderr Authentication required on an early exit ends as signin_required with a structured 401 (base: a plain closed line)", async () => {
    const { done, errors } = await run({ FAKE_AGY_CRASH_BEFORE_RESULT: "1", FAKE_AGY_CRASH_STDERR: "Error: Authentication required" });
    expect(done).toMatchObject({ ok: false, stopReason: "signin_required" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject(refused);
  }, 10_000);
  it("a sign-in refusal just before the capture limit is still signin_required, and the cut text is not quoted", async () => {
    const refusal = "Error: Authentication required";
    const { done, errors } = await run({ FAKE_AGY_CRASH_BEFORE_RESULT: "1", FAKE_AGY_CRASH_STDERR: `${refusal}${"\n".repeat(16_384)}fake agy stopped`,
      FAKE_AGY_CRASH_STDERR_PAD: String(ENGINE_STDERR_CAPTURE_CHARS - 8_192) });
    expect(done).toMatchObject({ ok: false, stopReason: "signin_required" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject(refused);
    expect(errors[0].message).toContain("[Stderr capture truncated; later output omitted]");
    expect(errors[0].message).not.toContain(refusal);
  }, 10_000);
  it("regression control: stderr about a tool's HTTP 403 stays a plain closed line", async () => {
    const { done, errors } = await run({ FAKE_AGY_CRASH_BEFORE_RESULT: "1", FAKE_AGY_CRASH_STDERR: "tool fetch returned 403 Forbidden" });
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(errors[0].authRequired).toBeUndefined();
    expect(errors[0].providerError).toBeUndefined();
  }, 10_000);
  it("a result whose error.code is UNAUTHENTICATED, also nested in error.details[], is the sign-in error (base: generic)", async () => {
    for (const error of [{ code: "UNAUTHENTICATED", message: "x" }, { message: "outer", details: [{ "@type": "t", status: 401 }] }]) {
      const { done, errors } = await run({ FAKE_AGY_RESULT_FAILED: JSON.stringify({ error }) });
      expect(done).toMatchObject({ ok: false, stopReason: "signin_required" });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject(refused);
    }
  }, 10_000);
  it("regression control: a failed result with only message prose saying unauthenticated is a plain failure", async () => {
    const { done, errors } = await run({ FAKE_AGY_RESULT_FAILED: JSON.stringify({ message: "the page was unauthenticated" }) });
    expect(done).toMatchObject({ ok: false, stopReason: "FAILED" });
    expect(errors[0].authRequired).toBeUndefined();
  }, 10_000);
});

it("a working Antigravity without login proof stays unverified and offers its own sign-in", async () => {
  chmodSync(FAKE_CLI, 0o755);
  const instance = await AntigravityDriver.create({
    instanceId: "unverified", displayName: "Antigravity", environment: {}, enabled: true,
    config: { cli: FAKE_CLI, fullAuto: false },
  });
  try {
    const snapshot = await instance.snapshot();
    expect(snapshot.state).toBe("available");
    expect.soft(snapshot.authUnverified).toBe(true);
    expect(snapshot.authenticated).toBeUndefined();
    expect(AntigravityDriver.install?.signInCommand).toBe("agy");
  } finally { await instance.dispose(); }
});
