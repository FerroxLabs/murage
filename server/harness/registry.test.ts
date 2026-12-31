// The registry's contract is forward/backward compatibility: a config
// written by a newer or differently-built app must load as an
// unavailable shadow, never crash the fleet. These tests pin that.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

import type { ModelCatalog } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { instanceAuthFailed, noteInstanceAuthFailure, resetKeyRejectionsForTests } from "../key-rejections.ts";
import { ProviderRegistry } from "./registry.ts";
import { launchesThroughWsl, withWslNote, WSL_ENGINE_NOTE } from "./wsl-launch.ts";

describe("saving a key ends the signed-out mark (item 139)", () => {
  it("a scoped reload clears that engine's mark and leaves the others; a full load clears all", async () => {
    resetKeyRejectionsForTests();
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ claude: { driver: "fake" }, codex: { driver: "fake" }, opencode: { driver: "fake" } });
    for (const id of ["claude", "codex", "opencode"]) noteInstanceAuthFailure(id);
    await registry.reload(new Set(["claude"]), { claude: { driver: "fake" }, codex: { driver: "fake" }, opencode: { driver: "fake" } });
    expect(instanceAuthFailed("claude")).toBe(false);
    expect(instanceAuthFailed("codex")).toBe(true);
    await registry.reload(new Set(["codex"]), { claude: { driver: "fake" }, codex: { driver: "fake" }, opencode: { driver: "fake" } });
    expect(instanceAuthFailed("codex")).toBe(false);
    expect(instanceAuthFailed("opencode")).toBe(true);
    await registry.load({ opencode: { driver: "fake" } });
    expect(instanceAuthFailed("opencode")).toBe(false);
  });
});

describe("the login a sign-in reads", () => {
  it("is the engine's own word, with the rejection mark left out, and null when the engine does not say", async () => {
    resetKeyRejectionsForTests();
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ codex: { driver: "fake" } });
    expect(await registry.engineLogin("codex")).toBeNull();
    (registry as any).byId.get("codex").live.snapshot = async () => ({ state: "available", authenticated: true });
    noteInstanceAuthFailure("codex");
    expect((await registry.describeOne("codex"))?.snapshot.authenticated).toBe(false);
    expect(await registry.engineLogin("codex")).toBe(true);
    expect(await registry.engineLogin("nobody")).toBeUndefined();
    resetKeyRejectionsForTests();
  });
});

describe("ProviderRegistry", () => {
  it("disabled instances never reach driver configuration, creation or discovery", async () => {
    const fake = makeFakeDriver();
    let defaults = 0, decoded = 0, created = 0;
    fake.driver.defaultConfig = () => { defaults++; return {}; };
    fake.driver.decodeConfig = () => { decoded++; return {}; };
    fake.driver.create = async () => { created++; throw new Error("disabled provider ran"); };
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ disabled: { driver: "fake", enabled: false, config: { cli: "/must-not-run" } } });
    const [description] = await registry.describe();
    expect({ defaults, decoded, created }).toEqual({ defaults: 0, decoded: 0, created: 0 });
    expect(registry.get("disabled")).toBeNull();
    expect(registry.instances()).toEqual([]);
    expect(description.snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining("disabled") });
    expect(description.cliCandidates).toEqual([]);
  });
  it("turning an engine off is applied and does not fail when its old process cannot be confirmed stopped yet", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    const sibling = registry.get("b");
    registry.get("a")!.dispose = async () => { throw new Error("CLAUDE_SESSION_NOT_STOPPED: 1 earlier Claude process could not be confirmed stopped"); };
    await expect(registry.reload(new Set(["a"]), { a: { driver: "fake", enabled: false }, b: { driver: "fake" } }))
      // OPENAI-TOOLS-109 rev 5, H2: the unconfirmed instance is handed back so the caller keeps its threads' leases until it closes
      .resolves.toEqual([expect.objectContaining({ instanceId: "a" })]);
    expect(registry.get("a")).toBeNull();
    expect(registry.get("b")).toBe(sibling);
    const described = await registry.describe();
    expect(described.find((entry) => entry.instanceId === "a")).toMatchObject({ enabled: false, snapshot: { state: "unavailable" } });
  });

  it("creates live instances for known drivers", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake", displayName: "Bot A" } });

    const live = registry.get("a");
    expect(live).not.toBeNull();
    expect(live!.driverKind).toBe("fake");
    expect(live!.displayName).toBe("Bot A");
    expect(registry.instances()).toHaveLength(1);
  });

  it("uses defaultConfig when the entry has no config", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    // decodeConfig must NOT have been called — defaultConfig() is used verbatim
    expect(fake.decodedConfigs).toHaveLength(0);
    expect(registry.get("a")).not.toBeNull();
  });

  it("reports cli as overridden only when the raw config sets it", async () => {
    // Regression: override detection used to read the DECODED config, whose
    // cli field is always filled in with the driver default — every instance
    // then showed as "custom" though nothing was touched.
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({
      untouched: { driver: "fake", config: { other: true } },
      overridden: { driver: "fake", config: { cli: "/opt/fake/custom-bin" } },
      bare: { driver: "fake" },
    });

    const described = Object.fromEntries((await registry.describe()).map((d) => [d.instanceId, d]));
    expect(described.untouched.cli).toBeUndefined();
    expect(described.bare.cli).toBeUndefined();
    expect(described.overridden.cli).toBe("/opt/fake/custom-bin");
    expect(described.untouched.cliDefault).toBe("fakebin");
    expect(described.untouched.access).toBe("subscription");
  });

  it("publishes custom-only access from driver metadata", async () => {
    const fake = makeFakeDriver();
    Object.assign(fake.driver.metadata, { access: "custom" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ local: { driver: "fake" } });
    const [described] = await registry.describe();
    expect(described.access).toBe("custom");
  });

  it("keeps an unknown driver as an unavailable shadow instead of failing", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ mystery: { driver: "from-the-future", displayName: "Tomorrow" } });

    expect(registry.get("mystery")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot.state).toBe("unavailable");
    expect(described.snapshot.reason).toContain("from-the-future");
    expect(described.displayName).toBe("Tomorrow");
    expect(described.models.options).toHaveLength(0);
  });

  it("downgrades a config-decode failure to a shadow with the error as reason", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ broken: { driver: "fake", config: { bad: true } } });

    expect(registry.get("broken")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "fake: bad config" });
  });

  it("downgrades a create() rejection to a shadow without touching siblings", async () => {
    const good = makeFakeDriver({ kind: "good" });
    const flaky = makeFakeDriver({ kind: "flaky", failCreate: "boom at create" });
    const registry = new ProviderRegistry([good.driver, flaky.driver]);
    await registry.load({
      g: { driver: "good" },
      f: { driver: "flaky" },
    });

    expect(registry.get("g")).not.toBeNull();
    expect(registry.get("f")).toBeNull();
    const described = await registry.describe();
    const f = described.find((d) => d.instanceId === "f")!;
    expect(f.snapshot).toMatchObject({ state: "unavailable", reason: "boom at create" });
  });

  // G9 (adapted from OpenMausBot efc8b350a): an engine started through WSL chats but cannot reach Murage's tools.
  it("G9: on Windows, says on the engine's row when its own command starts it inside WSL", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await registry.load({
        wsl: { driver: "fake", config: { cli: "wsl.exe -d Ubuntu -- hermes" } },
        native: { driver: "fake", config: { cli: "C:\\Users\\me\\hermes.exe" } },
        plain: { driver: "fake" },
      });
      const described = Object.fromEntries((await registry.describe()).map((d) => [d.instanceId, d]));
      expect(described.wsl.snapshot).toMatchObject({ state: "available", versionNote: WSL_ENGINE_NOTE });
      expect(described.wsl.cli).toBe("wsl.exe -d Ubuntu -- hermes");
      expect(described.native.snapshot).not.toHaveProperty("versionNote");
      expect(described.plain.snapshot).not.toHaveProperty("versionNote");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("describe() reports a snapshot() failure as unavailable rather than throwing", async () => {
    const fake = makeFakeDriver({ failSnapshot: "provider probe exploded" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "provider probe exploded" });
  });

  it("forwards a live instance's declared effort levels in describe()", async () => {
    const fake = makeFakeDriver({ effortLevels: ["low", "high"] });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toEqual(["low", "high"]);
  });

  it("omits effortLevels from describe() when the driver declares none", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toBeUndefined();
  });

  it("reports whether an instance supports isolated approval review", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    expect((await registry.describe())[0].capabilities.approvalReview).toBe(false);
    Object.assign(registry.get("a")!, { reviewPermission: async () => "ok" });
    expect((await registry.describe())[0].capabilities.approvalReview).toBe(true);
  });

  // describe() is the one choke point every catalog crosses on its way to the
  // picker, so the refresh has to happen HERE, per call and per instance --
  // otherwise the picker's new refresh button re-renders the same stale list.
  it("refreshes every live model catalog before returning each description", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    const refreshes = { a: 0, b: 0 };
    for (const instanceId of ["a", "b"] as const) {
      const instance = registry.get(instanceId)!;
      const models: ModelCatalog = { default: "", options: [] };
      Object.assign(instance, {
        models,
        refreshModels: async () => {
          refreshes[instanceId] += 1;
          const id = `${instanceId}-${refreshes[instanceId]}`;
          models.default = id;
          models.options = [{ id, label: `Dynamic ${id}` }];
        },
      });
    }

    const first = Object.fromEntries((await registry.describe()).map((row) => [row.instanceId, row.models]));
    expect(first.a.default).toBe("a-1");
    expect(first.b.default).toBe("b-1");

    const second = Object.fromEntries((await registry.describe()).map((row) => [row.instanceId, row.models]));
    expect(second.a.default).toBe("a-2");
    expect(second.b.default).toBe("b-2");
    expect(refreshes).toEqual({ a: 2, b: 2 });
  });

  it("refreshes due catalogs after six hours and manual describes bypass that age without replacing the instance", async () => {
    const fake = makeFakeDriver(); let now = 1000;
    const registry = new ProviderRegistry([fake.driver], () => now);
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!; let calls = 0;
    Object.assign(instance, { refreshModels: async () => { calls++; } });
    await registry.refreshModelCatalogs(); expect(calls).toBe(0);
    now += 6 * 60 * 60_000 - 1; await registry.refreshModelCatalogs(); expect(calls).toBe(0);
    now++; await registry.refreshModelCatalogs(); expect(calls).toBe(1);
    await registry.describe(); expect(calls).toBe(2);
    expect(registry.get("a")).toBe(instance); expect(fake.disposed).toEqual([]);
    await registry.disposeAll();
  });

  it("an empty catalogue at boot is read again on the next due pass, a few times, then waits the six h age", async () => {
    const fake = makeFakeDriver(); let now = 1000;
    const registry = new ProviderRegistry([fake.driver], () => now);
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!; let calls = 0;
    const models = { default: "", options: [] as Array<{ id: string; label: string }> };
    Object.assign(instance, { models, refreshModels: async () => { calls++; } });
    await registry.refreshModelCatalogs(); expect(calls).toBe(0); // just created: the create read counts
    now += 2000; await registry.refreshModelCatalogs(); expect(calls).toBe(1); // still empty: due again
    for (let i = 0; i < 10; i++) { now += 2000; await registry.refreshModelCatalogs(); }
    expect(calls).toBe(5); // capped
    now += 24 * 60 * 60_000; await registry.refreshModelCatalogs(); expect(calls).toBe(6); // the scheduled age still applies
    await registry.disposeAll();
  });

  it("an empty catalogue that fills stops the short retries", async () => {
    const fake = makeFakeDriver(); let now = 1000;
    const registry = new ProviderRegistry([fake.driver], () => now);
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!; let calls = 0;
    const models = { default: "", options: [] as Array<{ id: string; label: string }> };
    Object.assign(instance, { models, refreshModels: async () => { calls++; models.default = "m"; models.options = [{ id: "m", label: "M" }]; } });
    now += 2000; await registry.refreshModelCatalogs(); expect(calls).toBe(1);
    now += 2000; await registry.refreshModelCatalogs(); expect(calls).toBe(1);
    await registry.disposeAll();
  });

  // The tray re-reads the setup view every minute (SIGNED_OUT_FRESH_MS), and
  // that read describes the fleet. With a forced catalog refresh, every read
  // spawned `fuigo models` and sent Flux a GET /v1/models: the 60 s poll seen
  // at Flux ingress on 2026-10-01. Background readers ask for due-only.
  it("a background describe leaves a fresh catalog alone", async () => {
    const fake = makeFakeDriver(); let now = 1000;
    const registry = new ProviderRegistry([fake.driver], () => now);
    await registry.load({ a: { driver: "fake" } });
    let calls = 0;
    Object.assign(registry.get("a")!, { refreshModels: async () => { calls++; } });
    for (let minute = 0; minute < 30; minute++) { now += 60_000; await registry.describe({ catalogs: "due" }); }
    expect(calls).toBe(0);
    now += 24 * 60 * 60_000; await registry.describe({ catalogs: "due" });
    expect(calls).toBe(1);
    await registry.disposeAll();
  });

  it("joins manual and scheduled catalog work and drains it before disposal", async () => {
    const fake = makeFakeDriver(); const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } }); let finish!: () => void, calls = 0;
    Object.assign(registry.get("a")!, { refreshModels: () => { calls++; return new Promise<void>(resolve => { finish = resolve; }); } });
    const first = registry.refreshModelCatalogs(false), second = registry.describe();
    await Promise.resolve(); expect(calls).toBe(1);
    const stopping = registry.disposeAll(); await Promise.resolve(); expect(fake.disposed).toEqual([]);
    finish(); await Promise.all([first, second, stopping]); expect(fake.disposed).toEqual(["a"]);
  });

  it("disposeAll disposes every live instance and empties the registry", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });

    await registry.disposeAll();
    expect(fake.disposed.sort()).toEqual(["a", "b"]);
    expect(registry.entries()).toHaveLength(0);
    expect(registry.get("a")).toBeNull();
  });
});

// BOOT PAID THE SUM OF EVERY ENGINE'S DISCOVERY, ONE AT A TIME.
//
// `driver.create` can spawn a native CLI and wait for it to list its models.
// Loading was a serial loop, and the HTTP server does not listen until it
// returns, so the owner's window took the total. Measured on his install:
// `fuigo models` alone ran for over nine seconds, `hermes` for five, with
// `opencode models` and a full `zsh -l -i` behind them.
//
// Order is pinned alongside, because that is what made this worth being
// careful about: callers read `entries()` and `instances()` in order, and the
// first entry is load-bearing for engine selection. Concurrency must not
// reshuffle the fleet.
describe("loading the fleet", () => {
  const slowDriver = (kind: string, delayMs: number) => {
    const fake = makeFakeDriver();
    const driver = { ...fake.driver, driverKind: kind } as typeof fake.driver;
    const create = driver.create.bind(driver);
    driver.create = async (options: Parameters<typeof driver.create>[0]) => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return create(options);
    };
    return driver;
  };

  it("discovers every engine at once, and still records them in configuration order", async () => {
    const registry = new ProviderRegistry([slowDriver("slow-a", 120), slowDriver("slow-b", 120), slowDriver("slow-c", 120)]);
    const started = Date.now();
    await registry.load({
      first: { driver: "slow-a" }, second: { driver: "slow-b" }, third: { driver: "slow-c" },
    } as never);
    const elapsed = Date.now() - started;

    // Serially this is 360ms; together it is one 120ms wait. The bound is
    // generous on purpose — it is proving "not the sum", not a stopwatch.
    expect(elapsed, `three 120ms engines took ${elapsed}ms — that is the sum, not the slowest`).toBeLessThan(300);
    expect(registry.entries().map(entry => entry.instanceId)).toEqual(["first", "second", "third"]);
  });
});

describe("1.0.14 FIRST-ENGINE-M3: a scan ticket", () => {
  it("describe startedAfter never joins an older scan", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ fuigo: { driver: "fake" } });
    const releases: Array<() => void> = [];
    let scans = 0;
    (registry as any).scan = () => { scans++; return new Promise(resolve => { releases.push(() => resolve([])); }); };
    const older = registry.describe({ catalogs: "fresh" });
    // a caller with no ticket joins the scan in flight
    void registry.describe({ catalogs: "fresh" });
    expect(scans).toBe(1);
    // a key lands: the ticket taken now names the scan already running, so it is not joined
    const ticket = registry.scanTicket();
    const fresh = registry.describe({ catalogs: "fresh", startedAfter: ticket });
    expect(scans).toBe(2);
    // a caller holding the same ticket joins the newer scan, never the older one
    void registry.describe({ catalogs: "due", startedAfter: ticket });
    expect(scans).toBe(2);
    for (const release of releases) release();
    await Promise.all([older, fresh]);
    expect(registry.scanTicket()).toBe(2);
  });

  it("generation moves when the fleet changes", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    const before = registry.generation;
    await registry.load({ fuigo: { driver: "fake" } });
    expect(registry.generation).toBeGreaterThan(before);
  });
});

describe("G9: which engine commands start an engine inside WSL", () => {
  it("counts wsl.exe and System32's bash.exe on Windows only", () => {
    expect(launchesThroughWsl("wsl -d Ubuntu -- hermes", "win32")).toBe(true);
    expect(launchesThroughWsl('"C:\\Windows\\System32\\wsl.exe" hermes', "win32")).toBe(true);
    expect(launchesThroughWsl("C:\\Windows\\System32\\bash.exe -c hermes", "win32")).toBe(true);
    expect(launchesThroughWsl("C:\\Windows\\Sysnative\\bash -c hermes", "win32")).toBe(true);
    expect(launchesThroughWsl("C:\\Program Files\\Git\\bin\\bash.exe -c hermes", "win32")).toBe(false);
    expect(launchesThroughWsl("C:\\Users\\me\\wslhermes.exe", "win32")).toBe(false);
    expect(launchesThroughWsl("wsl -- hermes", "linux")).toBe(false);
    expect(launchesThroughWsl("wsl -- hermes", "darwin")).toBe(false);
    expect(launchesThroughWsl(undefined, "win32")).toBe(false);
  });
  it("leaves an unavailable engine, and an engine with its own line, as they are", () => {
    expect(withWslNote({ state: "unavailable", reason: "not found" }, "wsl hermes", "win32")).toEqual({ state: "unavailable", reason: "not found" });
    expect(withWslNote({ state: "available", versionNote: "old" }, "wsl hermes", "win32")).toEqual({ state: "available", versionNote: "old" });
    expect(withWslNote({ state: "available" }, "wsl hermes", "win32")).toEqual({ state: "available", versionNote: WSL_ENGINE_NOTE });
  });
});

describe("ENGINE-DEFAULT registry evidence", () => {
  it("S1/S4: only final mapped rows publish and disposal invalidates them", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: true, billing: "subscription" });
    const flight = registry.describeFlight();
    const rows = await flight.run;
    expect(registry.scanReading()).toBeNull();
    registry.publishScan(flight, rows);
    expect(registry.scanReading()?.rows[0]).toMatchObject({ authenticated: true, billing: "subscription" });
    await registry.disposeAll();
    expect(registry.scanReading()).toBeNull();
  });
  it("S2/S3: older and stale mapped completions cannot replace newer evidence", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    const older = registry.describeFlight({ catalogs: "due" });
    const newer = registry.describeFlight({ catalogs: "fresh" });
    const [oldRows, newRows] = await Promise.all([older.run, newer.run]);
    registry.publishScan(newer, newRows);
    registry.publishScan(older, oldRows);
    expect(registry.scanReading()?.seq).toBe(newer.seq);
    const stale = registry.describeFlight();
    const rows = await stale.run;
    await registry.reload(new Set(["a"]), { a: { driver: "fake" } });
    registry.publishScan(stale, rows);
    expect(registry.scanReading()).toBeNull();
  });
  it("RM1/RM6: settlement requires the registry's captured configuration on all four branches", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    const saved = { a: { driver: "fake", config: { value: 1 } }, b: { driver: "fake", enabled: false }, c: { driver: "fake", config: { bad: true } }, u: { driver: "unknown" } };
    await registry.load(saved);
    expect(registry.entries().map(e => e.builtFrom)).toEqual(Object.values(saved));
    saved.a.config.value = 2;
    expect(registry.entries()[0].builtFrom.config).toEqual({ value: 1 });
    for (const id of ["b", "c", "u"]) expect(registry.get(id)).toBeNull();
    registry.retire(["a", "b", "c", "u", "absent", "missing"]);
    registry.settle({ ...saved, missing: { driver: "fake" } });
    expect(registry.retiredIds()).toEqual(["a", "missing"]);
    registry.settle({});
    expect(registry.retiredIds()).toEqual(["a"]);
  });
  it("RM2/RM7: retirement holds through disposal and shutdown survives settlement and late load", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    const saved = { a: { driver: "fake" } };
    await registry.load(saved);
    let release!: () => void;
    registry.get("a")!.dispose = () => new Promise<void>(resolve => { release = resolve; });
    registry.retire(["a"]);
    const reloading = registry.reload(new Set(["a"]), { a: { driver: "fake", enabled: false } });
    await Promise.resolve(); await Promise.resolve();
    expect(registry.get("a")).not.toBeNull();
    expect(registry.isRetired("a")).toBe(true);
    release(); await reloading;
    registry.settle({ a: { driver: "fake", enabled: false } });
    expect(registry.isRetired("a")).toBe(false);
    expect(registry.get("a")).toBeNull();
    registry.retire(["a"]);
    registry.beginShutdown(); registry.beginShutdown();
    await registry.load({ n: { driver: "fake" } });
    registry.settle({ a: { driver: "fake", enabled: false }, n: { driver: "fake" } });
    expect(registry.retiredIds()).toEqual(["a"]);
    expect(registry.isShuttingDown()).toBe(true);
    for (const id of ["a", "n", "unknown"]) expect(registry.isRetired(id)).toBe(true);
    expect(new ProviderRegistry([]).isShuttingDown()).toBe(false);
  });
});

describe("BF-12 mapped flight publication", () => {
  it.each(["fresh", "due"] as const)("S5: %s shares one mapped publication and never publishes raw evidence", async catalogs => {
    const { mappedInstanceScan } = await import("../mapped-instance-scan.ts");
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).toContain('describe: options => describedInstances(options)');
    expect(index).toContain('return pickDefaultEngine(await describedInstances({ catalogs: "due" }))');
    expect(index).toContain('instances: () => describedInstances({ catalogs: "due" })');
    expect(index).toContain('ownerEnvAfterDiscovery(fresh, () => describedInstances(');
    expect(index).toContain('() => describedInstances({ catalogs: "due" })');
    expect(index).not.toMatch(/registry\.(describe|publishScan)\s*\(/);
    const registry = new ProviderRegistry([makeFakeDriver({ kind: "claudeAgent" }).driver]);
    await registry.load({ claude: { driver: "claudeAgent" } });
    registry.get("claude")!.snapshot = async () => ({ state: "available", authenticated: true, billing: "subscription" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let maps = 0;
    const describe = mappedInstanceScan(registry, async rows => {
      maps++; await gate;
      return rows.map(row => ({ ...row, snapshot: { state: "unavailable" as const, reason: "invalid account" } }));
    });
    const first = describe({ catalogs }), second = describe({ catalogs });
    expect(first).toBe(second);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(registry.scanReading()).toBeNull();
    release(); await first;
    expect(maps).toBe(1);
    expect(registry.scanReading()?.rows).toEqual([{ instanceId: "claude", driverKind: "claudeAgent", enabled: true }]);
  });
  it("S6: rejected mapping has no raw publication fallback", async () => {
    const { mappedInstanceScan } = await import("../mapped-instance-scan.ts");
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    const describe = mappedInstanceScan(registry, () => { throw Error("mapping failed"); });
    await expect(describe()).rejects.toThrow("mapping failed");
    expect(registry.scanReading()).toBeNull();
  });
});

it("RM3/RM4/RM5: marks survive caller waits, scans and a stale-map resurrection", async () => {
  const registry = new ProviderRegistry([makeFakeDriver({ kind: "claudeAgent" }).driver]);
  const entry = { driver: "claudeAgent" };
  await registry.load({ x: entry });
  registry.get("x")!.snapshot = async () => ({ state: "available", authenticated: true, billing: "subscription" });
  registry.retire(["x"]);
  const flight = registry.describeFlight(); registry.publishScan(flight, await flight.run);
  expect(registry.scanReading()?.rows[0].authenticated).toBe(true);
  expect(registry.get("x")).not.toBeNull();
  expect(registry.isRetired("x")).toBe(true);
  registry.settle({ x: { ...entry, config: { different: true } } });
  expect(registry.isRetired("x")).toBe(true);
  await registry.load({ x: entry }); registry.settle({});
  expect(registry.isRetired("x")).toBe(true);
  await registry.reload(new Set(["x"]), {}); registry.settle({});
  expect(registry.isRetired("x")).toBe(false);
  expect(registry.get("x")).toBeNull();
  expect(registry.scanReading()).toBeNull();
});
it.each(["due", "fresh"] as const)("BF-12: production account mapper rejects invalid evidence on %s", async catalogs => {
  const { mappedInstanceScan, mapClaudeAccountInstances } = await import("../mapped-instance-scan.ts");
  const { birthCandidate } = await import("../birth-reading.ts");
  const fake = makeFakeDriver({ kind: "claudeAgent" }); Object.assign(fake.driver, { install: {} });
  const registry = new ProviderRegistry([fake.driver]);
  await registry.load({ named: { driver: "claudeAgent" } });
  registry.get("named")!.snapshot = async () => ({ state: "available", authenticated: true, billing: "subscription" });
  const describe = mappedInstanceScan(registry, rows => mapClaudeAccountInstances(rows, { named: { driver: "claudeAgent", config: { configDir: "relative" } } }));
  expect((await describe({ catalogs }))[0].snapshot.state).toBe("unavailable");
  expect(registry.scanReading()?.rows[0]).not.toHaveProperty("authenticated");
  expect(registry.scanReading()?.rows[0]).not.toHaveProperty("billing");
  expect(birthCandidate({ reading: registry.scanReading(), source: null, paidOnly: true, live: id => registry.get(id) })).toBeNull();
});
it("BF-12: a newer mapped fresh flight wins while older mapping and epoch changes are held", async () => {
  const { mappedInstanceScan } = await import("../mapped-instance-scan.ts");
  const registry = new ProviderRegistry([makeFakeDriver().driver]);
  await registry.load({ a: { driver: "fake" } });
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const describe = mappedInstanceScan(registry, async rows => { if (++calls === 1) { entered(); await held; } return rows; });
  const older = describe({ catalogs: "due" }); await waiting;
  await describe({ catalogs: "fresh" });
  const newer = registry.scanReading()!.seq;
  release(); await older;
  expect(registry.scanReading()!.seq).toBe(newer);
  let releaseStale!: () => void;
  const staleDescribe = mappedInstanceScan(registry, async rows => { await new Promise<void>(resolve => { releaseStale = resolve; }); return rows; });
  const stale = staleDescribe();
  while (!releaseStale) await Promise.resolve();
  await registry.reload(new Set(["a"]), { a: { driver: "fake" } });
  releaseStale(); await stale;
  expect(registry.scanReading()).toBeNull();
});

it("S6: a rejected raw flight preserves the previous mapped reading", async () => {
  const registry = new ProviderRegistry([makeFakeDriver().driver]);
  await registry.load({ a: { driver: "fake" } });
  const flight = registry.describeFlight(); registry.publishScan(flight, await flight.run);
  const previous = registry.scanReading();
  vi.spyOn(registry as unknown as { scan: (due: boolean) => Promise<unknown[]> }, "scan").mockRejectedValueOnce(Error("raw failed"));
  await expect(registry.describe()).rejects.toThrow("raw failed");
  expect(registry.scanReading()).toBe(previous);
  vi.restoreAllMocks();
});

it("one six-hour poll refreshes each enabled engine exactly once", async () => {
  vi.useFakeTimers();
  const fake = makeFakeDriver();
  const registry = new ProviderRegistry([fake.driver], () => Date.now());
  const { startModelCatalogRefresh } = await import("../model-catalog-refresh.ts");
  await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
  const calls = registry.instances().map(instance => {
    const refreshModels = vi.fn(async () => {});
    Object.assign(instance, { refreshModels });
    return refreshModels;
  });
  const stop = startModelCatalogRefresh(() => registry.refreshModelCatalogs());
  try {
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - 1);
    expect(calls.map(call => call.mock.calls.length)).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map(call => call.mock.calls.length)).toEqual([1, 1]);
  } finally { await stop(); vi.useRealTimers(); await registry.disposeAll(); }
});
