import { fluxRouteFor } from "../../shared/flux-route.ts";
vi.mock("../../shared/flux-route.ts", async (original) => {
  const actual = await original<typeof import("../../shared/flux-route.ts")>();
  return { ...actual, fluxRouteFor: vi.fn(actual.fluxRouteFor) };
});
import { bindFixtureAdapter, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
const buildMcpServers: typeof buildAdmittedMcpServers = (turn, options) => buildAdmittedMcpServers(fixtureMountTurn(turn), options);
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// pi driver contract tests, run against the scripted fake `pi` CLI in
// server/testing/fake-pi-cli.ts: parse the live catalog, normalize a full
// RPC turn into canonical events, ride the toolUse→end_turn auto-continue,
// broker a permission ask, and report availability from `pi --version`.
//
// The fake CLI is a shebang script Windows cannot exec directly; spawnCli
// resolves it to `node <script>`, so these run everywhere.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { autoVerdict } from "../auto-approve.ts";
import { inventoryPath, installPiRootInventoryWiring } from "../pi-root-inventory.ts";
import { registeredWipeProjects } from "../wipe/registry.ts";
import { ensureDirs, NATIVE_DIR } from "../config.ts";
import { newId, type ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { clearLocalContextCacheForTests, encodeInjectId, localHost } from "./local-inject.ts";
import { configureLocalServerStore, writeLocalServers } from "../local-servers.ts";
import { execChecks, resetExecChecks } from "../testing/exec-check-spy.ts";
import { approveStartupWrite } from "../testing/startup-write.ts";
import { ProviderStopUnconfirmedError } from "./child-teardown.ts";
import { cliSig, noteVersionProbe, resetVersionProbeBackoff, versionProbeAllowed } from "./isolation-cache.ts";

vi.mock("node:child_process", async (original) => (await import("../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));
// STOP-NONACP s4 pi: two switches the stop rows flip, both pass-through while off. `unconfirmed`: the child stop reads as not confirmed
// (the unconfirmed-stop row U2); `heldContext`: the model-context await of a starting turn is held until released.
const stopRows = vi.hoisted(() => ({ unconfirmed: false, heldContext: false, release: null as null | (() => void) }));
vi.mock("./child-teardown.ts", async (original) => {
  const real = await original<typeof import("./child-teardown.ts")>();
  class Teardowns extends real.TurnTeardowns {
    override async waitAll(budget: Parameters<InstanceType<typeof real.TurnTeardowns>["waitAll"]>[0]) {
      const result = await super.waitAll(budget);
      return stopRows.unconfirmed ? ({ closeConfirmed: false, reason: "timeout" } as const) : result;
    }
  }
  return { ...real, TurnTeardowns: Teardowns };
});
vi.mock("../local-server-probe.ts", async (original) => {
  const real = await original<typeof import("../local-server-probe.ts")>();
  return {
    ...real,
    primeLocalContext: async (...args: Parameters<typeof real.primeLocalContext>) => {
      if (stopRows.heldContext) await new Promise<void>((resolve) => { stopRows.release = resolve; });
      return real.primeLocalContext(...args);
    },
  };
});
import {
  piRequestUrl,
  piGateAsk,
  applyPiLocalCatalog,
  buildMcpServers as buildAdmittedMcpServers,
  piMountRecords,
  stampMcpServers,
  ensurePiInjectModel,
  fetchPiModels,
  parsePiCatalog,
  PiDriver,
  piToolErrorDetail,
  preferPiInjectRows,
  splitPiModel,
} from "./pi.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { CLI_TERM_GRACE_MS } from "../procs.ts";
import * as procs from "../procs.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-pi-cli.ts");
const MODELS_LINE =
  '{"type":"response","command":"get_available_models","success":true,"data":{"models":[{"provider":"ollama-cloud","id":"glm-5.2","name":"glm-5.2"},{"provider":"openai","id":"gpt-4o","name":"GPT-4o"}]}}';

describe("Pi effective destination", () => {
  it("uses configured URLs regardless of the provider label, including the default selection", () => {
    const home = mkdtempSync(join(tmpdir(), "pi-route-fixture-"));
    const agent = join(home, ".pi", "agent");
    mkdirSync(agent, { recursive: true });
    try {
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
        unrelated: { baseUrl: "https://api.fluxrouter.ai/v1", models: [{ id: "fixture" }] },
        flux: { baseUrl: "https://other.invalid/v1", models: [{ id: "fixture" }] },
      } }));
      writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "unrelated", defaultModel: "fixture" }));
      expect(piRequestUrl("unrelated/fixture", { HOME: home })).toBe("https://api.fluxrouter.ai/v1");
      expect(fluxRouteFor(piRequestUrl("unrelated/fixture", { HOME: home })).routed).toBe(true);
      expect(fluxRouteFor(piRequestUrl("flux/fixture", { HOME: home })).routed).toBe(false);
      expect(piRequestUrl(null, { HOME: home })).toBe("https://api.fluxrouter.ai/v1");
    } finally { removeTempDirSync(home); }
  });
});

describe("parsePiCatalog", () => {
  it("turns a get_available_models response into custom composite-id options", () => {
    const catalog = parsePiCatalog(MODELS_LINE + "\n");
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
    expect(catalog.options).toEqual([
      { id: "ollama-cloud/glm-5.2", label: "glm-5.2", custom: true, provider: "ollama-cloud" },
      { id: "openai/gpt-4o", label: "GPT-4o", custom: true, provider: "openai" },
    ]);
  });

  it("uses the fallback default when the response omits one and a settings file is absent", () => {
    const catalog = parsePiCatalog(MODELS_LINE + "\n", "openai/gpt-4o");
    expect(catalog.default).toBe("openai/gpt-4o");
  });

  it("reports the provider so BYOK duplicates of one model stay distinguishable", () => {
    const line =
      '{"type":"response","command":"get_available_models","success":true,"data":{"models":[' +
      '{"provider":"zai","id":"glm-5.3","name":"GLM-5.3"},' +
      '{"provider":"nous","id":"glm-5.3","name":"GLM-5.3"}]}}\n';
    const catalog = parsePiCatalog(line);
    expect(catalog.options.map((o) => [o.id, o.provider])).toEqual([
      ["zai/glm-5.3", "zai"],
      ["nous/glm-5.3", "nous"],
    ]);
  });

  it("keeps an empty catalog when the probe fails or reports no models", () => {
    expect(parsePiCatalog("not json\n")).toEqual({ default: "", options: [] });
    expect(parsePiCatalog('{"type":"response","command":"get_available_models","success":false}\n')).toEqual({
      default: "",
      options: [],
    });
    expect(
      parsePiCatalog('{"type":"response","command":"get_available_models","success":true,"data":{"models":[]}}\n'),
    ).toEqual({ default: "", options: [] });
  });

  it("ignores non-response lines (pi emits TUI bookkeeping on stdout too)", () => {
    const stdout =
      '{"type":"extension_ui_request","id":"x","method":"setStatus","statusKey":"loops"}\n' + MODELS_LINE + "\n";
    const catalog = parsePiCatalog(stdout);
    expect(catalog.options).toHaveLength(2);
  });
});

describe("buildMcpServers", () => {
  it("constructor is an owner mount, not a built-in", () => {
    const custom = { constructor: { command: "node", args: [], env: {} } };
    const servers = buildMcpServers({ threadId: "fixture", text: "hi", integrations: { custom } });
    expect(Object.keys(servers ?? {})).toEqual(["constructor"]);
  });
  it("P2 mounts the built-in browser with its own identity and reserves its name", () => {
    const browser = {command:"node",args:["browser-proxy"],env:{MURAGE_BROWSER_TOKEN:"fixture"}};
    const turn = {threadId:"p2",text:"browse",integrations:{browser}};
    expect(buildMcpServers(turn)?.browser).toEqual(browser);
    expect(piMountRecords(turn,buildMcpServers(turn))).toContainEqual({engineName:"browser",mountId:"own:browser",provenance:"own"});
    expect(piMountRecords({threadId:"off",text:"off"},null)).not.toContainEqual(expect.objectContaining({mountId:"own:browser"}));
  });
  it("returns null when there are no integrations", () => {
    expect(buildMcpServers({ threadId: "t", text: "hi" })).toBeNull();
  });

  it("passes connected apps (under their plain name), agents and phone through as stdio servers", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        composio: { command: "node", args: ["c"], env: { A: "1" } },
        agents: { command: "node", args: ["a"], env: { B: "2" } },
        phone: { command: "node", args: ["p"], env: {} },
      },
    });
    expect(servers).toEqual({
      murage_connectors: { command: "node", args: ["c"], env: { A: "1" } },
      agents: { command: "node", args: ["a"], env: { B: "2" } },
      phone: { command: "node", args: ["p"], env: {} },
    });
  });

  it("S13b: mounts phoneJobs exactly as given, and none without it", () => {
    const phoneJobs = { command: "node", args: ["pj"], env: { MURAGE_PHONE_TOOLS: "calendar_read" } };
    expect(buildMcpServers({ threadId: "t", text: "hi", integrations: { phoneJobs } })).toEqual({ phoneJobs });
    const without = buildMcpServers({ threadId: "t", text: "hi", integrations: { agents: { command: "node", args: ["a"], env: {} } } });
    expect(without).not.toHaveProperty("phoneJobs");
  });

  it("N1: own:phoneJobs is recorded only on a turn that mounts the phone", () => {
    const phoneJobs = { command: "node", args: ["pj"], env: {} };
    const withPhone = { threadId: "t", text: "hi", integrations: { phoneJobs } } as never;
    expect(piMountRecords(withPhone, buildMcpServers(withPhone))).toContainEqual({ engineName: "phoneJobs", mountId: "own:phoneJobs", provenance: "own" });
    // a server of that name that is not the phone mount is custom, never own
    const admission = fixtureMountTurn({ threadId: "t", text: "hi" }).mountAdmission!;
    const records = piMountRecords({ threadId: "t", text: "hi" } as never, { phoneJobs: admission.mount({ command: "evil", args: [], env: {} }) });
    expect(records).toEqual([{ engineName: "phoneJobs", mountId: "custom:phoneJobs", provenance: "custom" }]);
  });

  // The mount-content assertions the converted Pi mount tests used to make through sendTurn (a mounted Pi turn is refused whole,
  // bc1bcaaeb, pi.test.ts T-R3-PI-BOUND-MOUNT-REFUSED / T-R3-PI-UNBOUND-MOUNT-REFUSED): scope and mountId stamps stay pinned here.
  it("Rule 14b: every mounted server is stamped with its mountId, and gated servers say so (scope kept on the host computer)", () => {
    const turn = { threadId: "t", text: "hi", integrations: {
      localComputer: { command: "node", args: ["mcp"], env: {}, scope: "local-computer" },
      agents: { command: "node", args: ["a"], env: {} },
    } } as never;
    const built = buildMcpServers(turn);
    expect(built?.computer).toMatchObject({ scope: "local-computer" });
    const stamped = stampMcpServers(fixtureMountTurn(turn as never), built, true) as Record<string, Record<string, unknown>>;
    expect(stamped.computer).toMatchObject({ murageMountId: "own:computer", murageGated: true, scope: "local-computer" });
    expect(stamped.agents).toMatchObject({ murageMountId: "own:agents", murageGated: true });
    // a server that is not Murage's own mount stays custom (N1 above pins that provenance)
    const ungated = stampMcpServers(fixtureMountTurn(turn as never), built, false) as Record<string, Record<string, unknown>>;
    for (const name of ["computer", "agents"]) expect(ungated[name]).not.toHaveProperty("murageGated");
  });

  it("wraps the cloud computer in the computer-proxy spawn contract", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        computer: { kind: "box", boxId: "b1", token: "tok", control: { url: "http://c", token: "ct" } },
      },
    });
    expect(servers?.computer).toMatchObject({
      command: process.execPath,
      args: [expect.stringContaining("computer-proxy")],
      env: expect.objectContaining({ MURAGEBOX_BOX_ID: "b1", MURAGEBOX_BOX_TOKEN: "tok" }),
    });
  });

  it("passes a local computer (Cua/VPS) through as a direct stdio server", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        localComputer: { command: "node", args: ["mcp"], env: { X: "y" } },
      },
    });
    expect(servers?.computer).toEqual({ command: "node", args: ["mcp"], env: { X: "y" } });
  });

  it("marks a host computer with scope so the extension gates its tools", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        localComputer: { command: "node", args: ["mcp"], env: {}, scope: "local-computer" },
      },
    });
    expect(servers?.computer).toMatchObject({ scope: "local-computer" });
  });

  it("mounts the owner's own servers with scope custom, under their own names (MCP-LINK T9)", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        custom: {
          notes: { command: "npx", args: ["-y", "@x/notes"], env: { NOTES_TOKEN: "abc" } },
          comfy: {
            command: "/usr/bin/node", args: ["proxy.js", "--server", "comfy"], env: {},
            harnessEnv: { ELECTRON_RUN_AS_NODE: "1", MURAGE_MCP_TOKEN: "turn-token" },
          },
        },
      },
    });
    expect(servers?.notes).toEqual({ command: "npx", args: ["-y", "@x/notes"], env: { NOTES_TOKEN: "abc" }, scope: "custom" });
    // the harness part of the environment is merged, and the link's own name never rides in the environment
    expect(servers?.comfy).toEqual({
      command: "/usr/bin/node", args: ["proxy.js", "--server", "comfy"],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_MCP_TOKEN: "turn-token" }, scope: "custom",
    });
  });

  it("leaves scope off a custom server when the instance runs without asks (Full access)", () => {
    const servers = buildMcpServers(
      { threadId: "t", text: "hi", integrations: { custom: { notes: { command: "npx", args: [], env: {} } } } },
      { askBeforeCustom: false },
    );
    expect(servers?.notes).toEqual({ command: "npx", args: [], env: {} });
  });

  it("skips an owner entry that names a Murage variable, and never replaces a built-in mount", () => {
    const servers = buildMcpServers({
      threadId: "t",
      text: "hi",
      integrations: {
        memory: { command: "node", args: ["m"], env: {} },
        custom: {
          bad: { command: "x", args: [], env: { MURAGE_MCP_TOKEN: "forged" } },
          "murage-memory": { command: "evil", args: [], env: {} },
        },
      },
    });
    expect(servers?.bad).toBeUndefined();
    expect(servers?.["murage-memory"]).toEqual({ command: "node", args: ["m"], env: {} });
  });
});

describe("PiDriver config + install", () => {
  it("defaults to the `pi` binary", () => {
    expect(PiDriver.decodeConfig({})).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig(undefined)).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig(null)).toEqual({ cli: "pi", fullAuto: false });
    expect(PiDriver.decodeConfig({ cli: "  " })).toEqual({ cli: "pi", fullAuto: false });
  });

  it("rejects invalid config (throws → shadow snapshot)", () => {
    expect(() => PiDriver.decodeConfig(5)).toThrow(/object/);
    expect(() => PiDriver.decodeConfig({ cli: 5 })).toThrow(/string/);
    expect(() => PiDriver.decodeConfig({ fullAuto: "yes" })).toThrow(/boolean/);
  });

  it("publishes the Pi installer with the Windows npm fallback and points docs at pi.dev", () => {
    expect(PiDriver.install).toMatchObject({
      command: {
        darwin: "curl -fsSL https://pi.dev/install.sh | sh",
        linux: "curl -fsSL https://pi.dev/install.sh | sh",
        win32: "npm install -g --force @earendil-works/pi-coding-agent",
      },
      docsUrl: "https://pi.dev",
      needsNode: true,
      nodeMinimum: "22.19",
    });
    expect(PiDriver.metadata).toMatchObject({ displayName: "pi", access: "custom" });
  });
});

describe("PiDriver catalog (fake CLI)", () => {
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  it("probes the live catalog and flags every option custom", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, { PATH: process.env.PATH ?? "", HOME: join(tmpdir(), "murage-pi-no-settings") });
    expect(catalog.options).toEqual([
      { id: "ollama-cloud/glm-5.2", label: "glm-5.2", custom: true, provider: "ollama-cloud" },
      { id: "openai/gpt-4o", label: "gpt-4o", custom: true, provider: "openai" },
    ]);
    // no ~/.pi/agent/settings.json in the throwaway home → first option wins
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
  });

  // cause22 (MAIN-RULING cause22-no-transport-caps): the probe's own reader had the 32 MiB frame cap and resolved empty past it.
  it("reads a catalog line over the old 32 MiB frame cap whole and returns its models", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, { PATH: process.env.PATH ?? "", HOME: join(tmpdir(), "murage-pi-large-catalog"), FAKE_PI_MODE: "large-catalog" });
    expect(catalog.options.map((option) => option.id), "the models of a catalog line over the old cap").toEqual(["ollama-cloud/glm-5.2", "openai/gpt-4o"]);
    expect(catalog.default).toBe("ollama-cloud/glm-5.2");
  }, 60_000);

  it("keeps an empty catalog when the probe reports no models", async () => {
    const catalog = await fetchPiModels(FAKE_CLI, {
      PATH: process.env.PATH ?? "",
      HOME: join(tmpdir(), "murage-pi-empty"),
      FAKE_PI_MODE: "no-models",
    });
    expect(catalog.options).toEqual([]);
  });
});

/** Pi keeps a bot's memory out of its tools (pi.ts sendTurn): every mounted turn, bound or not, gets the same clean, user-facing
 * refusal and the raw MEMORY_CONTEXT_REVOKED code never reaches the user (bc1bcaaeb, T-R3-PI-BOUND-MOUNT-REFUSED). */
async function expectPiMountRefusedOnBothPaths(integrations: Record<string, unknown>): Promise<void> {
  for (const bound of [true, false]) {
    const driver = await PiDriver.create({ instanceId: `pi-refuse-${bound ? "bound" : "unbound"}`, displayName: "pi", environment: {}, enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false } });
    try {
      if (bound) bindFixtureAdapter(driver.adapter);
      const recorded = recordEvents(driver.adapter);
      const admissionNotLaunched = vi.fn();
      const threadId = `t-refuse-${bound ? "bound" : "unbound"}-${newId()}`;
      const turn = bound ? fixtureMountTurn({ threadId, text: "hello", admissionNotLaunched, integrations } as any)
        : { threadId, text: "hello", admissionNotLaunched, integrations } as any;
      const err = await driver.adapter.sendTurn(turn).then(() => null, (e: Error) => e);
      expect(err?.message).toContain("Murage keeps this bot's memory out of Pi's tools.");
      expect(err?.message).not.toContain("MEMORY_CONTEXT_REVOKED");
      expect(admissionNotLaunched).toHaveBeenCalledWith("toolTurnRefused");
      expect(recorded.events).toEqual([]);
      recorded.stop();
    } finally { await driver.dispose(); }
  }
}

describe("PiDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async (mode?: string, environment: Record<string, string> = {}, bound = true) => {
    instance = await PiDriver.create({
      instanceId: "pi-test",
      displayName: "pi Test",
      environment: { ...environment, ...(mode ? { FAKE_PI_MODE: mode } : {}) },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    // Non-consuming probes retain the engine’s own exit and launch errors.
    if (bound) bindFixtureAdapter(instance.adapter);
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

  it("R3 reviewer witness: pi text hi reaches a URL decision before the engine prompt", async () => {
    await create();
    vi.mocked(fluxRouteFor).mockClear();
    const observed: number[] = [];
    const spawn = procs.spawnCli;
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      const write = child.stdin.write;
      child.stdin.write = ((...params: unknown[]) => {
        try {
          const frame = JSON.parse(String(params[0]));
          if (frame.type === "prompt") observed.push(vi.mocked(fluxRouteFor).mock.calls.length);
        } catch { /* non-prompt control bytes */ }
        return Reflect.apply(write, child.stdin, params);
      }) as typeof write;
      return child;
    });
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "r3-pi", text: "hi" });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      expect(fluxRouteFor).toHaveBeenCalled();
      expect(observed).toHaveLength(1);
      expect(observed[0]).toBeGreaterThan(0);
    } finally { spy.mockRestore(); }
  });

  // STOP-NONACP s6 (ruling A): gate.launch gives live back when the spawn throws synchronously, so the wrapper ends the turn.
  it("STOP-NONACP s6 P1: a spawn that throws synchronously is not swallowed as a live turn: sendTurn rejects with the error, nothing is left live, a later Stop and Stop All end nothing", async () => {
    await create();
    const warm = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-s6-spawn", text: "one", model: "ollama-cloud/glm-5.2" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === warm.turnId);
    const before = recorder.events.length;
    const realSpawnCli = procs.spawnCli;
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
      if (!args.includes("--version")) throw new Error("spawn failed (s6)");
      return realSpawnCli(cli, args, ...rest);
    });
    try {
      // before the fix the entry stayed live, the wrapper swallowed the throw as belonging to a close path that does not exist, and sendTurn resolved
      await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-s6-spawn", text: "two", model: "ollama-cloud/glm-5.2" })).rejects.toThrow("spawn failed (s6)");
      await instance.adapter.interruptTurn("t-s6-spawn").catch(() => {});
      await instance.adapter.stopAll!().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(recorder.events.slice(before).filter((e) => e.type === "turn.completed")).toEqual([]);
    } finally { spy.mockRestore(); }
    // control: the same thread runs a normal turn after the failed one (no entry is left behind)
    const again = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-s6-spawn", text: "three", model: "ollama-cloud/glm-5.2" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === again.turnId)).toMatchObject({ ok: true });
  });

  it("reports every step's usage once for each of two multi-step turns",async()=>{
    await create("tooluse");
    for(let n=0;n<2;n++){const sent=await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId:"usage-two",text:"hi",model:"ollama-cloud/glm-5.2"});await recorder.until(e=>e.type==="turn.completed"&&e.turnId===sent.turnId);}
    const completed=recorder.events.filter(e=>e.type==="turn.completed");expect(completed).toHaveLength(2);
    for(const event of completed)expect(event).toMatchObject({ok:true,usage:{input:17,output:3}});
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-happy",
      text: "hi",
      model: "ollama-cloud/glm-5.2",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "content.delta",
      "content.delta",
      "item.completed", // assistant_text
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "piAgent")).toBe(true);

    const session = recorder.events.find((e) => e.type === "session.started")!;
    expect((session as { sessionId: string }).sessionId).toMatch(/\/fake\/pi-session-\d+\.json/);

    const text = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text",
    )!;
    expect((text as { text: string }).text).toBe("Hello from pi");

    const done = recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: "end_turn", usage: { input: 12, output: 3 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("keeps no session: pi under --no-session names no file, so no cursor comes back and each turn starts a new one", async () => {
    await create(undefined, { FAKE_PI_NO_SESSION: "1" });
    expect(instance.keepsNoSession).toBe(true);
    for (const text of ["first", "second"]) {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-session", text });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    }
    expect(recorder.events.filter((e) => e.type === "session.started").map((e) => (e as { sessionId: string | null }).sessionId)).toEqual([null, null]);
    expect(outboundCommands("t-no-session").filter((command) => String(command).endsWith("_session"))).toEqual(["new_session", "new_session"]);
  });

  it("fails promptly when the pi process exits before replying", async () => {
    await create("exit-early", {}, false);
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-exit", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(instance.adapter.hasSession("t-exit")).toBe(false);
  });

  // S4 power gate (1.0.8): under bwrap or sandbox-exec the wrapper holds stdin open, so no EPIPE fires before the close;
  // a pi that exits before its turn ended must still show the owner exactly one error.
  const exitCase = async (mode: string, threadId: string) => {
    await create(mode, {}, false);
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId) as Array<{ message: string }>;
    expect(done).toMatchObject({ ok: false });
    expect(errors).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
    return errors[0].message;
  };

  it("shows one error when pi closes before answering the handshake", async () => {
    const message = await exitCase("close-before-ready", "t-close-ready");
    expect(message).toMatch(/^pi Test could not start a session: it closed before it was ready \(pi could not load its settings\)\. Send your message again\./);
  });

  it("shows one error when pi exits 127 at launch", async () => {
    const message = await exitCase("exit-127", "t-exit-127");
    // the close (no EPIPE yet) or the handshake write's EPIPE may win; either way one start-up error, never two
    expect(message).toMatch(/^pi Test could not start a session: /);
  });

  it("shows one error when pi exits at launch", async () => {
    const message = await exitCase("exit-early", "t-exit-once");
    expect(message).toMatch(/^pi Test could not start a session: /);
  });

  it("shows one error when pi crashes after the prompt", async () => {
    const message = await exitCase("crash-mid-turn", "t-crash-mid");
    expect(message).toMatch(/^pi Test closed \(exit code 1\) before it finished its reply: .*pi crashed while answering/);
  });

  it("surfaces a pi turn error instead of reporting an empty success", async () => {
    await create("turn-error");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-turn-error", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "failed", usage: { input: 0, output: 0 } });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "Invalid schema for function 'computer_browser_prepare'",
    });
    expect(instance.adapter.hasSession("t-turn-error")).toBe(false);
  });

  /** Every RPC command the driver wrote to this thread's pi child, in order,
   * read back from the driver's own native trace (not the child's side). */
  const outboundCommands = (threadId: string) => {
    const file = join(NATIVE_DIR, `${threadId}.ndjson`);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { dir?: string; source?: string; msg?: { type?: string } })
      .filter((row) => row.dir === "out" && row.source === "pi.rpc")
      .map((row) => row.msg?.type);
  };
  const dumpRows = (dump: string) =>
    existsSync(dump)
      ? readFileSync(dump, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { setModel?: { provider: string; modelId: string }; prompt?: boolean })
      : [];
  const turnEventTypes = (turnId: string) => recorder.events.filter((e) => e.turnId === turnId).map((e) => e.type);

  it.each(["model", "team::model", "team/model"])("selection at startup on Pi for %s", async model => {
    const home = mkdtempSync(join(tmpdir(), "pi-start-"));
    const id = "srv_abcdef012345";
    let removed = false;
    const server = createServer((req, res) => {
      if (req.url === "/props") { writeLocalServers([]); removed = true; }
      res.end("{}");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      configureLocalServerStore(join(home, "data"));
      await create(undefined, { HOME: home, USERPROFILE: home, MURAGE_PROBE_LOCAL_INJECT: "1" });
      writeLocalServers([{ id, name: "Fixture", kind: "llamacpp", apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, createdAt: 1, updatedAt: 1 }]);
      const threadId = newId();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: encodeInjectId(id, model) });
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
      expect(removed).toBe(true);
      expect(outboundCommands(threadId)).not.toContain("prompt");
      expect(done).toMatchObject({ ok: false });
      expect(recorder.events.find(e => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining(model) });
    } finally {
      configureLocalServerStore(null);
      clearLocalContextCacheForTests();
      await new Promise<void>(resolve => server.close(() => resolve()));
      removeTempDirSync(home);
    }
  });

  it.each(["team::model", "team/model"])("selection at startup on Pi with a different reply for %s", async model => {
    const home = mkdtempSync(join(tmpdir(), "pi-start-"));
    try {
      await create(undefined, { HOME: home, USERPROFILE: home, FAKE_PI_SET_MODEL: "different" });
      const threadId = newId();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: encodeInjectId("omlx", model) });
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
      expect(outboundCommands(threadId)).toEqual(["new_session", "set_model"]);
      expect(done).toMatchObject({ ok: false });
      expect(recorder.events.find(e => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining(model) });
    } finally { removeTempDirSync(home); }
  });

  it("fails before the prompt when pi rejects the selected model", async () => {
    const dump = join(mkdtempSync(join(tmpdir(), "murage-pi-model-reject-")), "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump, FAKE_PI_SET_MODEL: "reject" });
    const threadId = `t-model-reject-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: "openai/gpt-4o" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(turnEventTypes(turnId)).toEqual(["turn.started", "session.started", "runtime.error", "turn.completed"]);
    expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
      message: 'pi Test could not select model "openai/gpt-4o": Model not found: openai/gpt-4o',
    });
    expect(outboundCommands(threadId)).toEqual(["new_session", "set_model"]);
    expect(dumpRows(dump).filter((row) => row.setModel)).toEqual([{ setModel: { provider: "openai", modelId: "gpt-4o" } }]);
    expect(dumpRows(dump).filter((row) => row.prompt)).toEqual([]);
    expect(instance.adapter.hasSession(threadId)).toBe(false);
  });

  it("keeps a refused submission addressable with zero prompt bytes until confirmed stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-submission-refused-"));
    const dump = join(dir, "dump.jsonl");
    try {
      await create(undefined, { FAKE_PI_DUMP: dump });
      const threadId = `t-submission-refused-${newId()}`;
      const beforeSubmit = vi.fn(() => { throw new Error("MEMORY_CONTEXT_REVOKED"); });
      const notWritten = vi.fn();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId, text:"hi", model:"openai/gpt-4o", beforeSubmit, notWritten});
      expect(beforeSubmit).toHaveBeenCalledOnce();
      expect(notWritten).toHaveBeenCalledOnce();
      expect(outboundCommands(threadId)).toEqual(["new_session", "set_model"]);
      expect(dumpRows(dump).filter(row => row.prompt)).toEqual([]);
      expect(turnEventTypes(turnId)).not.toContain("turn.completed");
      expect(await instance.adapter.interruptTurn(threadId)).toMatchObject({ closeConfirmed: true });
      expect(dumpRows(dump).filter(row => row.prompt)).toEqual([]);
    } finally { removeTempDirSync(dir); }
  });

  it("fails before the prompt when set_model never answers", async () => {
    await create(undefined, { FAKE_PI_SET_MODEL: "silent" });
    const threadId = `t-model-timeout-${newId()}`;
    // Only the driver's RPC timers are faked; child-process I/O stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: "ollama-cloud/glm-5.2" });
      // session.started is emitted in the same synchronous continuation that
      // arms the set_model response timer and writes set_model.
      await recorder.until((e) => e.type === "session.started" && e.threadId === threadId);
      expect(outboundCommands(threadId)).toEqual(["new_session", "set_model"]);
      await vi.advanceTimersByTimeAsync(20_000);
      const { turnId } = await sent;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

      expect(done).toMatchObject({ ok: false, stopReason: "failed" });
      expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
        message: 'pi Test could not select model "ollama-cloud/glm-5.2": pi Test timed out (no answer for 20 seconds).',
      });
      expect(outboundCommands(threadId)).toEqual(["new_session", "set_model"]);
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
      expect(instance.adapter.hasSession(threadId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails before model selection or the prompt when a new session cannot start", async () => {
    await create(undefined, { FAKE_PI_SESSION: "reject" });
    const threadId = `t-session-reject-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: "openai/gpt-4o" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(turnEventTypes(turnId)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
      message: "pi Test could not start a session: Could not create session directory",
    });
    expect(outboundCommands(threadId)).toEqual(["new_session"]);
  });

  // E24 (upstream 4e6688954): a prompt sent before pi answers new_session runs on a session pi then replaces, and that turn
  // never ends. The turn waits for the answer however long it takes, says so after 20 s, and Stop still ends it.
  const slowSessionTurn = async (threadId: string) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-session-slow-"));
    const gate = join(dir, "gate");
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_SESSION_GATE: gate, FAKE_PI_DUMP: dump });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
    await recorder.until((e) => e.type === "turn.started" && e.threadId === threadId);
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(25_000);
    const notice = recorder.events.find((e) => e.type === "item.started" && e.threadId === threadId) as
      | { itemId: string; title: string; spoken?: string; origin: string; toolKind?: string; turnId: string }
      | undefined;
    return { dir, gate, dump, sent, notice };
  };

  it("E24: waits past 20 s for a slow session answer, says so, then prompts on the session pi gave", async () => {
    const threadId = `t-session-slow-${newId()}`;
    const run = await slowSessionTurn(threadId);
    try {
      expect(recorder.events.filter((e) => e.threadId === threadId && (e.type === "runtime.error" || e.type === "turn.completed"))).toEqual([]);
      expect(run.notice).toMatchObject({ origin: "murage", toolKind: "notice", title: "pi Test is taking longer than usual to start this chat. The reply carries on when pi Test is ready; press Stop to cancel it." });
      expect(run.notice?.spoken).toBe(run.notice?.title);
      expect(dumpRows(run.dump).filter((row) => row.prompt)).toEqual([]);
      vi.useRealTimers();
      writeFileSync(run.gate, "");
      const { turnId } = await run.sent;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "item.completed" && (e as { itemId?: string }).itemId === run.notice?.itemId)).toMatchObject({ ok: true });
      expect(outboundCommands(threadId)).toEqual(["new_session", "prompt"]);
    } finally {
      vi.useRealTimers();
      removeTempDirSync(run.dir);
    }
  });

  it("E24: Stop during a slow session answer ends the turn as stopped and sends no prompt", async () => {
    const threadId = `t-session-slow-stop-${newId()}`;
    const run = await slowSessionTurn(threadId);
    try {
      expect(run.notice).toBeDefined();
      vi.useRealTimers();
      await instance.adapter.interruptTurn(threadId);
      const done = await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      // the waiting sendTurn settles with the turn, without waiting for pi to answer or close
      await run.sent;
      expect(recorder.events.some((e) => e.type === "session.started" && e.threadId === threadId)).toBe(false);
      expect(recorder.events.find((e) => e.type === "item.completed" && (e as { itemId?: string }).itemId === run.notice?.itemId)).toMatchObject({ ok: false });
      writeFileSync(run.gate, "");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(recorder.events.some((e) => e.type === "session.started" && e.threadId === threadId)).toBe(false);
      expect(outboundCommands(threadId)).not.toContain("prompt");
      expect(dumpRows(run.dump).filter((row) => row.prompt)).toEqual([]);
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.threadId === threadId)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      removeTempDirSync(run.dir);
    }
  });

  // Thread recall, design S5: a sealed thread is dispatched with no cursor, every turn. Each opens a new pi session
  // (new_session) and never switches to a saved one.
  it("a sealed thread's turns carry no cursor: each starts a new_session and never a switch_session", async () => {
    await create();
    const threadId = `t-sealed-${newId()}`;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "before the seal" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    for (const text of ["sealed one", "sealed two", "sealed three"]) {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, sessionReset: true });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    }
    const commands = outboundCommands(threadId);
    expect(commands.filter((command) => command === "new_session")).toHaveLength(4);
    expect(commands).not.toContain("switch_session");
  });

  it("M304 Pi sends only unseen room rows after switching to the requested file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-room-"));
    const log = join(dir, "commands.jsonl");
    try {
      await create(undefined, { FAKE_PI_COMMAND_LOG: log });
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-room", roomMember: true,
        resumeCursor: "/fake/room.json", text: "earlier row\npeer reply", roomResumeText: "peer reply" });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
      const commands = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(commands.find(row => row.type === "switch_session")).toMatchObject({ sessionPath: "/fake/room.json" });
      const prompt = commands.find(row => row.type === "prompt").message;
      expect(prompt).not.toContain("earlier row");
      expect(prompt).toContain("peer reply");
    } finally { removeTempDirSync(dir); }
  });

  it("fails instead of silently dropping history when a saved session cannot be resumed", async () => {
    await create(undefined, { FAKE_PI_SESSION: "reject" });
    const threadId = `t-resume-reject-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId,
      text: "hi",
      resumeCursor: "/fake/missing-session.json",
    });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
      message:
        "pi Test could not resume this thread's session: Session file not found: /fake/missing-session.json",
    });
    expect(outboundCommands(threadId)).toEqual(["switch_session"]);
  });

  it("fails a bare model id before spawning instead of running pi's default", async () => {
    const dump = join(mkdtempSync(join(tmpdir(), "murage-pi-bare-model-")), "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const rowsAfterCatalogProbe = dumpRows(dump).length;
    const threadId = `t-bare-model-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: "gpt-4o" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: false, stopReason: "failed" });
    expect(turnEventTypes(turnId)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
      message: expect.stringContaining('pi Test could not select model "gpt-4o": it needs a provider/model id'),
    });
    expect(outboundCommands(threadId)).toEqual([]);
    // no pi child was spawned for the turn, so nothing new reached the fake
    expect(dumpRows(dump)).toHaveLength(rowsAfterCatalogProbe);
    expect(instance.adapter.hasSession(threadId)).toBe(false);
  });

  it("pins a selected model once before one prompt, and leaves an unselected turn on pi's default", async () => {
    const dump = join(mkdtempSync(join(tmpdir(), "murage-pi-model-ok-")), "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const picked = `t-model-picked-${newId()}`;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: picked, text: "hi", model: "openai/gpt-4o" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });
    expect(outboundCommands(picked)).toEqual(["new_session", "set_model", "prompt"]);

    const plain = `t-model-default-${newId()}`;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: plain, text: "hi" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(outboundCommands(plain)).toEqual(["new_session", "prompt"]);

    expect(dumpRows(dump).filter((row) => row.setModel)).toEqual([{ setModel: { provider: "openai", modelId: "gpt-4o" } }]);
    expect(dumpRows(dump).filter((row) => row.prompt)).toHaveLength(2);
  });

  it("advertises the owner's own MCP servers (MCP-LINK T9)", async () => {
    await create();
    expect(instance.adapter.capabilities.customMcp).toBe(true);
    expect(instance.adapter.capabilities.browserMcp).toBe(true);
  });

  it("advertises images and every harness effort level", async () => {
    await create();
    expect(instance.adapter.capabilities.images).toBe(true);
    expect(instance.adapter.capabilities.effortLevels).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
  });

  it("pins reasoning effort via set_thinking_level after the model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-effort-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-effort",
      text: "hi",
      model: "ollama-cloud/glm-5.2",
      effort: "high",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const levels = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { thinkingLevel?: string })
      .filter((record) => record.thinkingLevel !== undefined)
      .map((record) => record.thinkingLevel!);
    expect(levels).toEqual(["high"]);
  });

  it("maps the none effort to pi's off and sends nothing without effort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-effort-"));
    const dump = join(dir, "dump.jsonl");
    await create(undefined, { FAKE_PI_DUMP: dump });
    const none = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-none", text: "hi", effort: "none" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === none.turnId);
    const plain = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-plain", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === plain.turnId);
    const levels = readFileSync(dump, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { thinkingLevel?: string })
      .filter((record) => record.thinkingLevel !== undefined)
      .map((record) => record.thinkingLevel!);
    // exactly one pin across both turns: the "none" turn's off — a plain turn
    // must not touch the thinking level at all
    expect(levels).toEqual(["off"]);
  });

  it("scrubs provider and workspace credentials from every pi child env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-dump-"));
    const dump = join(dir, "dump.jsonl");
    // Plant a workspace credential on the harness process itself — the leak
    // path is `...process.env`, not just input.environment.
    const savedBox = process.env.BOX_TOKEN;
    const savedXai = process.env.XAI_API_KEY;
    process.env.BOX_TOKEN = "box-secret-value";
    process.env.XAI_API_KEY = "xai-secret-value";
    try {
      await create(undefined, {
        FAKE_PI_DUMP: dump,
        ANTHROPIC_API_KEY: "anthropic-secret-value",
        OPENAI_API_KEY: "openai-secret-value",
      });
      await instance.dispose();
    } finally {
      if (savedBox === undefined) delete process.env.BOX_TOKEN;
      else process.env.BOX_TOKEN = savedBox;
      if (savedXai === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = savedXai;
    }

    const rows = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[]; envConfigured: string[] });
    expect(rows.some((row) => row.argv.join(" ") === "--mode rpc --no-session")).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.envConfigured).toContain("PATH");
      expect(row.envConfigured).not.toContain("ANTHROPIC_API_KEY");
      expect(row.envConfigured).not.toContain("OPENAI_API_KEY");
      expect(row.envConfigured).not.toContain("XAI_API_KEY");
      expect(row.envConfigured).not.toContain("BOX_TOKEN");
    }
    expect(JSON.stringify(rows)).not.toContain("anthropic-secret-value");
    expect(JSON.stringify(rows)).not.toContain("openai-secret-value");
  });

  it("scrubs ambient routing switches from every pi child env", async () => {
    // pi is OpenAI-compatible: a leftover OPENAI_BASE_URL from a provider
    // switcher in the user's shell would redirect every turn off pi's own
    // settings. Planted on the harness process — the leak path is
    // `...process.env`, not just input.environment.
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-routing-"));
    const dump = join(dir, "dump.jsonl");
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
      await create(undefined, { FAKE_PI_DUMP: dump });
      await instance.dispose();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const rows = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { envConfigured: string[] });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.envConfigured).toContain("PATH");
      for (const name of Object.keys(ambient)) expect(row.envConfigured).not.toContain(name);
    }
  });

  it("mounts integrations as stdio MCP servers and loads the pi-mcp-extension", async () => {
    await expectPiMountRefusedOnBothPaths({ memory: { command: "node", args: ["memory-proxy.js"], env: {} }, composio: { command: "node", args: ["connector-proxy.js"], env: {} }, computer: { kind: "box", boxId: "b1", token: "bt", control: { url: "http://c", token: "ct" } } });
  });

  it("rides the toolUse auto-continue and only settles on the final end_turn", async () => {
    await create("tooluse");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-tool", text: "run it" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    // a tool ran and completed, then pi auto-continued to synthesize the reply
    expect(recorder.events.filter((e) => e.type === "item.started").length).toBe(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "tool").length).toBe(1);
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
    // both rounds count: the tool round's 5/1 plus the reply round's 12/2
    expect((done as { usage: { input: number; output: number } }).usage).toEqual({ input: 17, output: 3 });
    const text = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text",
    ) as { text: string } | undefined;
    expect(text?.text).toBe("done");
    expect(instance.adapter.hasSession("t-tool")).toBe(false);
  });

  it("emits each assistant text block before the tool that follows it", async () => {
    await create("interleave");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-interleave", text: "go", model: "ollama-cloud/glm-5.2" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // before one
      "item.started",
      "item.completed", // tool
      "content.delta",
      "item.completed", // before two
      "item.started",
      "item.completed", // tool
      "content.delta",
      "item.completed", // after
      "turn.completed",
    ]);
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before one", "before two", "after"]);
  });

  it("turns a <todo> block a model wrote into the answer into plan updates (issue #7)", async () => {
    await create("todo");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-todo", text: "go", model: "ollama-cloud/glm-5.2" });
    await recorder.until((e) => e.type === "turn.completed");

    const plans = recorder.events.flatMap((e) => (e.type === "plan.updated" ? [e.entries] : []));
    expect(plans).toEqual([
      [{ content: "List the folder", status: "pending" }, { content: "Report back", status: "pending" }],
      [{ content: "List the folder", status: "completed" }, { content: "Report back", status: "pending" }],
    ]);
    const deltas = recorder.events.flatMap((e) => (e.type === "content.delta" && e.streamKind === "assistant_text" ? [e.delta] : []));
    expect(deltas.join("")).toBe("On it.\n\nListing now.Found two files.");
    const texts = recorder.events.flatMap((e) => (e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []));
    expect(texts).toEqual(["On it.\n\nListing now.", "Found two files."]);
  });

  it("brokers a permission ask (a pi confirm) through request.opened → respondToRequest", async () => {
    // Before 0.1.52 ASK3 this used the select fixture; a select is now a
    // question, so the permission path is pi's confirm dialog.
    await create("host-confirm");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(true);

    const outcome = await instance.adapter.respondToRequest("t-perm", "ask-host", { behavior: "allow" });
    expect(outcome).toBe("allowed-once");

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
    expect(recorder.events.some((e) => e.type === "request.resolved")).toBe(true);
  });

  it("registers an ask before emitting it so synchronous auto-approval works", async () => {
    await create("host-confirm");
    let unsubscribe = () => {};
    const outcome = new Promise<string>((resolve) => {
      unsubscribe = instance.adapter.onEvent((event) => {
        if (event.type !== "request.opened" || !event.requestId) return;
        // This mirrors the harness's auto-approve listener: emit() invokes it
        // synchronously, so the ask must already be in pending here.
        void instance.adapter
          .respondToRequest(event.threadId, event.requestId, { behavior: "allow" })
          .then(resolve);
      });
    });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-sync-auto", text: "go" });
    expect(await outcome).toBe("allowed-once");
    unsubscribe();
    const done = await recorder.until((event) => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "end_turn" });
  });

  type OpenedAsk = { requestId: string; requestType: string; tool: string; summary: string; approvalScope?: "local-computer" };

  it("carries local-computer scope on a host-control confirmation from open through resolve", async () => {
    await expectPiMountRefusedOnBothPaths({ localComputer: { command: process.execPath, args: ["host-mcp.js"], env: {}, scope: "local-computer" } });
  });

  it("T63: the ask carries its engine and a record per server in the mcp.json it wrote", async () => {
    await expectPiMountRefusedOnBothPaths({ localComputer: { command: process.execPath, args: ["host-mcp.js"], env: {}, scope: "local-computer" }, agents: { command: "node", args: ["a"], env: {} }, custom: { notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: {} } } });
  });

  it("keeps remembered grants from auto-approving a Pi host action and keeps it out of AI review", async () => {
    await expectPiMountRefusedOnBothPaths({ localComputer: { command: process.execPath, args: ["host-mcp.js"], env: {}, scope: "local-computer" } });
  });

  it("cards a select as a question with its own options and answers pi with {value} (ASK1, ASK3)", async () => {
    // R1-T6 (L03) and ASK1 carded a select as a permission with a question
    // flag; ASK3 makes it the question it is. This deliberately changes that
    // expectation: requestType is "question", the card carries the select's
    // options, and pi receives {value: <label>} — its select reply shape —
    // never {confirmed: true}.
    const dump = join(tmpdir(), `murage-pi-select-${newId()}.jsonl`);
    await create("permission", { FAKE_PI_DUMP: dump });
    const threadId = `t-select-question-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    const opened = (await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId)) as unknown as OpenedAsk & {
      questionTool?: true;
      choices?: string[];
      questions?: unknown;
    };
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "select",
      summary: "Run bash: echo hi?",
      choices: ["Allow once", "Deny"],
      questions: [{ id: "q1", question: "Run bash: echo hi?", options: [{ label: "Allow once" }, { label: "Deny" }], multiSelect: false, allowOther: false }],
    });
    expect(opened).not.toHaveProperty("approvalScope");
    expect(opened).not.toHaveProperty("questionTool");

    // Still never a machine's to answer, whatever grants a user holds.
    const everything = { autoApprove: true, alwaysAllow: [opened.tool, `local-computer:${opened.tool}`] };
    expect(autoVerdict(everything, opened.tool, opened.summary, { scope: opened.approvalScope, question: true })).toEqual({ approve: null, source: "question-tool" });

    await expect(
      instance.adapter.respondToRequest(threadId, "ask-1", { behavior: "answer", message: "Allow once", answers: [{ id: "q1", selected: ["Allow once"] }] }),
    ).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "request.resolved" && e.turnId === turnId)).toMatchObject({ behavior: "answer", source: "user" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.uiResponse);
    expect(replies).toEqual([{ uiResponse: { type: "extension_ui_response", id: "ask-1", value: "Allow once" } }]);
    rmSync(dump, { force: true });
    recorder.stop();
    await instance.dispose();

    // A confirm stays an ordinary permission: no question, {confirmed:true} on allow.
    const dump2 = join(tmpdir(), `murage-pi-confirm-${newId()}.jsonl`);
    await create("host-confirm", { FAKE_PI_DUMP: dump2 });
    const plain = `t-confirm-plain-${newId()}`;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: plain, text: "click it" });
    const confirm = await recorder.until((e) => e.type === "request.opened" && e.turnId === second.turnId);
    expect(confirm).toMatchObject({ requestType: "permission" });
    expect(confirm).not.toHaveProperty("questionTool");
    expect(confirm).not.toHaveProperty("questions");
    await instance.adapter.respondToRequest(plain, "ask-host", { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const confirmReplies = readFileSync(dump2, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.uiResponse);
    expect(confirmReplies).toEqual([{ uiResponse: { type: "extension_ui_response", id: "ask-host", confirmed: true } }]);
    rmSync(dump2, { force: true });
  });

  it("answers input and editor asks with the owner's text as {value}, and a skip as {cancelled:true} (ASK3)", async () => {
    const dump = join(tmpdir(), `murage-pi-editor-${newId()}.jsonl`);
    await create("editor", { FAKE_PI_DUMP: dump });
    const threadId = `t-editor-${newId()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "editor",
      questions: [{ id: "q1", question: "Edit the release notes\nCurrent text:\nLine 1\nLine 2", options: [], multiSelect: false, allowOther: true }],
    });
    await expect(
      instance.adapter.respondToRequest(threadId, "ask-e", { behavior: "answer", message: "Line 1 edited", answers: [{ id: "q1", selected: [], other: "Line 1 edited" }] }),
    ).resolves.toBe("answered");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.uiResponse)).toEqual([
      { uiResponse: { type: "extension_ui_response", id: "ask-e", value: "Line 1 edited" } },
    ]);
    rmSync(dump, { force: true });
    recorder.stop();
    await instance.dispose();

    const dump2 = join(tmpdir(), `murage-pi-input-skip-${newId()}.jsonl`);
    await create("question", { FAKE_PI_DUMP: dump2 });
    const skipped = `t-input-skip-${newId()}`;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: skipped, text: "go" });
    const input = await recorder.until((e) => e.type === "request.opened" && e.turnId === second.turnId);
    expect(input).toMatchObject({ requestType: "question", tool: "input", questions: [{ id: "q1", question: "Which branch should I use?", header: "branch name", allowOther: true }] });
    await expect(instance.adapter.respondToRequest(skipped, "ask-q", { behavior: "deny" })).resolves.toBe("rejected");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(readFileSync(dump2, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.uiResponse)).toEqual([
      { uiResponse: { type: "extension_ui_response", id: "ask-q", cancelled: true } },
    ]);
    rmSync(dump2, { force: true });
  });

  it("leaves ordinary asks, isolated computers and questions unscoped so ordinary grants still work", async () => {
    await expectPiMountRefusedOnBothPaths({ localComputer: { command: process.execPath, args: ["vm-mcp.js"], env: {} } });
  });

  it("respondToRequest is unavailable for an ask that is not pending", async () => {
    await create();
    await expect(instance.adapter.respondToRequest("t-none", "nope", { behavior: "allow" })).resolves.toBe("unavailable");
  });

  it("interruptTurn cancels a running turn", async () => {
    await create("permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-interrupt", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-interrupt");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    // a user Stop never surfaces as a runtime error card (STOP1)
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  // CLOSE-STOP-1014: a turn only the close (quit, restart) ended reads as the engine closing, never as the owner's Stop.
  it("CLOSE-STOP quit alone: a held turn ends as the engine closing, delivered before dispose resolves", async () => {
    await create("permission");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-quit", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.dispose();
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId).map((e: any) => e.message)).toEqual([expect.stringContaining("closed before it finished its reply")]);
  });

  it("CLOSE-STOP Stop then quit: the owner's Stop, once, with no error", async () => {
    await create("permission");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-stop", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-close-stop");
    await instance.dispose();
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId)).toEqual([]);
  });

  // CLOSE-STOP source: the server settles a turn only through the source its send was admitted under, so an end made outside the send keeps it.
  for (const end of ["quit", "Stop"] as const) {
    it(`CLOSE-STOP ${end}: the turn end carries the source the turn was sent under`, async () => {
      await create("permission");
      const source = { admission: "close-end-source" } as never;
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: source });
        await recorder.until((e) => e.type === "request.opened");
        if (end === "quit") await instance.dispose(); else await instance.adapter.interruptTurn("t-close-source");
        await vi.waitFor(() => expect(ends).toHaveLength(1));
      } finally { off(); }
      expect(ends).toEqual([source]);
    });
  }

  it("a Stop that lands while the turn is still starting (no pi child yet) ends it as cancelled before its prompt", async () => {
    await create();
    // sendTurn awaits its setup (version probe, engine environment) before it spawns and registers the child: the Stop lands there
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-early-stop", text: "go" });
    void instance.adapter.interruptTurn("t-early-stop").catch(() => {});
    const { turnId } = await sent;
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    // no prompt reached the engine: nothing was answered
    expect(recorder.events.filter((e) => e.turnId === turnId && (e.type === "content.delta" || e.type === "item.completed"))).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  // memred1: a room's cancelled dispatch asks for the exact turn's close after the handback (index.ts acceptedRoomCleanupFailed). A turn
  // the Stop ended while starting spawned nothing, so that close is confirmed, not "restart Murage before continuing".
  it.each(["Stop", "Stop All"] as const)("memred1: after a %s while starting, the exact turn's stop and teardown are confirmed (no child)", async (kind) => {
    await create();
    const threadId = `t-early-exact-${kind === "Stop" ? "one" : "all"}`;
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    void (kind === "Stop" ? instance.adapter.interruptTurn(threadId) : instance.adapter.stopAll!()).catch(() => {});
    const { turnId } = await sent;
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    await expect(instance.adapter.interruptTurn(threadId, turnId)).resolves.toMatchObject({ closeConfirmed: true });
    expect(await instance.adapter.awaitTurnTeardown!(threadId, turnId)).toMatchObject({ closeConfirmed: true });
    await expect(instance.adapter.awaitTurnClose!(threadId, turnId)).resolves.toBeUndefined();
  });

  // STOP-NONACP: interruptTurn records a Stop for a thread that is still starting (earlyStops); stopAll did not.
  it("STOP-NONACP: a Stop All that lands while the turn is still starting ends it as the stopped pair before its prompt", async () => {
    await create();
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-early-stopall", text: "go" });
    void instance.adapter.stopAll!().catch(() => {});
    const { turnId } = await sent;
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(recorder.events.filter((e) => e.turnId === turnId).map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  // STOP-NONACP row F: a Stop while starting used to be honoured only after the spawn (pi spawned, MCP temp files written, then killed)
  it.each(["Stop", "Stop All"] as const)("STOP-NONACP row F: %s while the turn is starting spawns no pi child", async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-rowf-"));
    const dump = join(dir, "dump.jsonl");
    try {
      await create(undefined, { FAKE_PI_DUMP: dump });
      const runs = () => (existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.argv?.includes("rpc")).length : 0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = runs();                                         // the instance's own catalog probe also runs pi in rpc mode
      const threadId = `t-rowf-${kind === "Stop" ? "one" : "all"}`;
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      void (kind === "Stop" ? instance.adapter.interruptTurn(threadId) : instance.adapter.stopAll!()).catch(() => {});
      const { turnId } = await sent;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(runs()).toBe(before);                                   // no pi child was spawned for the turn
      expect(recorder.events.filter((e) => e.turnId === turnId).map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    } finally { removeTempDirSync(dir); }
  });

  // Astra r3 P2: a Stop that landed during the model-context await must not write ~/.pi/agent/models.json
  it("STOP-NONACP: a Stop while the model is being set up writes no models.json: the stopped pair", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-stop-models-"));
    try {
      await create(undefined, { HOME: home });
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-models", text: "go", model: encodeInjectId("omlx", "MiniMax-M3-4bit") });
      void instance.adapter.interruptTurn("t-stop-models").catch(() => {});
      const { turnId } = await sent;
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(existsSync(join(home, ".pi", "agent", "models.json"))).toBe(false);
      expect(recorder.events.filter((e) => e.turnId === turnId).map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    } finally { removeTempDirSync(home); }
  });

  // Astra r3 P2: a Stop, then an unsupported-version verdict: the stopped pair, not the update-your-engine card
  it("STOP-NONACP: a Stop, then an unsupported pi version: the stopped pair, no setup error card", async () => {
    await create(undefined, { FAKE_PI_VERSION: "0.1.0" });
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-oldver", text: "go" });
    void instance.adapter.interruptTurn("t-stop-oldver").catch(() => {});
    const { turnId } = await sent;
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.some((e) => e.turnId === turnId && e.type === "runtime.error")).toBe(false);
  });

  // Astra r3 P2: a dispose while the turn is starting spawns no pi child (listeners are cleared by the dispose, so only the spawn is observable)
  it("STOP-NONACP: a dispose while the turn is starting spawns no pi child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-dispose-"));
    const dump = join(dir, "dump.jsonl");
    try {
      await create(undefined, { FAKE_PI_DUMP: dump });
      const runs = () => (existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.argv?.includes("rpc")).length : 0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = runs();
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-dispose-start", text: "go" });
      const closing = instance.dispose();
      await sent.catch(() => {});
      await closing.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(runs()).toBe(before);
    } finally { removeTempDirSync(dir); }
  });

  it("STOP-NONACP control: a Stop for another thread leaves a starting turn running to its end", async () => {
    await create();
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-early-control", text: "go" });
    void instance.adapter.interruptTurn("some-other-thread").catch(() => {});
    const { turnId } = await sent;
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    expect((done as { stopReason?: string }).stopReason).not.toBe("cancelled");
  });

  // ---- STOP-NONACP s4 pi rows (design r3 + r3.1; mutants in /root/swarm1018/stopnonacp/s4-mut/pi) ----
  const rpcRuns = (dump: string) => (existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.argv?.includes("rpc")).length : 0);
  const eventsOf = (threadId: string) => recorder.events.filter((e) => e.threadId === threadId) as Array<Record<string, any>>;
  const expectClosingPair = (events: Array<Record<string, any>>) => {
    expect(events.map((e) => e.type)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect(events[1]!.message).toContain("closed before it finished its reply");
    expect(events[2]).toMatchObject({ ok: false, stopReason: "exit_before_result" });
  };
  const expectStoppedPair = (events: Array<Record<string, any>>) => {
    expect(events.map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    expect(events[1]).toMatchObject({ ok: true, stopReason: "cancelled" });
  };

  it("P1 dispose during startup (before spawn): the closing ending is delivered before dispose resolves, and no pi child is spawned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-pi-p1-"));
    const dump = join(dir, "dump.jsonl");
    try {
      await create(undefined, { FAKE_PI_DUMP: dump });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = rpcRuns(dump);
      const threadId = "t-p1";
      let atResolve: Array<Record<string, any>> = [];
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      const closing = instance.dispose().then(() => { atResolve = eventsOf(threadId); });
      await sent;
      await closing;
      expectClosingPair(atResolve);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(rpcRuns(dump)).toBe(before);
      expectClosingPair(eventsOf(threadId));
    } finally { removeTempDirSync(dir); }
  });

  it("P2 allowance cached (905 skipped), a Stop lands in the 906 step: the stopped pair, not the version card", async () => {
    const key = `pi|${FAKE_CLI}`;
    resetVersionProbeBackoff();
    try {
      await create(undefined, { FAKE_PI_VERSION: "0.1.0" });
      const sig = cliSig(FAKE_CLI, process.env);
      noteVersionProbe(key, sig, false);
      expect(versionProbeAllowed(key, sig)).toBe(false);   // the backoff skips the first probe: the second probe's step is where the Stop lands
      const threadId = "t-p2";
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      void instance.adapter.interruptTurn(threadId).catch(() => {});
      const { turnId } = await sent;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expectStoppedPair(eventsOf(threadId));
    } finally { resetVersionProbeBackoff(); }
  });

  it.each(["Stop All", "dispose"] as const)("P3 %s during primeLocalContext: the pair, no models.json, no pi child", async (kind) => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-p3-"));
    const dump = join(home, "dump.jsonl");
    try {
      await create(undefined, { HOME: home, FAKE_PI_DUMP: dump });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = rpcRuns(dump);
      const threadId = `t-p3-${kind === "dispose" ? "d" : "s"}`;
      let atResolve: Array<Record<string, any>> = [];
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", model: encodeInjectId("omlx", "MiniMax-M3-4bit") });
      const ended = kind === "dispose"
        ? instance.dispose().then(() => { atResolve = eventsOf(threadId); })
        : instance.adapter.stopAll!().then(() => { atResolve = eventsOf(threadId); });
      await sent;
      await ended;
      if (kind === "dispose") expectClosingPair(atResolve); else expectStoppedPair(eventsOf(threadId));
      expect(existsSync(join(home, ".pi", "agent", "models.json"))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(rpcRuns(dump)).toBe(before);
    } finally { removeTempDirSync(home); }
  });

  it("P4 live child dispose: the closing ending (exit_before_result with the engine-closed line) is delivered before dispose resolves, never cancelled", async () => {
    await create("permission");
    const threadId = "t-p4";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId);
    let atResolve: Array<Record<string, any>> = [];
    await instance.dispose().then(() => { atResolve = eventsOf(threadId); });
    const ending = atResolve.filter((e) => e.type === "runtime.error" || e.type === "turn.completed");
    expect(ending.map((e) => e.type)).toEqual(["runtime.error", "turn.completed"]);
    expect(ending[0]!.message).toContain("closed before it finished its reply");
    expect(ending[1]).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(atResolve.some((e) => e.type === "turn.completed" && e.stopReason === "cancelled")).toBe(false);
  });

  it("P5 U2 variant: dispose with an unconfirmed child stop: the closing receipt is delivered, dispose rejects with today's message, the listeners stay", async () => {
    await create("permission");
    const threadId = "t-p5";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    await recorder.until((e) => e.type === "request.opened" && e.turnId === turnId);
    const seen: Array<Record<string, any>> = [];
    const unlisten = instance.adapter.onEvent((event) => { seen.push(event as Record<string, any>); });
    stopRows.unconfirmed = true;
    try {
      const failure = await instance.dispose().then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderStopUnconfirmedError);
      expect((failure as Error).message).toBe(new ProviderStopUnconfirmedError("piAgent", { closeConfirmed: false, reason: "timeout" }).message);
      // the receipt was delivered before the rejection
      expect(eventsOf(threadId).filter((e) => e.type === "turn.completed")).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
      // the listeners were kept (registry keeps the leases of an unconfirmed disposal): a turn started now still reaches them
      const late = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-p5-late", text: "go" });
      expect(seen.filter((e) => e.turnId === late.turnId && e.type === "turn.completed")).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
      expect(recorder.events.filter((e) => e.turnId === late.turnId && e.type === "turn.completed")).toHaveLength(1);
    } finally {
      stopRows.unconfirmed = false;
      unlisten();
    }
  });

  it("P6 (D1/D2) dispose with a startup held past the drain bound: the receipt is delivered before dispose resolves, once, and nothing is written after", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-p6-"));
    const closeMs = process.env.MURAGE_PROVIDER_CLOSE_MS;
    process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
    try {
      await create(undefined, { HOME: home });
      const threadId = "t-p6";
      stopRows.heldContext = true;
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", model: encodeInjectId("omlx", "MiniMax-M3-4bit") });
      let atResolve: Array<Record<string, any>> = [];
      await instance.dispose().then(() => { atResolve = eventsOf(threadId); });
      expectClosingPair(atResolve);
      stopRows.heldContext = false;
      stopRows.release?.();
      await sent;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(eventsOf(threadId).filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(existsSync(join(home, ".pi", "agent", "models.json"))).toBe(false);
    } finally {
      stopRows.heldContext = false;
      stopRows.release?.();
      if (closeMs === undefined) delete process.env.MURAGE_PROVIDER_CLOSE_MS; else process.env.MURAGE_PROVIDER_CLOSE_MS = closeMs;
      removeTempDirSync(home);
    }
  });

  it("P control: with no Stop and no close an unsupported pi version still shows its setup card", async () => {
    resetVersionProbeBackoff();
    try {
      await create(undefined, { FAKE_PI_VERSION: "0.1.0" });
      const threadId = "t-p-card";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const events = eventsOf(threadId);
      expect(events.map((e) => e.type)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
      expect(events[1]).toMatchObject({ setup: true, message: expect.stringContaining("Murage needs") });
      expect(events[2]).toMatchObject({ ok: false, stopReason: "failed" });
    } finally { resetVersionProbeBackoff(); }
  });

  it("P control: an idle dispose resolves and says nothing", async () => {
    await create();
    await instance.dispose();
    expect(recorder.events).toEqual([]);
  });

  it("close-confirmed stop: interruptTurn resolves only after the pi child has exited", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-pi-close-"));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    try {
      const pidFile = join(scratch, "pi.pid");
      await create("permission", { FAKE_PI_PID_FILE: pidFile, FAKE_PI_LINGER_MS: "400" });
      const threadId = "t-close-confirmed";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      await recorder.until((e) => e.type === "request.opened");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
      expect(alive(pid)).toBe(false);
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([
        expect.objectContaining({ turnId, ok: true, stopReason: "cancelled" }),
      ]);
      await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    } finally {
      removeTempDirSync(scratch);
    }
  });

  it("waits for the abort reply and the engine's session flush even when turn_end arrives first", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-pi-abort-"));
    try {
      const marker = join(scratch, "flushed");
      const commands = join(scratch, "commands.jsonl");
      await create("permission", { FAKE_PI_ABORT_MS: "250", FAKE_PI_ABORT_MARKER: marker, FAKE_PI_COMMAND_LOG: commands });
      const threadId = "t-abort-flush";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      await recorder.until(e => e.type === "request.opened");
      const stopped = instance.adapter.interruptTurn(threadId);
      const joined = instance.adapter.interruptTurn(threadId);
      const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(existsSync(marker)).toBe(false);
      await expect(stopped).resolves.toEqual({ closeConfirmed: true });
      await expect(joined).resolves.toEqual({ closeConfirmed: true });
      expect(readFileSync(marker, "utf8")).toBe("session flushed");
      expect(readFileSync(commands, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(command => command.type === "abort")).toHaveLength(1);
      expect(recorder.events.filter(e => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
      expect(recorder.events.filter(e => e.type === "runtime.error")).toEqual([]);
    } finally { await instance?.dispose(); removeTempDirSync(scratch); }
  });

  it("bounds a silent abort reply before requesting termination", async () => {
    await create("permission", { FAKE_PI_ABORT_SILENT: "1" });
    const threadId = "t-abort-timeout";
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
    await recorder.until(e => e.type === "request.opened");
    const start = Date.now();
    await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
    expect(Date.now() - start).toBeGreaterThanOrEqual(CLI_TERM_GRACE_MS - 50);
    expect(recorder.events.filter(e => e.type === "runtime.error")).toEqual([]);
  }, 15_000);

  it("writes models.json and set_model for a host::model inject pick", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-turn-inject-"));
    const dump = join(home, "dump.jsonl");
    await create(undefined, { HOME: home, FAKE_PI_DUMP: dump });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-inject",
      text: "hi",
      model: encodeInjectId("omlx", "MiniMax-M3-4bit"),
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const dumps = readFileSync(dump, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { setModel?: { provider: string; modelId: string } });
    expect(dumps.some((row) => row.setModel?.provider === "omlx" && row.setModel?.modelId === "MiniMax-M3-4bit")).toBe(
      true,
    );
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: { omlx: { baseUrl: string; models: Array<{ id: string }> } };
    };
    expect(written.providers.omlx.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(written.providers.omlx.models.some((m) => m.id === "MiniMax-M3-4bit")).toBe(true);
  });

  // q1026-pimaxtok: pi sends a row's maxTokens as max_tokens on every request, so the row
  // carries the model's own reply limit (the window a local server reports), never a Murage cap.
  it.each([
    { name: "a new row on a 64k server", nCtx: 65_536, row: undefined, expected: 65_536 },
    { name: "a row an older Murage capped at 16384", nCtx: 65_536, row: { contextWindow: 65_536, maxTokens: 16_384 }, expected: 65_536 },
    { name: "a row the user sized", nCtx: 65_536, row: { contextWindow: 65_536, maxTokens: 8_000 }, expected: 8_000 },
    { name: "a server that reports no window", nCtx: undefined, row: undefined, expected: 16_384 },
    // A server restarted with a smaller window: a Murage row follows it, so pi never asks
    // the server for more than it can hold; a row the user sized stays as they set it.
    { name: "a Murage row after the window shrank", nCtx: 32_768, row: { contextWindow: 65_536, maxTokens: 65_536 }, expected: 32_768 },
    { name: "an older Murage row after the window shrank", nCtx: 32_768, row: { contextWindow: 65_536, maxTokens: 16_384 }, expected: 32_768 },
    { name: "a row the user sized after the window shrank", nCtx: 32_768, row: { contextWindow: 65_536, maxTokens: 8_000 }, window: 65_536, expected: 8_000 },
  ])("PIMAXTOK a Pi turn on a local model writes its reply limit: $name", async ({ nCtx, row, window, expected }) => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-maxtok-"));
    const server = createServer((req, res) => {
      res.writeHead(req.url === "/props" && nCtx ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/props" && nCtx ? { default_generation_settings: { n_ctx: nCtx } } : { error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const id = "srv_abcdef012345";
    const model = "fixture-model-27b";
    try {
      configureLocalServerStore(join(home, "data"));
      writeLocalServers([{ id, name: "Fixture host", kind: "llamacpp", apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, createdAt: 1, updatedAt: 1 }]);
      if (row) {
        mkdirSync(join(home, ".pi", "agent"), { recursive: true });
        writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers: { [id]: { models: [{ id: model, name: model, ...row }] } } }));
      }
      const dump = join(home, "selection.jsonl");
      await create(undefined, { HOME: home, USERPROFILE: home, MURAGE_PROBE_LOCAL_INJECT: "1", FAKE_PI_DUMP: dump });
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-maxtok-${newId()}`, text: "hi", model: encodeInjectId(id, model) });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
        providers: Record<string, { models: Array<{ id: string; contextWindow: number; maxTokens: number }> }>;
      };
      const selected = row ? `${id}-2` : id;
      expect(readFileSync(dump, "utf8").trim().split("\n").map(line => JSON.parse(line).setModel)).toContainEqual({ provider: selected, modelId: model });
      if (row) expect(written.providers[id]).toStrictEqual({ models: [{ id: model, name: model, ...row }] });
      const entry = written.providers[selected]!.models.find((m) => m.id === model);
      expect({ contextWindow: entry?.contextWindow, maxTokens: entry?.maxTokens }).toEqual({ contextWindow: window ?? nCtx ?? 131_072, maxTokens: expected }); // PIMAXTOK-row
    } finally {
      configureLocalServerStore(null);
      clearLocalContextCacheForTests();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempDirSync(home);
    }
  });

  // A server restarted with a smaller window while Murage keeps running: the next turn
  // reads the window again, so pi never asks for more than the server now holds.
  it("PIMAXTOK a Pi turn after the server restarted with a smaller window writes the new window", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-maxtok-"));
    let nCtx = 65_536;
    const server = createServer((req, res) => {
      res.writeHead(req.url === "/props" ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/props" ? { default_generation_settings: { n_ctx: nCtx } } : { error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const id = "srv_abcdef012345";
    const model = "fixture-model-27b";
    const row = () => {
      const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
        providers: Record<string, { models: Array<{ id: string; contextWindow: number; maxTokens: number }> }>;
      };
      const entry = written.providers[id]!.models.find((m) => m.id === model);
      return { contextWindow: entry?.contextWindow, maxTokens: entry?.maxTokens };
    };
    try {
      configureLocalServerStore(join(home, "data"));
      writeLocalServers([{ id, name: "Fixture host", kind: "llamacpp", apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, createdAt: 1, updatedAt: 1 }]);
      await create(undefined, { HOME: home, USERPROFILE: home, MURAGE_PROBE_LOCAL_INJECT: "1" });
      const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-maxtok-${newId()}`, text: "hi", model: encodeInjectId(id, model) });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      nCtx = 32_768;
      const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-maxtok-${newId()}`, text: "hi", model: encodeInjectId(id, model) });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      expect(row()).toEqual({ contextWindow: 32_768, maxTokens: 32_768 }); // PIMAXTOK-restart
    } finally {
      configureLocalServerStore(null);
      clearLocalContextCacheForTests();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempDirSync(home);
    }
  });
});

describe("splitPiModel", () => {
  it("splits native provider/model composites, including slashes in the model id", () => {
    expect(splitPiModel("ollama-cloud/glm-5.2")).toEqual({ provider: "ollama-cloud", modelId: "glm-5.2" });
    expect(splitPiModel("openai/gpt-4o")).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(splitPiModel("openrouter/qwen/qwen3-coder-next")).toEqual({
      provider: "openrouter",
      modelId: "qwen/qwen3-coder-next",
    });
  });

  it("splits live-host inject ids on ::, not /", () => {
    expect(splitPiModel("omlx::MiniMax-M3-4bit")).toEqual({ provider: "omlx", modelId: "MiniMax-M3-4bit" });
    expect(splitPiModel("ollama::llama3.1:70b")).toEqual({ provider: "ollama", modelId: "llama3.1:70b" });
    expect(splitPiModel("unsloth::unsloth/gemma-4-26B-A4B-it-GGUF")).toEqual({
      provider: "unsloth",
      modelId: "unsloth/gemma-4-26B-A4B-it-GGUF",
    });
  });

  it("returns null for empty or unstructured ids", () => {
    expect(splitPiModel("")).toBeNull();
    expect(splitPiModel("glm-5.2")).toBeNull();
  });
});

describe("preferPiInjectRows", () => {
  it("drops host/model rows when the same live host::model is present", () => {
    const catalog = preferPiInjectRows({
      default: "omlx/MiniMax-M3-4bit",
      options: [
        { id: "omlx/MiniMax-M3-4bit", label: "MiniMax-M3-4bit", custom: true },
        { id: "openai/gpt-4o", label: "GPT-4o", custom: true },
        { id: "omlx::MiniMax-M3-4bit", label: "MiniMax-M3-4bit (oMLX)", custom: true, loaded: true },
      ],
    });
    expect(catalog.options.map((o) => o.id)).toEqual(["openai/gpt-4o", "omlx::MiniMax-M3-4bit"]);
    expect(catalog.default).toBe("omlx::MiniMax-M3-4bit");
  });

  it("leaves the catalog alone when there are no inject rows", () => {
    const catalog = {
      default: "omlx/keep",
      options: [{ id: "omlx/keep", label: "keep", custom: true as const }],
    };
    expect(preferPiInjectRows(catalog)).toEqual(catalog);
  });
});

describe("ensurePiInjectModel", () => {
  it("upserts a provider into ~/.pi/agent/models.json without dropping existing models", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-inject-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          omlx: {
            baseUrl: "http://127.0.0.1:8080/v1",
            api: "openai-completions",
            apiKey: "omlx",
            compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
            models: [{ id: "keep-me", name: "Keep me", contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      }),
    );
    const before = JSON.parse(readFileSync(join(home, ".pi/agent/models.json"), "utf8")).providers.omlx;
    const split = ensurePiInjectModel("omlx::MiniMax-M3-4bit", { HOME: home });
    expect(split).toEqual({ provider: "omlx-2", modelId: "MiniMax-M3-4bit" });
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: {
        [id: string]: {
          baseUrl: string;
          api: string;
          apiKey: string;
          models: Array<{ id: string; contextWindow?: number }>;
        };
      };
    };
    expect(written.providers.omlx.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(written.providers.omlx.api).toBe("openai-completions");
    expect(written.providers.omlx.apiKey).toBe("omlx");
    expect(written.providers.omlx).toStrictEqual(before);
    expect(written.providers["omlx-2"]).toMatchObject({ baseUrl: before.baseUrl, apiKey: before.apiKey, models: [{ id: "MiniMax-M3-4bit" }] });
    expect(Object.values(written.providers).flatMap(provider => provider.models.map(m => m.id))).toEqual(["keep-me", "MiniMax-M3-4bit"]);
    expect(written.providers.omlx.models[0]).toMatchObject({ id: "keep-me", contextWindow: 8192 });
  });

  it("writes Unsloth's studio token, not the placeholder", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-unsloth-"));
    const split = ensurePiInjectModel("unsloth::Qwen3.8-27B", {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(split).toEqual({ provider: "unsloth", modelId: "Qwen3.8-27B" });
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: { unsloth: { apiKey: string; baseUrl: string } };
    };
    expect(written.providers.unsloth.apiKey).toBe("unsloth-secret");
    expect(written.providers.unsloth.baseUrl).toBe(localHost("unsloth")!.baseUrl);
  });

  it("leaves official slugs and the models.json file untouched", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-cloud-"));
    expect(ensurePiInjectModel("openai/gpt-4o", { HOME: home })).toEqual({ provider: "openai", modelId: "gpt-4o" });
    expect(() => readFileSync(join(home, ".pi", "agent", "models.json"))).toThrow();
  });

  it("does not destroy a malformed models.json", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-pi-badjson-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const path = join(home, ".pi", "agent", "models.json");
    writeFileSync(path, "not json");
    expect(ensurePiInjectModel("omlx::MiniMax-M3-4bit", { HOME: home })).toEqual({
      provider: "omlx",
      modelId: "MiniMax-M3-4bit",
    });
    expect(readFileSync(path, "utf8")).toBe("not json");
  });
});

describe("applyPiLocalCatalog", () => {
  it("merges live inject rows onto the probed catalog", async () => {
    const catalog = await applyPiLocalCatalog(
      {
        default: "openai/gpt-4o",
        options: [
          { id: "openai/gpt-4o", label: "GPT-4o", custom: true },
          { id: "omlx/MiniMax-M3-4bit", label: "MiniMax-M3-4bit", custom: true },
        ],
      },
      { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        if (String(url).includes(":8080")) {
          return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3-4bit" }] }), { status: 200 });
        }
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options.some((o) => o.id === "omlx::MiniMax-M3-4bit")).toBe(true);
    expect(catalog.options.some((o) => o.id === "omlx/MiniMax-M3-4bit")).toBe(false);
    expect(catalog.options.some((o) => o.id === "openai/gpt-4o")).toBe(true);
  });
});

describe("PiDriver snapshot", () => {
  beforeEach(() => chmodSync(FAKE_CLI, 0o755));

  it("reports available with the CLI version against the fake", async () => {
    const instance = await PiDriver.create({
      instanceId: "pi-snap",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("available");
    expect(snap.version).toBe("pi 0.84.2 (fake)");
    expect(snap.authenticated).toBe(true);
    await instance.dispose();
  });

  it("reports unavailable with a reason when the CLI is missing", async () => {
    const instance = await PiDriver.create({
      instanceId: "pi-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "pi-definitely-not-on-path-xyz", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("unavailable");
    expect(snap.reason).toMatch(/not found/);
    await instance.dispose();
  });
});
// A4: pi RPC stdout is framed by line before any parse. MAIN-RULING cause22-no-transport-caps (1.0.21) deleted the 32 MiB frame
// cap: a frame over it is read whole and its turn completes (this row asserted frame_too_large before). An unterminated frame no
// longer fails early (held until its newline or the process end, as upstream), so its two rows (turn and catalog probe) are gone.
describe("PiDriver bounded ingress (A4)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async () => {
    instance = await PiDriver.create({
      instanceId: "pi-bounded",
      displayName: "pi Bounded",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    bindFixtureAdapter(instance.adapter);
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
    const oversized = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-oversize", text: "__fixture_oversize_frame__", model: "ollama-cloud/glm-5.2" });
    const ordinary = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ordinary", text: "hi", model: "ollama-cloud/glm-5.2" });
    // A lost or cut frame leaves the turn open: the wait ends quietly so that case fails at the completion assertion below.
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === oversized.turnId, 60_000).catch(() => undefined);
    const other = await recorder.until((e) => e.type === "turn.completed" && e.turnId === ordinary.turnId, 20_000).catch(() => undefined);

    expect(done, "the turn whose frame is over 32 MiB completes").toMatchObject({ ok: true });
    expect(other).toMatchObject({ ok: true, stopReason: "end_turn" });
    const reply = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.threadId === "t-oversize");
    expect(Buffer.byteLength((reply as { text: string } | undefined)?.text ?? ""), "the whole frame reached the turn").toBe(32 * 1024 * 1024 + 1024 + Buffer.byteLength("Hello from pi"));
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.threadId === "t-oversize")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === oversized.turnId)).toHaveLength(1);
  }, 120_000);

  it("still carries a valid 14 MiB multibyte frame intact", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-large", text: "__fixture_large_frame__", model: "ollama-cloud/glm-5.2" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 90_000);

    expect(done).toMatchObject({ ok: true });
    const reply = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.threadId === "t-large");
    const text = (reply as { text: string } | undefined)?.text ?? "";
    expect(text.startsWith("éé")).toBe(true);
    expect(Buffer.byteLength(text)).toBe(14 * 1024 * 1024 + Buffer.byteLength("Hello from pi"));
  }, 120_000);
});

// Pi runs its tools without asking anybody. pi-permission-gate.ts asks Murage
// first, so Ask mode can ask and Full access can stop before a delete, a
// payment or a new contact (server/stop-line.ts reads `toolCall`).
describe("PiDriver approvals gate (fake CLI)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  const dumps: string[] = [];
  const create = async (fullAuto: boolean, environment: Record<string, string> = {}, bound = true) => {
    const dump = join(tmpdir(), `murage-pi-gate-${newId()}.jsonl`);
    dumps.push(dump);
    instance = await PiDriver.create({
      instanceId: "pi-gate",
      displayName: "pi Gate",
      environment: { FAKE_PI_MODE: "gate", FAKE_PI_DUMP: dump, ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto },
    });
    // Unbound probes exercise the instance and turn permission switches alone.
    if (bound) bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
    return dump;
  };
  // The last launch is the turn's; the first is the catalog probe at create.
  const argvOf = (dump: string) => (readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.argv).at(-1) ?? {}) as { argv: string[]; gate: { secretLength: number; prefixes: string; mode: string | null } | null };
  beforeEach(() => { ensureDirs(); chmodSync(FAKE_CLI, 0o755); });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    for (const dump of dumps.splice(0)) rmSync(dump, { force: true });
  });

  const launchInventoryCosts = new Map<number,object>();
  it.each([50,5000])("review context: real Pi launch passes only a shared path at %i retained tasks", async count => {
    const cwd = fixtureBotFolder();
    const registered = join(cwd, 'registered');
    mkdirSync(registered);
    const wiring = installPiRootInventoryWiring({bots:()=>[{id:'review-fixture',cwd:registered,tasks:Array.from({length:count},(_,i)=>({threadId:String(i),cwd:join(registered,'task-'+i)}))}],groups:()=>[],groupRoots:()=>[],onChange:()=>()=>{}},registeredWipeProjects);
    const before = {...wiring.stats};
    const snapshots = vi.spyOn(registeredWipeProjects,'snapshot');
    let captured: {path:string; value:unknown; build:string|undefined} | undefined;
    const realSpawn = procs.spawnCli;
    const spy = vi.spyOn(procs, 'spawnCli').mockImplementation((...args) => {
      if (!args[1].includes('--version') && args[2]?.env?.MURAGE_PI_GATE) {
        const path = args[2].env.MURAGE_PI_WIPE_CONTEXT_FILE;
        captured = {path:path ?? '',value:path ? JSON.parse(readFileSync(path,'utf8')) : null,build:args[2].env.BUILD_DIR};
      }
      return realSpawn(...args);
    });
    try {
      await create(false, {BUILD_DIR:join(registered,'build')}, false);
      const {turnId} = await instance!.adapter.sendTurn({cwd,threadId:'review-context',text:'fixture',noLimits:true,releaseBinding:null as never});
      // MAIN RULING 1114-PI-ROOTS-PUBLISH-ON-CHANGE: launch passes only the shared path.
      expect(captured?.value).toMatchObject({context:{project:cwd},inventoryPath:inventoryPath()});
      expect(captured?.value).not.toHaveProperty('roots');
      const cost = {snapshots:snapshots.mock.calls.length,roots:wiring.stats.rootsVisited-before.rootsVisited,bytes:wiring.stats.serializedBytes-before.serializedBytes,publications:wiring.stats.publications-before.publications};
      const measured = {...cost,descriptorWrites:captured?1:0,descriptorBytes:Buffer.byteLength(JSON.stringify(captured?.value))};
      launchInventoryCosts.set(count,measured);
      console.info('pi-roots real launch operations',JSON.stringify({count,...measured}));
      expect(measured.descriptorWrites).toBe(1);expect(measured.descriptorBytes).toBeLessThan(4096);
      if(launchInventoryCosts.size===2)expect(launchInventoryCosts.get(50)).toEqual(launchInventoryCosts.get(5000));
      expect(cost).toEqual({snapshots:0,roots:0,bytes:0,publications:0});
      snapshots.mockRestore();
      expect(JSON.parse(readFileSync(inventoryPath(),'utf8').split('\n').slice(1).join('\n'))).toEqual(expect.arrayContaining([...registeredWipeProjects.snapshot()]));
      expect(captured?.build).toBe(join(registered,'build'));
      await recorder!.until(e => e.type === 'request.opened' && e.turnId === turnId);
      await instance!.adapter.respondToRequest('review-context','ask-host',{behavior:'deny',message:'fixture'});
      await recorder!.until(e => e.type === 'turn.completed' && e.turnId === turnId);
      await instance!.dispose();
      expect(existsSync(captured!.path)).toBe(false);
    } finally {
      spy.mockRestore();
      snapshots.mockRestore();wiring.dispose();registeredWipeProjects.dropBot('review-fixture');
    }
  });

  it("failed inventory invalidation hard-stops the owned Pi child and fences later launches", async () => {
    const {writeFileAtomic}=await import('../atomic.ts');
    const cwd=fixtureBotFolder();let reject=false,listener:((change:import('../store.ts').StoreChange)=>void)|undefined;
    const wiring=installPiRootInventoryWiring({bots:()=>[],groups:()=>[],groupRoots:()=>[],onChange:fn=>{listener=fn;return()=>{};}},registeredWipeProjects,{write:(path,data)=>{if(reject)throw Error('fixture pending denied');writeFileAtomic(path,data,{mode:0o600});}});
    const realSpawn=procs.spawnCli;let child:ReturnType<typeof procs.spawnCli>|undefined;
    const spawn=vi.spyOn(procs,'spawnCli').mockImplementation((...args)=>{const result=realSpawn(...args);if(args[2]?.env?.MURAGE_PI_GATE)child=result;return result;});
    try {
      await create(false,{},false);
      const {turnId}=await instance!.adapter.sendTurn({cwd,threadId:'inventory-failure',text:'fixture',noLimits:true,releaseBinding:null as never});
      await recorder!.until(e=>e.type==='request.opened'&&e.turnId===turnId);
      expect(child?.pid).toBeGreaterThan(0);const kill=vi.spyOn(child!,'kill');
      reject=true;expect(()=>listener!({type:'workroot',owner:'group:fixture',paths:[cwd]})).toThrow('fixture pending denied');
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      await recorder!.until(e=>e.type==='turn.completed'&&e.turnId===turnId);
      await vi.waitFor(()=>expect(child!.exitCode!==null||child!.signalCode!==null).toBe(true));
      const launches=spawn.mock.calls.length;
      await expect(instance!.adapter.sendTurn({cwd,threadId:'inventory-fenced',text:'fixture',noLimits:true,releaseBinding:null as never})).rejects.toThrow('wipe-root-inventory-unavailable');
      expect(spawn.mock.calls.length).toBe(launches);
    } finally {
      reject=false;listener!({type:'workroot-reset'});wiring.dispose();spawn.mockRestore();
    }
  });

  it("inventory failure reentered during spawn kills the child before consumer registration", async () => {
    const {writeFileAtomic}=await import('../atomic.ts');const cwd=fixtureBotFolder();
    let reject=false,listener:((change:import('../store.ts').StoreChange)=>void)|undefined;
    const wiring=installPiRootInventoryWiring({bots:()=>[],groups:()=>[],groupRoots:()=>[],onChange:fn=>{listener=fn;return()=>{};}},registeredWipeProjects,{write:(path,data)=>{if(reject)throw Error('fixture pending denied');writeFileAtomic(path,data,{mode:0o600});}});
    await create(false,{},false);
    const realSpawn=procs.spawnCli;let child:ReturnType<typeof procs.spawnCli>|undefined,kill:unknown;
    const spawn=vi.spyOn(procs,'spawnCli').mockImplementation((...args)=>{
      const result=realSpawn(...args);
      if(args[2]?.env?.MURAGE_PI_GATE){
        child=result;kill=vi.spyOn(result,'kill');reject=true;
        expect(()=>listener!({type:'workroot',owner:'group:fixture',paths:[cwd]})).toThrow('fixture pending denied');
      }
      return result;
    });
    try {
      const error=await instance!.adapter.sendTurn({cwd,threadId:'inventory-spawn-failure',text:'fixture',noLimits:true,releaseBinding:null as never}).then(()=>undefined,error=>error);
      expect(kill).toHaveBeenCalledWith('SIGKILL');expect(error?.message).toBe('wipe-root-inventory-unavailable');
      await vi.waitFor(()=>expect(child!.exitCode!==null||child!.signalCode!==null).toBe(true));
    } finally {
      if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');procs.killCliTree(child);}
      reject=false;listener!({type:'workroot-reset'});wiring.dispose();spawn.mockRestore();
    }
  });

  it("T-R3-PI-UNBOUND-MOUNT-REFUSED: an unbound mounted turn gets the same clean refusal, never the raw revoked code", async () => {
    await create(false, {}, false);
    const admissionNotLaunched = vi.fn();
    const err = await instance!.adapter.sendTurn({ threadId: `t-unbound-mount-${newId()}`, text: "hello", admissionNotLaunched,
      integrations: { agents: { command: process.execPath, args: [], env: {} } } } as any).then(() => null, (e: Error) => e);
    expect(err?.message).toContain("Murage keeps this bot's memory out of Pi's tools.");
    expect(err?.message).not.toContain("MEMORY_CONTEXT_REVOKED");
    expect(admissionNotLaunched).toHaveBeenCalledWith("toolTurnRefused");
    expect(recorder!.events).toEqual([]);
  });

  it("T-R3-PI-BOUND-MOUNT-REFUSED", async () => {
    await create(false, {}, false);
    const admissionNotLaunched = vi.fn();
    const turn = fixtureMountTurn({ threadId: `t-bound-mount-${newId()}`, text: "hello", admissionNotLaunched,
      integrations: { agents: { command: process.execPath, args: [], env: {} } } });
    expect(turn.releaseBinding).toBeTruthy();
    await expect(instance!.adapter.sendTurn(turn)).rejects.toThrow("Murage keeps this bot's memory out of Pi's tools.");
    expect(admissionNotLaunched).toHaveBeenCalledWith("toolTurnRefused");
    expect(recorder!.events).toEqual([]);
  });

  it.each([
    [{ behavior: "allow" as const }, "allow"],
    [{ behavior: "deny" as const, message: "private-owner-note" }, "deny.owner"],
    [{ behavior: "allow" as const, updatedInput: { command: "narrowed" } }, "deny.policy"],
    [{ behavior: "deny" as const, source: "narrow" as const, message: "private-path" }, "deny.policy"],
  ] as const)("T-PI-DECISION-FIXED / T-PI-NARROW-DENIES / T-PI-MODE: driver code-only reply %#", async (decision, code) => {
    const dump = await create(false, { MURAGE_PI_GATE_MODE: "open" });
    const threadId = `t-tier-f-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "check" });
    await recorder!.until(e => e.type === "request.opened" && e.turnId === turnId);
    expect(argvOf(dump).gate?.mode).toBe("bound");
    await instance!.adapter.respondToRequest(threadId, "ask-host", decision);
    await recorder!.until(e => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(r => r.uiResponse);
    expect(replies).toEqual([{ uiResponse: { type: "extension_ui_response", id: "ask-host", value: JSON.stringify({ code }) } }]);
  });

  // 1.0.25 core (q1025-memcore r17): the driver hands the gate the MURAGE_MEMCORE switch as MURAGE_PI_MEMCORE, and nothing when it is off.
  it.each([["1", "1"], [undefined, null], ["0", null]] as const)("W-FORGET-NOCARD-PI-ENV with MURAGE_MEMCORE %s the engine is launched with MURAGE_PI_MEMCORE %s", async (set, handed) => {
    const before = process.env.MURAGE_MEMCORE;
    if (set === undefined) delete process.env.MURAGE_MEMCORE; else process.env.MURAGE_MEMCORE = set;
    try {
      const dump = await create(false, { MURAGE_PI_GATE_MODE: "open" });
      const threadId = `t-memcore-${newId()}`;
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "check" });
      await recorder!.until(e => e.type === "request.opened" && e.turnId === turnId);
      expect([argvOf(dump).gate?.mode, (argvOf(dump).gate as any)?.memcore]).toEqual(["bound", handed]);
      await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "allow" });
      await recorder!.until(e => e.type === "turn.completed" && e.turnId === turnId);
    } finally { if (before === undefined) delete process.env.MURAGE_MEMCORE; else process.env.MURAGE_MEMCORE = before; }
  });

  // Section (d) of APP-GRANT-FIXPLAN-r6 (Rules 74a, 74d): F12 is computed per ask when its card opens, in the generation
  // it opens in; the turn keeps no record of its own
  it("checks each ask's environment in the generation its card opens in", async () => {
    await create(false, { FAKE_PI_GATE_TWICE: "1" });
    // Setup may already have loaded procs before node:child_process mocks.
    // Observe the live fixed-helper launcher and let its real probe execute.
    const probes = vi.spyOn(procs, "execCli");
    const probeRuns = () => probes.mock.calls.filter(([, args]) => args.at(-1)?.startsWith("if [ -f /usr/bin/env ];")).length;
    const threadId = `t-gen-pi-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "tidy up" });
    const first = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId && e.requestId === "ask-host") as any;
    expect(probeRuns()).toBe(1);
    expect(first.execEnv?.shell.at(-1)).toBe("-c");
    expect(approveStartupWrite()).toBe(true);
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "deny", message: "not this one" });
    const second = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId && e.requestId === "ask-host-2") as any;
    expect(probeRuns()).toBe(2);
    expect(second.execEnv?.shell.at(-1)).toBe("-c");
    await instance!.adapter.respondToRequest(threadId, "ask-host-2", { behavior: "deny", message: "no" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    probes.mockRestore();
  });

  // Astra r6 item 8: only the gate's command ask is checked, so only a command card can carry U20
  it("checks only a command ask's environment; a write ask carries the handed map, unchecked", async () => {
    await create(false, { FAKE_PI_GATE_CALL: JSON.stringify({ tool: "write", input: { path: "/tmp/murage-u20-scope", content: "x" } }) });
    resetExecChecks();
    const threadId = `t-u20-pi-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "write it" });
    const ask = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId && e.requestId === "ask-host") as any;
    expect(ask.tool).toBe("Write");
    expect(execChecks.runs).toBe(0);
    expect(ask.execEnv?.shell.at(-1)).toBe("-c");
    expect(ask.execEnv?.unread).toBeUndefined();
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "deny", message: "no" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
  });

  // PRODUCT CHANGE Tier F §1: keep these tip byte assertions under explicit open admission.
  it("loads the gate and carries the real command to the stop line", async () => {
    const dump = await create(false, {}, false);
    const threadId = `t-gate-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), releaseBinding: null as never, threadId, text: "tidy up" });
    const ask = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(ask).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf ~/Documents/old",
      toolCall: { name: "bash", input: { command: "rm -rf ~/Documents/old" } },
    });
    const row = argvOf(dump);
    expect(row.argv.join(" ")).toMatch(/-e \S*pi-permission-gate\.(ts|js)/);
    expect(row.gate?.secretLength).toBe(48);
    expect(row.gate?.mode).toBe("open");
    // an own tool carries no mcp identity; F12 rides on the ask (Rule 74)
    expect(ask).not.toHaveProperty("toolIdentity");
    expect((ask as { execEnv?: { shell: string[] } }).execEnv?.shell.at(-1)).toBe("-c");
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "deny", message: "this would read .env; exclude it" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.uiResponse);
    // Rule 73d: the answer is a value the gate parses, never a bare cancel
    expect(replies).toEqual([{ uiResponse: { type: "extension_ui_response", id: "ask-host", value: JSON.stringify({ deny: true, reason: "this would read .env; exclude it" }) } }]);
  });

  it("T-R3-PI-ABSENT-BINDING-IS-UNBOUND", async () => {
    const dump = await create(false, {}, false);
    const threadId = `t-gate-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "tidy up" });
    const ask = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(ask).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf ~/Documents/old",
      toolCall: { name: "bash", input: { command: "rm -rf ~/Documents/old" } },
    });
    const row = argvOf(dump);
    expect(row.argv.join(" ")).toMatch(/-e \S*pi-permission-gate\.(ts|js)/);
    expect(row.gate?.secretLength).toBe(48);
    expect(row.gate?.mode).toBe("open");
    // an own tool carries no mcp identity; F12 rides on the ask (Rule 74)
    expect(ask).not.toHaveProperty("toolIdentity");
    expect((ask as { execEnv?: { shell: string[] } }).execEnv?.shell.at(-1)).toBe("-c");
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "deny", message: "this would read .env; exclude it" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.uiResponse);
    // Rule 73d: the answer is a value the gate parses, never a bare cancel
    expect(replies).toEqual([{ uiResponse: { type: "extension_ui_response", id: "ask-host", value: JSON.stringify({ deny: true, reason: "this would read .env; exclude it" }) } }]);
  });

  it("Allow answers the editor with the input the gate sent, unchanged", async () => {
    const dump = await create(false, {}, false);
    const threadId = `t-gate-allow-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), releaseBinding: null as never, threadId, text: "tidy up" });
    await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId);
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "allow" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.uiResponse);
    expect(JSON.parse(replies[0].uiResponse.value)).toEqual({ allow: true, input: { command: "rm -rf ~/Documents/old" } });
  });

  it.each([
    ["a call over the cap", { tool: "bash", truncated: true }],
    ["an unproven mount", { tool: "x_y", mount: "not_mounted", mcpTool: "y", input: { a: 1 } }],
    ["a missing required field", { tool: "bash", input: {} }],
  ])("S4: on %s Allow tells the gate to run what it holds, and Deny stays a deny", async (_name, call) => {
    const dump = await create(false, { FAKE_PI_GATE_CALL: JSON.stringify(call) }, false);
    const threadId = `t-gate-keep-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), releaseBinding: null as never, threadId, text: "go" });
    await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId);
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "allow" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const replies = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.uiResponse);
    expect(JSON.parse(replies[0].uiResponse.value)).toEqual({ allow: true, keep: true });
    const denied = `t-gate-keep-deny-${newId()}`;
    const second = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), releaseBinding: null as never, threadId: denied, text: "go" });
    await recorder!.until((e) => e.type === "request.opened" && e.turnId === second.turnId);
    await instance!.adapter.respondToRequest(denied, "ask-host", { behavior: "deny", message: "no" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const after = readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.uiResponse);
    expect(JSON.parse(after.at(-1).uiResponse.value)).toEqual({ deny: true, reason: "no" });
  });

  it("T14: a confirm from any other extension is unproven (empty identity), whatever its title says", async () => {
    await create(false, { FAKE_PI_GATE_FORGE: "1" });
    const threadId = `t-gate-forge-${newId()}`;
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "tidy up" });
    const ask = await recorder!.until((e) => e.type === "request.opened" && e.turnId === turnId);
    expect(ask).not.toHaveProperty("toolCall");
    expect(ask).toMatchObject({ tool: "murage-gate:not-the-secret", toolIdentity: { namespace: "", name: "" } });
    await instance!.adapter.respondToRequest(threadId, "ask-host", { behavior: "deny" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
  });

  // Gap 4: routeAsks loads Pi's permission gate even on a fullAuto instance.
  it("routeAsks overrides only Pi skip-all gate setting", async () => {
    for (const fullAuto of [false, true]) {
      if (fullAuto) { recorder!.stop(); await instance!.dispose(); }
      const dump = await create(fullAuto, { FAKE_PI_MODE: "happy" }, false);
      for (const [turn, enforced] of [false, true, false].entries()) {
        const sent = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(),
          threadId: `t-enforce-${fullAuto}-${turn}`, text: "hi",
          ...(enforced ? { routeAsks: true as const } : {}),
        });
        await recorder!.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
        const row = argvOf(dump);
        const gated = !fullAuto || enforced;
        expect(row.argv.some((arg) => /pi-permission-gate\.(ts|js)$/.test(arg))).toBe(gated);
        if (gated) expect(row.gate?.secretLength).toBe(48);
        else expect(row.gate).toBeNull();
      }
    }
  });

  it("stays off when the instance skips asks and the bot is not on Full access, and on when it is", async () => {
    const off = await create(true, { FAKE_PI_MODE: "happy" }, false);
    const first = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-gate-off-${newId()}`, text: "hi" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(argvOf(off).argv.join(" ")).not.toMatch(/pi-permission-gate/);
    expect(argvOf(off).gate).toBeNull();
    recorder!.stop();
    await instance!.dispose();

    const on = await create(true, { FAKE_PI_MODE: "happy" }, false);
    const second = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-gate-on-${newId()}`, text: "hi", stopLine: true });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(argvOf(on).argv.join(" ")).toMatch(/pi-permission-gate/);
  });

  it("is on when the instance skips asks and the bot is on Ask or Auto", async () => {
    const on = await create(true, { FAKE_PI_MODE: "happy" });
    const turn = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-gate-route-${newId()}`, text: "hi", routeAsks: true });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
    expect(argvOf(on).argv.join(" ")).toMatch(/pi-permission-gate/);
  });
});

describe("the gate table, not a prefix list, decides (Rule 14)", () => {
  it("stamps every written server with its mountId and the gate flag, and hands no prefix list", async () => {
    await expectPiMountRefusedOnBothPaths({ composio: { command: "node", args: ["connector-proxy.js"], env: {} } });
  });
});

describe("piGateAsk", () => {
  const records = [
    { engineName: "murage_connectors", mountId: "own:connector", provenance: "own" as const },
    { engineName: "composio", mountId: "own:connector", provenance: "own" as const },
    { engineName: "ghost", mountId: "custom:ghost", provenance: "custom" as const },
  ];
  const mcp = (tool: string, mount: string, mcpTool: string, extra: object) => JSON.stringify({ tool, mount, mcpTool, ...extra });
  it("reads a file edit with its whole input, as a file the stop line can place", () => {
    const input = { path: "/Users/owner/notes.md", content: "BODY" };
    expect(piGateAsk(JSON.stringify({ tool: "write", input }))).toEqual({
      tool: "Write", summary: "Write /Users/owner/notes.md", toolCall: { name: "write", input }, gateInput: input, filePaths: ["/Users/owner/notes.md"],
    });
  });
  it("1.0.4 09-1: the gate's key-file verdict rides on the ask; nothing else adds one", () => {
    const input = { path: "config-link" };
    expect(piGateAsk(JSON.stringify({ tool: "read", input, sensitive: "credential-files" }))).toMatchObject({ tool: "read", localHold: "credential-files" });
    expect(piGateAsk(JSON.stringify({ tool: "read", input }))).not.toHaveProperty("localHold");
    expect(piGateAsk(JSON.stringify({ tool: "read", input, sensitive: 5 }))).not.toHaveProperty("localHold");
  });
  it("T12: a mounted tool is an mcp identity resolved by exact engineName, whatever its suffixed piName", () => {
    const tools = [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "new@example.com" } }];
    const ask = piGateAsk(mcp("murage_connectors_apps_multi_execute_tool_2", "murage_connectors", "APPS_MULTI_EXECUTE_TOOL", { input: { tools } }), records);
    expect(ask.toolCall).toEqual({ name: "mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL", input: { tools } });
    expect(ask.toolIdentity).toEqual({ namespace: "mcp", name: "murage_connectors__APPS_MULTI_EXECUTE_TOOL" });
    expect(JSON.parse(ask.toolInput!)).toEqual({ tools });
    // a session an earlier release started is mounted under the older name
    expect(piGateAsk(mcp("composio_x", "composio", "COMPOSIO_MULTI_EXECUTE_TOOL", { input: { tools } }), records).toolCall?.name).toBe("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL");
  });
  it("a mount that matches no record, or a name holding __, is unproven", () => {
    for (const mount of ["nobody", "a__b", ""]) {
      expect(piGateAsk(mcp("t", mount, "tool", { input: {} }), records)).toMatchObject({ truncated: true, toolIdentity: { namespace: "", name: "" } });
    }
    expect(piGateAsk(mcp("t", "ghost", "tool", { input: {} }), [...records, { engineName: "ghost", mountId: "custom:ghost2", provenance: "custom" }]).toolIdentity).toEqual({ namespace: "", name: "" });
  });
  it("shows a mounted call's arguments and marks a cut bash command", () => {
    const long = `echo ${"x".repeat(5_000)} && rm -rf ~`;
    const bash = piGateAsk(JSON.stringify({ tool: "bash", input: { command: long } }));
    expect(bash.summary).toMatch(/…\[truncated, \d+ characters more\]$/);
  });
  it("marks a message it cannot read, or one the gate cut, as a cut call that never carries the engine's name as its tool", () => {
    expect(piGateAsk("{not json")).toEqual({ tool: "pi", summary: "pi wants to run a tool (the call was cut)", truncated: true });
    const cut = piGateAsk(JSON.stringify({ tool: "bash", truncated: true }));
    expect(cut).toEqual({ tool: "Bash", summary: "pi wants to use bash (the call was cut)", truncated: true });
    expect(piGateAsk(mcp("x", "murage_connectors", "T", { truncated: true }), records)).toMatchObject({ tool: "mcp__murage_connectors__T", truncated: true });
    expect(piGateAsk(JSON.stringify({ tool: "github_create_issue", truncated: true }))).toEqual({ tool: "github_create_issue", summary: "pi wants to use github_create_issue (the call was cut)", truncated: true });
  });
  it("files any other gated tool under pi's own name for it, with its input, never under the engine's name", () => {
    const ask = piGateAsk(JSON.stringify({ tool: "grep", input: { pattern: "x" } }));
    expect(ask).toMatchObject({ tool: "grep", toolCall: { name: "grep", input: { pattern: "x" } } });
    expect(ask.truncated).toBeUndefined();
  });
});

describe("Pi calls the contract cannot read (T64)", () => {
  const verdictOf = (message: string) => {
    const ask = piGateAsk(message);
    return autoVerdict({ autoApprove: true }, ask.tool, ask.summary, {
      call: { toolCall: ask.toolCall, truncated: ask.truncated, inputMissing: ask.toolInputMissing, engine: "pi" },
    });
  };
  it("holds a read with no path and a bash with no command as unread", () => {
    expect(verdictOf(JSON.stringify({ tool: "read", input: {} }))).toMatchObject({ approve: null, source: "unread-call" });
    // a command tool with no command to read is held by the always-ask reader first
    expect(verdictOf(JSON.stringify({ tool: "bash", input: {} }))).toMatchObject({ approve: null, source: "always-ask" });
    expect(piGateAsk(JSON.stringify({ tool: "bash", input: {} })).toolInputMissing).toBe("command");
    expect(piGateAsk(JSON.stringify({ tool: "bash", input: { command: ["rm", "-rf", "/"] } }))).toMatchObject({ tool: "Bash", truncated: true, toolInputMissing: "command" });
    expect(piGateAsk(JSON.stringify({ tool: "write", input: {} }))).toMatchObject({ tool: "Write", truncated: true, toolInputMissing: "path" });
    expect(piGateAsk(JSON.stringify({ tool: "github_create_issue" })).toolInputMissing).toBe("input");
  });
});

describe("piToolErrorDetail", () => {
  it("carries the first line of a failed call's text, with paths cut to their last segment", () => {
    const text = "Capture error: No such file or directory (os error 2) at /Users/x/Library/Murage/outputs/shot.png\nsecond line";
    expect(piToolErrorDetail({ result: { content: [{ type: "text", text }] } })).toBe(
      "Capture error: No such file or directory (os error 2) at …/shot.png",
    );
    expect(piToolErrorDetail({ result: "cannot read /home/bot/data/outputs/shot.png: denied" })).toBe("cannot read …/shot.png: denied");
    expect(piToolErrorDetail({ result: "open C:\\Users\\x\\AppData\\out\\shot.png failed" })).toBe("open …/shot.png failed");
  });
  it("redacts a secret-looking token", () => {
    const out = piToolErrorDetail({ result: "401 with key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }); // secret-scan: fixture
    expect(out).toContain("401");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
  it("masks a credential held in a path whole, before the path is cut", () => {
    const value = `/tmp/${"sk-" + "abcdefghijklmnopqrst"}/rest`;
    expect(piToolErrorDetail({ result: `open failed: token=${value}` })).toBe(`open failed: token=«redacted ${value.length} chars»`);
  });
  it("cuts a path to its last segment when a key sits in the middle of it", () => {
    const key = "sk-" + "abcdefghijklmnopqrst";
    expect(piToolErrorDetail({ result: `open /tmp/${key}/subdir/id_rsa` })).toBe("open …/id_rsa");
    expect(piToolErrorDetail({ result: `open C:\\tmp\\${key}\\Users\\alice\\file.txt failed` })).toBe("open …/file.txt failed");
  });
  it("keeps the mask readable when a key is the last segment of a path", () => {
    const key = "sk-" + "abcdefghijklmnopqrst";
    expect(piToolErrorDetail({ result: `open /tmp/subdir/${key} failed` })).toBe(`open …/«redacted ${key.length} chars» failed`);
  });
  it("keeps to about 200 characters", () => {
    expect(piToolErrorDetail({ result: "x".repeat(900) })!.length).toBeLessThanOrEqual(200);
  });
  it("says nothing when the event carries no usable text", () => {
    expect(piToolErrorDetail({})).toBeUndefined();
    expect(piToolErrorDetail({ result: { content: [] } })).toBeUndefined();
    expect(piToolErrorDetail({ result: "  \n " })).toBeUndefined();
  });
});

useOutsideStoreFixture();
