import { chmodSync, copyFileSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import * as envPath from "../env-path.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as procs from "../procs.ts";
import { hostPowerDeps, hostPowerProbeDeps, HOST_POWER_TEST_UNWRAPPED, resetSeatbeltSelectionsForTests } from "../host-power.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { MuseCodeDriver, MUSE_NOT_INSTALLED_NOTE } from "./muse-code.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";


const dirs: string[] = [];
const instances: ProviderInstance[] = [];
const deps = { ...hostPowerDeps };
const probes = { ...hostPowerProbeDeps };
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "muse-missing-")); dirs.push(dir); return dir; };
const fake = fileURLToPath(new URL("../testing/fake-muse-cli.ts", import.meta.url));
const make = async (cli: string) => {
  const instance = await MuseCodeDriver.create({ instanceId: cli, displayName: "Muse", enabled: true,
    config: MuseCodeDriver.decodeConfig({ cli }), environment: { META_API_KEY: "fake-fixture-key" } });
  instances.push(instance); return instance;
};
// procs also uses process.platform to select the job and wrapper. Keep native process ownership after planning.
function seatbeltFixture(wrapper: string, cli: string) {
  Object.assign(hostPowerDeps, { platform: () => "darwin", sandboxExec: wrapper });
  if (process.platform !== "win32") return;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const restore = () => Object.defineProperty(process, "platform", platform);
  const mac = <T>(run: () => T) => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try { return run(); } finally { restore(); }
  };
  const { engineJob, spawnCli } = procs;
  vi.spyOn(procs, "engineJob").mockImplementation(options => mac(() => engineJob(options)));
  vi.spyOn(procs, "spawnCli").mockImplementation((...args) => mac(() => spawnCli(...args)));
  const spawn = childProcess.spawn;
  vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, args: string[], options: childProcess.SpawnOptions) => {
    restore();
    if (file === wrapper) {
      // The Windows resolver may already have expanded the Node shebang.
      const script = args[2] === cli ? 2 : 3;
      if (script === 3) expect(args[2]).toBe(envPath.resolveCliSpawn(cli, []).command);
      expect(args[script]).toBe(cli);
      return spawn("bash", [wrapper, args[0], args[1], ...args.slice(script)], { ...options, detached: false, windowsHide: true });
    }
    if (file === cli) return spawn(process.execPath, [cli, ...args], { ...options, detached: false, windowsHide: true });
    return spawn(file, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  hostPowerProbeDeps.runSync = (command, args) => {
    const probe = childProcess.spawnSync("bash", [command, ...args], { encoding: "utf8", windowsHide: true });
    if (probe.error) throw probe.error;
    return { code: probe.status, stderr: probe.stderr };
  };
}

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  Object.assign(hostPowerDeps, deps);
  Object.assign(hostPowerProbeDeps, probes); resetSeatbeltSelectionsForTests();
  (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = true;
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  envPath.restrictInstallScanDirsForTests(null);
  envPath.resetPathCacheForTests();
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

describe("missing Muse admission (isolated, no inference)", () => {
  it("Muse present but unable to start offers repair", async () => {
    const cli = join(scratch(), "broken");
    writeFileSync(cli, "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o755 });
    const instance = await make(cli);
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", setupAction: "repair" });
  });

  it("one hour: concurrent status, catalog and session requests never spawn or warn while not installed", async () => {
    let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
    const spawn = vi.spyOn(procs, "spawnCli");
    const checks = vi.spyOn(procs.engineExecutableDeps, "executable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const instance = await make(join(scratch(), "absent-muse"));
    const events: RuntimeEvent[] = []; instance.adapter.onEvent(event => events.push(event));
    for (let tick = 0; tick <= 120; tick++) {
      const [snapshot] = await Promise.all([
        instance.snapshot(), instance.refreshModels!({ manual: false }),
        expect(instance.adapter.sendTurn({ threadId: `missing-${tick}`, text: "FAKE-ONLY", stopLine: true, cwd: fixtureBotFolder() })).rejects.toThrow(MUSE_NOT_INSTALLED_NOTE),
      ]);
      expect(snapshot).toMatchObject({ state: "unavailable", reason: MUSE_NOT_INSTALLED_NOTE });
      await new Promise<void>(done => setImmediate(done));
      expect(spawn).toHaveBeenCalledTimes(0);
      now += 30_000;
    }
    expect(checks).toHaveBeenCalledTimes(7); // at boot and once per ten minutes, through one hour
    expect(warn).not.toHaveBeenCalled();
    expect(events.some(event => event.type === "item.completed" || event.type === "runtime.error")).toBe(false);
  });

  it("BLOCK 2: background registry routes share missing presence for one hour, then discover installation", async () => {
    let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
    const root = scratch(), cli = `fixture-muse-${basename(root)}.ts`;
    vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
    envPath.restrictInstallScanDirsForTests([]);
    const driver = { ...MuseCodeDriver, defaultConfig: () => MuseCodeDriver.decodeConfig({ cli }) };
    const registry = new ProviderRegistry([driver], () => now);
    const spawn = vi.spyOn(procs, "spawnCli");
    const checks = vi.spyOn(procs.engineExecutableDeps, "executable");
    const discovery = vi.spyOn(envPath, "findCliCandidates");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await registry.load({ muse: { driver: "museCode", environment: { META_API_KEY: "fake-fixture-key" } } });
      const checksPerScan = checks.mock.calls.length;
      expect(checksPerScan).toBeGreaterThan(0);
      for (let tick = 0; tick <= 120; tick++) {
        const [rows] = await Promise.all([
          registry.describe({ catalogs: "due" }), registry.describe({ catalogs: "due" }),
          registry.refreshModelCatalogs(), registry.describeOne("muse"),
        ]);
        expect(rows[0]).toMatchObject({ snapshot: { state: "unavailable", reason: MUSE_NOT_INSTALLED_NOTE }, cliCandidates: [] });
        now += 30_000;
      }
      // Missing discovery must use the driver's shared negative result, never scan PATH again.
      expect(discovery).not.toHaveBeenCalled();
      expect(checks).toHaveBeenCalledTimes(7 * checksPerScan);
      expect(spawn).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      symlinkSync(fake, join(root, cli)); chmodSync(fake, 0o755);
      now += 600_000;
      const [installed] = await registry.describe({ catalogs: "due" });
      expect(installed.snapshot.state).toBe("available");
      expect(installed.cliCandidates).toContain(join(root, cli));
      expect(registry.get("muse")!.models.source).toBe("live");
    } finally { await registry.disposeAll(); }
  });

  it.each([false, true, null])("discovers installation in one re-check (explicit=%s), with no restart", async manual => {
    let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
    const cli = join(scratch(), "muse.ts");
    const spawn = vi.spyOn(procs, "spawnCli");
    const instance = await make(cli);
    expect(await instance.snapshot()).toMatchObject({ reason: MUSE_NOT_INSTALLED_NOTE });
    expect(spawn).not.toHaveBeenCalled();
    copyFileSync(fake, cli); chmodSync(cli, 0o755);
    await instance.refreshModels!({ manual: false });
    expect(spawn).not.toHaveBeenCalled();
    if (!manual) now += 600_000;
    if (manual === null) await instance.snapshot();
    else await instance.refreshModels!({ manual });
    expect(instance.models.source).toBe("live");
    expect(await instance.snapshot()).toMatchObject({ state: "available" });
    expect(spawn).toHaveBeenCalled();
  });

  it("E2 No limits recovers a Muse turn after the background power block failed", async () => {
    const root = scratch(), wrapper = join(root, "sandbox"), cli = join(root, "muse");
    symlinkSync(fake, cli); chmodSync(fake, 0o755);
    writeFileSync(wrapper, '#!/bin/sh\necho "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit 71\n');
    chmodSync(wrapper, 0o755);
    seatbeltFixture(wrapper, cli);
    (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const instance = await make(cli);
    await instance.refreshModels!();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent(event => events.push(event));
    const sent = await instance.adapter.sendTurn({ threadId: "recovered", text: "FAKE-ONLY", cwd: fixtureBotFolder(), stopLine: true, noLimits: true });
    await vi.waitFor(() => expect(events.find(event => event.type === "turn.completed" && event.turnId === sent.turnId)).toMatchObject({ ok: true }), { timeout: 15000 });
    expect(events.some(event => event.type === "item.completed")).toBe(true);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("No limits session"))).toHaveLength(1);
  }, 30000);

  it.each(["catalog", "session"])("N6 No limits retries Muse %s unwrapped when the real wrapper refuses after a passing probe", async stage => {
    const root = scratch(), wrapper = join(root, "sandbox"), cli = join(root, "muse");
    symlinkSync(fake, cli); chmodSync(fake, 0o755);
    const acceptCatalog = stage === "session" ? 'if [ "$4" = serve ] && [ "$5" = --disable-shell ]; then shift 2; exec "$@"; fi\n' : "";
    writeFileSync(wrapper, `#!/bin/sh\n${acceptCatalog}echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit 71\n`); chmodSync(wrapper, 0o755);
    seatbeltFixture(wrapper, cli);
    hostPowerProbeDeps.runSync = () => ({ code: 0, stderr: "" });
    (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const instance = await make(cli);
    const events: RuntimeEvent[] = []; instance.adapter.onEvent(event => events.push(event));
    for (const threadId of ["actual-wrapper-first", "actual-wrapper-next"]) {
      const sent = await instance.adapter.sendTurn({ threadId, text: "FAKE-ONLY", cwd: fixtureBotFolder(), stopLine: true, noLimits: true });
      await vi.waitFor(() => expect(events.some(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toBe(true), { timeout: 15000 });
      expect(events.find(e => e.type === "turn.completed" && e.turnId === sent.turnId), JSON.stringify(events.filter(e => e.type === "runtime.error" || e.type === "turn.completed"))).toMatchObject({ ok: true });
    }
    expect(warn.mock.calls.filter(([line]) => String(line).includes("No limits session"))).toHaveLength(1);
  }, 40000);

  it.each(["execvp", "profile"])("fake sandbox %s failure is classified by stage and never delivers a turn or falls back", async stage => {
    const root = scratch(); const wrapper = join(root, "sandbox");
    const cli = join(root, "muse"); symlinkSync(fake, cli);
    chmodSync(fake, 0o755);
    const detail = stage === "execvp" ? "execvp() of 'muse' failed: No such file or directory" : "sandbox_apply: Operation not permitted";
    writeFileSync(wrapper, `#!/bin/sh\necho "sandbox-exec: ${detail}" >&2\nexit 71\n`); chmodSync(wrapper, 0o755);
    seatbeltFixture(wrapper, cli);
    // The probe passes and the real launch is refused every time: Muse walks down every power block rule set (7), and only
    // then, below No limits, is the turn refused. A profile that fails every probe is a different case (launches unwrapped).
    hostPowerProbeDeps.runSync = () => ({ code: 0, stderr: "" });
    (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nativeSpawn = vi.spyOn(childProcess, "spawn").mockClear();
    syncBuiltinESMExports();
    const instance = await make(cli);
    await instance.refreshModels!();
    const events: RuntimeEvent[] = []; instance.adapter.onEvent(event => events.push(event));
    const spawn = vi.spyOn(procs, "spawnCli").mockClear();
    const snapshot = await instance.snapshot();
    expect(snapshot.reason).toEqual(stage === "execvp" ? MUSE_NOT_INSTALLED_NOTE : expect.stringContaining("power protection"));
    const send = instance.adapter.sendTurn({ threadId: "failure", text: "FAKE-ONLY", stopLine: true, cwd: fixtureBotFolder() });
    if (stage === "execvp") {
      await expect(send).rejects.toThrow(MUSE_NOT_INSTALLED_NOTE);
      expect(events.some(event => event.type === "runtime.error")).toBe(false);
    } else {
      await send;
      await vi.waitFor(() => expect(events.some(event => event.type === "turn.completed")).toBe(true));
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(nativeSpawn).toHaveBeenCalledTimes(stage === "execvp" ? 1 : 7);
    expect(vi.mocked(nativeSpawn).mock.calls[0]?.[0]).toBe(wrapper);
    expect(events.some(event => event.type === "item.completed")).toBe(false);
    if (stage === "execvp") expect(warn).not.toHaveBeenCalled();
    else expect(warn.mock.calls.filter(([line]) => String(line).includes("sandbox-exec could not apply the power block"))).toHaveLength(1);
  });

  it.each(["catalog", "session"])("H2 W7 Muse below No limits is not refused when only a rule set is refused at launch after a passing probe (%s)", async stage => {
    const root = scratch(), wrapper = join(root, "sandbox"), cli = join(root, "muse"), launches = join(root, "launches");
    symlinkSync(fake, cli); chmodSync(fake, 0o755);
    // A real wrapper stand-in: the probe passes, a launch whose profile holds the appleevent rule is refused, any other is exec'd.
    const refuseCatalog = stage === "session" ? 'if [ "$4" = serve ] && [ "$5" = --disable-shell ]; then shift 2; exec "$@"; fi\n' : "";
    writeFileSync(wrapper, `#!/bin/sh\n[ "$3" = /usr/bin/true ] && exit 0\n${refuseCatalog}printf '%s\\n--END--\\n' "$2" >> '${launches.replaceAll("\\", "/")}'\ncase "$2" in *'(deny appleevent-send'*) echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2; exit 71;; esac\nshift 2\nexec "$@"\n`);
    chmodSync(wrapper, 0o755);
    seatbeltFixture(wrapper, cli);
    hostPowerProbeDeps.runSync = () => ({ code: 0, stderr: "" });
    (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = false;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const instance = await make(cli);
    const events: RuntimeEvent[] = []; instance.adapter.onEvent(event => events.push(event));
    const sent = await instance.adapter.sendTurn({ threadId: "narrower", text: "FAKE-ONLY", cwd: fixtureBotFolder(), stopLine: true });
    await vi.waitFor(() => expect(events.some(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toBe(true), { timeout: 20000 });
    expect(events.find(e => e.type === "turn.completed" && e.turnId === sent.turnId), JSON.stringify(events.filter(e => e.type === "runtime.error" || e.type === "turn.completed"))).toMatchObject({ ok: true });
    expect(events.some(e => e.type === "runtime.error")).toBe(false);
    const profiles = readFileSync(launches, "utf8").split("--END--\n").filter(Boolean);
    const last = profiles[profiles.length - 1] ?? "";
    expect(last).toContain("(deny mach-lookup"); expect(last).toContain("(deny iokit-open"); expect(last).not.toContain("appleevent-send");
    expect(profiles.length).toBeGreaterThan(1);
  }, 40000);
});

it.each(["setInterval(() => {}, 1000)", "process.exit(0)"])("an unanswered Muse version probe retries without Repair (%s)", async script => {
  const cli = join(scratch(), "muse");
  writeFileSync(cli, `#!/usr/bin/env node\nif (process.argv.includes("--version")) ${script};\n`, { mode: 0o755 });
  const instance = await make(cli);
  const reading = await instance.snapshot();
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("1.2.3");\n');
  expect(await instance.snapshot()).toMatchObject({ state: "available", version: "1.2.3" });
  expect(reading).toMatchObject({ state: "unavailable", authUnverified: true });
  expect(reading.setupAction).toBeUndefined();
  expect(reading.authenticated).toBeUndefined();
});
