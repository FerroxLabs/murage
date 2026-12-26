import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// S4 power, docs/designs/S4-POWER-STRUCTURAL-108.md revision 4.1, section 10. No test powers a machine: nothing here calls
// reboot, shutdown, pmset, ExitWindowsEx, SetSuspendState or a power Apple event, and the bus checks connect only to the stub.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The shared setup can load procs before these dependency mocks are installed.
vi.hoisted(() => vi.resetModules());
const cloud = vi.hoisted(() => ({ marker: "murage-cloud-marker" }));
// The addon procs.ts asks for the Windows privilege removal: the real lookup unless a test puts a stand-in here.
const addonState = vi.hoisted(() => ({ addon: undefined as unknown, blocked: false }));
vi.mock("./engine-exclusion.ts", async (original) => {
  const actual = await original<typeof import("./engine-exclusion.ts")>();
  return { ...actual, exclusionAddonBlockedByWindows: () => addonState.blocked, loadExclusionAddon: () => (addonState.addon === undefined ? actual.loadExclusionAddon() : addonState.addon) };
});
vi.mock("./cloud-home/turn-process.ts", async (original) => {
  const actual = await original<typeof import("./cloud-home/turn-process.ts")>();
  // A cloud launch for one marker command: the launcher stands in for the engine (procs.ts spawnCli), and it is not wrapped.
  return { ...actual, cloudTurnLaunch: (command: string, ...rest: unknown[]) => (command.endsWith(cloud.marker)
    ? { command: "/bin/sh", args: ["-c", "cat >/dev/null; exit 0"], unit: "murage-test", request: "{}" }
    : (actual.cloudTurnLaunch as (...a: unknown[]) => unknown)(command, ...rest)) };
});

import {
  BWRAP_ARGS_FD, BWRAP_ENVIRONMENT, BWRAP_STATUS_FD, bwrapEngineStarted, HOST_POWER_CODE, HOST_POWER_MESSAGE, HOST_POWER_MESSAGE_LINUX_MAC, HOST_POWER_MESSAGE_WINDOWS, HOST_POWER_TEST_UNWRAPPED, POWER_FILTER_SHA256, SEATBELT_POWER_PROFILE, NO_LIMITS_SEATBELT_POWER_PROFILE, resetSeatbeltSelectionsForTests, recordSeatbeltLaunchRefusal,
  bwrapOptions, bwrapEarlyExitMessage, closePowerFilter, HOST_POWER_MESSAGE_LONG_TMPDIR, hostPowerDeps, hostPowerStubBase, openPowerFilter, planHostPower, sessionBusPaths, startHostPowerStub, stopHostPowerStubForTests,
  HOST_POWER_GAP_NOTICE, HOST_POWER_UNWRAPPED_DRIVERS, hostPowerGap, hostPowerGapNoticeDue, hostPowerProbeDeps, markHostPowerGapNoticeShown, noteHostPowerGap, probeHostPowerEnvironment, probeOptions, reprobeHostPowerEnvironment, resetHostPowerGapForTests, usernsDenied, usernsGapCause,
} from "./host-power.ts";
import { DRAFT_ONLY_ENGINE_LINE, draftOnlyQualifies } from "./draft-only.ts";
import { awaitCliTreeStopped, cliTreeConfirmedStopped, cliTreeStoppedSignal, dropServerShutdownPrivileges, engineExecutableMissing, engineJob, engineProcessPid, engineWrapsHostPower, forceCliTreeStopped, hostPowerKeyField, hostPowerMessage, hostPowerRefused, killCliTree, resetShutdownDropForTests, spawnCli } from "./procs.ts";
import { diffWarmKey, warmKey } from "./drivers/warm-key.ts";
import { codexTurnPolicy } from "./drivers/codex-isolation.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const asPlatform = <T>(platform: NodeJS.Platform, run: () => T): T => {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
  try { return run(); } finally { Object.defineProperty(process, "platform", platformDescriptor); }
};
const realDeps = { ...hostPowerDeps };
const dirs: string[] = [];
const scratch = (prefix = "murage-power-test-") => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(dir); return dir; };
const source = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/** The stand-in filter's bytes and the pin the fake cages are checked against (hostPowerDeps.powerFilterSha256). */
const FAKE_BPF = Buffer.alloc(8);
const FAKE_PIN = sha256(FAKE_BPF);

/** A helper folder with a bwrap stand-in (a shell script, or a full file when `whole`), a filter file and the cage manifest naming
 *  both, all not writable per the writable seam. The power filter pin is the stand-in's for the rest of the test. */
function fakeCage(script: string, options: { whole?: boolean; bpf?: Buffer; source?: boolean; arch?: string; pin?: string } = {}): string {
  const arch = options.arch ?? process.arch, pin = options.pin ?? FAKE_PIN;
  const root = scratch("murage-cage-");
  const dir = options.source ? join(root, "dist-native", "cage", `linux-${arch}`) : root;
  if (options.source) mkdirSync(dir, { recursive: true });
  const bwrap = options.whole ? script : `#!/bin/sh\n${script}\n`;
  writeFileSync(join(dir, "bwrap"), bwrap);
  chmodSync(join(dir, "bwrap"), 0o755);
  writeFileSync(join(dir, "murage-power.bpf"), options.bpf ?? FAKE_BPF);
  chmodSync(join(dir, "murage-power.bpf"), 0o644);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema: 1, target: `linux-${arch}`, executable: "bwrap", binarySha256: sha256(bwrap), filters: { "murage-power.bpf": { sha256: pin } } }));
  hostPowerDeps.powerFilterSha256 = (target) => (target === arch ? pin : null);
  return dir;
}
/** What a bwrap stand-in writes to its status fd as the real one does: the child-pid record once the sandbox exists, and the
 *  exit-code record (only after the engine was exec'd) as it ends with the engine's code. */
const STARTED = (code = 0) => `printf '{ "child-pid": 2 }\\n{ "exit-code": ${code} }\\n' >&${BWRAP_STATUS_FD}`;
/** The options bwrap reads from its --args pipe. */
const optionsOf = (data: Buffer): string[] => { const text = data.toString("utf8"); expect(text.endsWith("\0")).toBe(true); return text.slice(0, -1).split("\0"); };

beforeEach(() => {
  (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = false;
  // A wrapped launch before any probe answered runs a bounded probe of the helper first (planHostPower). The stand-in helpers in
  // this file are scripts for the launch, not the probe: they answer "the block starts here" unless a test runs the real probe.
  hostPowerProbeDeps.runSync = () => ({ code: 0, stderr: "" });
});
const realProbeDeps = { ...hostPowerProbeDeps };
afterEach(() => {
  Object.assign(hostPowerDeps, realDeps);
  Object.assign(hostPowerProbeDeps, realProbeDeps);
  resetHostPowerGapForTests();
  resetSeatbeltSelectionsForTests();
  (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] = true;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await stopHostPowerStubForTests();
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

describe("where the block is applied (section 2)", () => {
  it("Mac and Linux: a wrapped spawn carries hostPower and no job; Claude, Codex and Fuigo pass posixHostPower false and carry nothing", () => {
    for (const platform of ["linux", "darwin"] as const) asPlatform(platform, () => {
      expect(engineJob()).toEqual({ hostPower: true });
      expect(engineJob({ posixHostPower: false })).toBeUndefined();
      expect(engineWrapsHostPower()).toBe(true);
      expect(engineWrapsHostPower({ posixHostPower: false })).toBe(false);
    });
  });

  it("Windows: every engine spawn is a named job that also sets hostPower; Claude, Codex and Fuigo are not exempt", () => {
    asPlatform("win32", () => {
      for (const job of [engineJob(), engineJob({ posixHostPower: false })]) expect(job).toEqual({ name: expect.stringMatching(/^Local\\murage-pip-eng-/), hostPower: true });
      expect(engineWrapsHostPower({ posixHostPower: false })).toBe(true);
    });
  });

  it("OVERREACH #5: the owner's own turn is not wrapped on any system, a guest or unattended turn still is", () => {
    for (const platform of ["linux", "darwin"] as const) asPlatform(platform, () => {
      expect(engineJob({ ownerTurn: true })).toBeUndefined();
      expect(engineWrapsHostPower({ ownerTurn: true })).toBe(false);
      expect(hostPowerKeyField({ ownerTurn: true })).toEqual({});
      expect(engineJob({ ownerTurn: false })).toEqual({ hostPower: true });
      expect(hostPowerKeyField({ ownerTurn: false })).toEqual({ hostPower: 1 });
    });
    asPlatform("win32", () => {
      // the containment job stays (U24 R3); only the privilege removal, and with it the EPOWER refusal, is left off the owner's turn
      expect(engineJob({ ownerTurn: true })).toEqual({ name: expect.stringMatching(/^Local\\murage-pip-eng-/) });
      expect(engineWrapsHostPower({ ownerTurn: true })).toBe(false);
      expect(engineJob({ ownerTurn: false })).toMatchObject({ hostPower: true });
    });
  });

  it("the drivers mark their spawns as the design says", () => {
    const claude = source("drivers/claude.ts"), codex = source("drivers/codex.ts"), acp = source("drivers/acp/core.ts"), antigravity = source("drivers/antigravity.ts"), pi = source("drivers/pi.ts");
    // Claude turn and review spawns: the Windows job, no hostPower on Mac or Linux.
    // OVERREACH #5: the turn spawn passes the owner-turn mark (the owner's own turn is not wrapped); the helper spawn has no turn.
    expect(claude.match(/engineJob\(\{ posixHostPower: false \}\)/g)).toHaveLength(1);
    expect(claude).toContain("engineJob({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true })");
    expect(claude).not.toMatch(/engineJob\(\)\)/);
    // Codex: Windows only (revision 4.1).
    // NOLIMITS 1.0.18 envfix c0f4afed4: spawnCli also takes the thread whose PATH it notes; the job is unchanged
    // STOP-NONACP 628bc2fab: the spawn now sits inside gate.launch(entry, () => spawnCli(...)); the job and thread arguments are unchanged
    expect(codex).toContain("}, engineJob({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }), undefined, { threadId, processStarting: turn.processStarting }));");
    // ACP: Fuigo is not wrapped on Mac or Linux, every other ACP engine is.
    expect(acp).toMatch(/const hostPowerOptions = \{ posixHostPower: support\.driverKind !== "fuigoAgent",\s+noLimits: .*powerSession, ownerTurn: turn\.hostPowerOwnerTurn === true \};/);
    expect(acp).toContain("}, engineJob(hostPowerOptions), undefined, { threadId, processStarting: turn.processStarting });"); // envfix c0f4afed4
    // Antigravity: the turn and the helper prompt pass engineJob() on every OS; Pi's turn too.
    expect(antigravity).toContain("engineJob({ noLimits: noLimits(), powerSession, ownerTurn: turn.hostPowerOwnerTurn === true })");
    expect(antigravity.match(/engineJob\(/g)!.length).toBeGreaterThanOrEqual(2);
    expect(pi).toContain("}, engineJob({ noLimits: (turn.permissionNow?.() ?? turn).noLimits === true, powerSession, ownerTurn: turn.hostPowerOwnerTurn === true }), undefined, { threadId, processStarting: turn.processStarting });"); // envfix c0f4afed4
    // The block does not read the channel flag, and this phase does not edit auto-approve.ts.
    expect(source("host-power.ts")).not.toContain("fullAccessChannelMessages");
  });

  it("the version probes and catalog spawns named in section 2 pass no engine job", () => {
    for (const [file, line] of [["drivers/pi.ts", "spawnCli(cli, PI_ARGS, { stdio"], ["drivers/codex-catalog.ts", 'spawnCli(cli, ["app-server"]'], ["mcp-probe.ts", "spawnCli(server.command, server.args"], ["fuigo-native-update.ts", "spawnCli(command, [...prefix"]] as const) {
      const text = source(file);
      const at = text.indexOf(line);
      expect(at).toBeGreaterThan(-1);
      expect(text.slice(at, text.indexOf(");", at))).not.toContain("engineJob");
    }
  });
});

describe("Codex keeps its own sandbox on Linux and macOS (revision 4.1)", () => {
  it("sends the unchanged codexTurnPolicy strings on every OS", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) asPlatform(platform, () => {
      expect(codexTurnPolicy("9.0.0", { proposalOnly: false, fullAuto: false }).sandbox).toBe("workspace-write");
      expect(codexTurnPolicy("9.0.0", { proposalOnly: true, fullAuto: false }).sandbox).toBe("read-only");
      expect(codexTurnPolicy("9.0.0", { proposalOnly: true, fullAuto: true }).sandbox).toBe("read-only");
      expect(codexTurnPolicy("9.0.0", { proposalOnly: false, fullAuto: true }).sandbox).toBe("danger-full-access");
      expect(codexTurnPolicy("0.1.0", { proposalOnly: false, fullAuto: false }).sandbox).toBe("workspaceWrite");
      expect(codexTurnPolicy("0.1.0", { proposalOnly: true, fullAuto: false }).sandbox).toBe("readOnly");
      expect(codexTurnPolicy("0.1.0", { proposalOnly: false, fullAuto: true }).sandbox).toBe("dangerFullAccess");
    });
  });
});

describe("reuse (section 7)", () => {
  const parts = { bot: "b", thread: "t", args: ["--x"] };
  it("a key under the block differs from the same key without it in exactly the hostPower field", () => {
    asPlatform("win32", () => {
      const wrapped = warmKey({ ...parts, ...hostPowerKeyField({ posixHostPower: false }) });
      expect(diffWarmKey(wrapped, warmKey(parts))).toBe("hostPower");
    });
  });
  it("Claude, Codex and Fuigo keys on Linux and macOS carry no hostPower field; a wrapped engine's key carries the constant", () => {
    for (const platform of ["linux", "darwin"] as const) asPlatform(platform, () => {
      expect(hostPowerKeyField({ posixHostPower: false })).toEqual({});
      expect(hostPowerKeyField()).toEqual({ hostPower: 1 });
    });
    expect(source("drivers/claude.ts")).toContain("...hostPowerKeyField({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }),");
    expect(source("drivers/codex.ts")).toContain("...hostPowerKeyField({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }),");
    expect(source("drivers/acp/core.ts")).toContain("...(engineWrapsHostPower(hostPowerOptions) ? [{ hostPower: 1 }] : []),");
  });
});

describe("Linux plan (section 4)", () => {
  let stub: string;
  beforeAll(async () => { if (process.platform !== "win32") stub = (await startHostPowerStub())!; });
  const linux = (dir: string | null, arch: string = process.arch) => Object.assign(hostPowerDeps, {
    platform: () => "linux" as const, arch: () => arch, geteuid: () => 1000, getegid: () => 1000, helperDir: () => dir, writable: () => false,
  });

  it("names the cage build command and Docker when bwrap is missing", () => {
    linux(null);
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({
      kind: "refuse",
      reason: "the shipped bwrap is missing: run `pnpm build:murage-cage` (needs Docker and the Linux build tools)",
    });
  });

  it.skipIf(process.platform === "win32")("builds the bwrap argv in the design's order, PATH-only bwrap environment, the turn env inside", () => {
    const dir = fakeCage("exit 0");
    linux(dir);
    const plan = planHostPower("/usr/bin/engine", ["--flag", "echo reboot"], { HOME: "/home/u", PATH: "/usr/bin", DBUS_SESSION_BUS_ADDRESS: `unix:path=${stub}` }, fixtureBotFolder());
    expect(plan.kind).toBe("bwrap");
    if (plan.kind !== "bwrap") return;
    expect(plan.command).toBe(join(dir, "bwrap"));
    expect(plan.env).toEqual(BWRAP_ENVIRONMENT);
    expect(plan.env).toEqual({ PATH: "/usr/bin:/bin" });
    expect(plan.bpfSha256).toBe(FAKE_PIN);
    // bwrap's visible argv is only the --args fd and the engine argv; every option rides the pipe.
    expect(plan.args).toEqual(["--args", String(BWRAP_ARGS_FD), "--", "/usr/bin/engine", "--flag", "echo reboot"]);
    const a = [...optionsOf(plan.argsData), "--", "/usr/bin/engine", "--flag", "echo reboot"];
    expect(a.slice(0, 11)).toEqual(["--unshare-user", "--uid", "1000", "--gid", "1000", "--unshare-pid", "--cap-drop", "ALL", "--die-with-parent", "--new-session", "--bind"]);
    const order = ["--bind", "--dev", "--proc", "--ro-bind", "--seccomp", "--chdir", "--clearenv", "--"].map((flag) => a.indexOf(flag));
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(a.slice(a.indexOf("--bind"), a.indexOf("--bind") + 3)).toEqual(["--bind", "/", "/"]);
    expect(a.slice(a.indexOf("--dev"), a.indexOf("--dev") + 2)).toEqual(["--dev", "/dev"]);
    expect(a.slice(a.indexOf("--proc"), a.indexOf("--proc") + 2)).toEqual(["--proc", "/proc"]);
    expect(a.slice(a.indexOf("--ro-bind"), a.indexOf("--ro-bind") + 3)).toEqual(["--ro-bind", dir, dir]);
    expect(a.slice(a.indexOf("--seccomp"), a.indexOf("--seccomp") + 2)).toEqual(["--seccomp", "3"]);
    expect(a.slice(a.indexOf("--chdir"), a.indexOf("--chdir") + 2)).toEqual(["--chdir", fixtureBotFolder()]);
    // The session bus path (here the stub itself, which exists) is covered by the stub inode.
    expect(a).toEqual(expect.arrayContaining(["--bind", stub, stub]));
    for (const absent of ["--unshare-net", "--dev-bind", "--tmpfs"]) expect(a).not.toContain(absent);
    // The engine argv is unchanged after "--"; a word in it is not rewritten.
    expect(a.slice(a.indexOf("--") + 1)).toEqual(["/usr/bin/engine", "--flag", "echo reboot"]);
    const setenv = a.slice(a.indexOf("--clearenv") + 1, a.indexOf("--"));
    expect(setenv).toEqual(expect.arrayContaining(["--setenv", "HOME", "/home/u"]));
  });

  it.skipIf(process.platform === "win32").each(["x64", "arm64"])("plans %s with its production pin and rejects a missing pin or the other target", (arch) => {
    const dir = fakeCage("exit 0", { arch, pin: POWER_FILTER_SHA256[arch] });
    linux(dir, arch);
    hostPowerDeps.powerFilterSha256 = realDeps.powerFilterSha256;
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toMatchObject({ kind: "bwrap", bpfSha256: POWER_FILTER_SHA256[arch] });
    hostPowerDeps.powerFilterSha256 = () => null;
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `architecture ${arch} has no power filter` });
    hostPowerDeps.powerFilterSha256 = realDeps.powerFilterSha256;
    hostPowerDeps.arch = () => arch === "x64" ? "arm64" : "x64";
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("refuse");
  });

  it("covers the system and user bus paths that exist, and no others", () => {
    const runtime = scratch();
    writeFileSync(join(runtime, "bus"), "");
    const args = bwrapOptions({ euid: 1, egid: 1, helperDir: "/h", stub: "/s", busPaths: [join(runtime, "bus")], bpfFd: 3, cwd: "/", env: {} });
    expect(args).toEqual(expect.arrayContaining(["--bind", "/s", join(runtime, "bus")]));
    expect(sessionBusPaths("unix:path=/run/user/1/bus;unix:abstract=/tmp/x")).toEqual({ paths: ["/run/user/1/bus"], abstract: true });
    expect(sessionBusPaths("unix:path=/run/user/1/bus")).toEqual({ paths: ["/run/user/1/bus"], abstract: false });
  });

  it.skipIf(process.platform === "win32")("no turn environment value is on bwrap's argv; every one reaches the --args payload as --clearenv then --setenv", () => {
    const dir = fakeCage("exit 0");
    linux(dir);
    const env = { CLINE_API_KEY: "sk-cline-secret-1", MURAGE_PI_GATE: "gate-secret-2", EMPTY: "", SPACED: "a b=c", PATH: "/opt/turn-path/bin" };
    const plan = planHostPower("/usr/bin/engine", ["--flag"], env, fixtureBotFolder());
    expect(plan.kind).toBe("bwrap");
    if (plan.kind !== "bwrap") return;
    const visible = [plan.command, ...plan.args].join("\0");
    for (const [name, value] of Object.entries(env)) {
      if (value) expect(visible).not.toContain(value);
      expect(plan.args).not.toContain(name);
    }
    expect(plan.args).not.toContain("--setenv");
    expect(plan.args).not.toContain("--clearenv");
    const options = optionsOf(plan.argsData);
    const clear = options.indexOf("--clearenv");
    expect(clear).toBeGreaterThan(-1);
    const pairs: Record<string, string> = {};
    for (let i = clear + 1; i < options.length; i += 3) { expect(options[i]).toBe("--setenv"); pairs[options[i + 1]] = options[i + 2]; }
    expect(pairs).toEqual(env);
  });

  it.skipIf(process.platform === "win32")("checks the bytes: the bpf pin matches POWER-BPF-HASHES.txt, a cage manifest that names other bytes or another filter is refused", () => {
    const pins = readFileSync(new URL("../native/power-seccomp/POWER-BPF-HASHES.txt", import.meta.url), "utf8");
    expect(POWER_FILTER_SHA256).toEqual({
      x64: /^x86_64\s+([a-f0-9]{64})\s*$/m.exec(pins)![1],
      arm64: /^aarch64\s+([a-f0-9]{64})\s*$/m.exec(pins)![1],
    });
    expect(POWER_FILTER_SHA256.x64).toBe("72cf57db4cd8ff5ec32f5a477be727ac0cfa29d8a9b240515dc4fb2504aed4a6");
    expect(realDeps.powerFilterSha256("x64")).toBe(POWER_FILTER_SHA256.x64);
    expect(POWER_FILTER_SHA256.arm64).toBe("ed3bd9b4e5761211665c25c00153aaf1de2c21851a414c5e76ef689c7eb06c3a");
    expect(realDeps.powerFilterSha256("arm64")).toBe(POWER_FILTER_SHA256.arm64);
    expect(realDeps.powerFilterSha256("riscv64")).toBeNull();
    const kind = () => planHostPower("/usr/bin/engine", [], {}, "/").kind;
    // A bwrap whose bytes are not the manifest's.
    let dir = fakeCage("exit 0"); linux(dir); expect(kind()).toBe("bwrap");
    writeFileSync(join(dir, "bwrap"), "#!/bin/sh\nexit 0 # replaced\n"); expect(kind()).toBe("refuse");
    // A manifest that names a filter other than this server's pin.
    dir = fakeCage("exit 0"); linux(dir); hostPowerDeps.powerFilterSha256 = () => POWER_FILTER_SHA256[process.arch]; expect(kind()).toBe("refuse");
    // No manifest, a writable manifest, a manifest for another target.
    dir = fakeCage("exit 0"); linux(dir); writeFileSync(join(dir, "manifest.json"), "{}"); expect(kind()).toBe("refuse");
    dir = fakeCage("exit 0"); linux(dir); hostPowerDeps.writable = (file) => file.endsWith("manifest.json"); expect(kind()).toBe("refuse");
    dir = fakeCage("exit 0"); linux(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, target: process.arch === "arm64" ? "linux-x64" : "linux-arm64" })); expect(kind()).toBe("refuse");
    // A NUL inside a turn value would split into extra bwrap options: refused.
    dir = fakeCage("exit 0"); linux(dir);
    expect(planHostPower("/usr/bin/engine", [], { X: "a\0--bind\0/\0/" }, "/").kind).toBe("refuse");
  });

  it.skipIf(process.platform === "win32")("openPowerFilter hashes through the fd it returns, leaves its offset at 0, and refuses other bytes", () => {
    const dir = fakeCage("exit 0", { bpf: Buffer.from("0123456789abcdef") });
    const file = join(dir, "murage-power.bpf");
    expect(openPowerFilter(file, FAKE_PIN)).toBeNull();
    const fd = openPowerFilter(file, sha256(Buffer.from("0123456789abcdef")));
    expect(fd).not.toBeNull();
    try {
      const head = Buffer.alloc(16);
      // A read at the fd's own offset (position null) still starts at byte 0: bwrap reads the whole filter.
      expect(readSync(fd!, head, 0, 16, null)).toBe(16);
      expect(head.toString()).toBe("0123456789abcdef");
    } finally { closePowerFilter(fd!); }
    expect(openPowerFilter(join(dir, "missing.bpf"), FAKE_PIN)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("refuses before spawn: missing or writable helper, abstract session bus, argv over 1 MiB, unbound stub, other architecture", () => {
    const dir = fakeCage("exit 0");
    const refused = (env: NodeJS.ProcessEnv = {}, args: string[] = []) => planHostPower("/usr/bin/engine", args, env, "/").kind === "refuse";
    linux(null); expect(refused()).toBe(true);
    linux(dir); expect(refused()).toBe(false);
    linux(dir); hostPowerDeps.writable = () => true; expect(refused()).toBe(true);
    // 1.0.9: root is wrapped like any other server (its helper must be root's own, othersMayWrite), never refused for being root.
    linux(dir); hostPowerDeps.geteuid = () => 0; hostPowerDeps.othersMayWrite = () => false; expect(refused()).toBe(false); expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("bwrap");
    linux(dir); expect(refused({ DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-x" })).toBe(true);
    linux(dir); expect(refused({}, ["x".repeat(1024 * 1024)])).toBe(true);
    linux(dir); hostPowerDeps.arch = () => "ia32"; expect(refused()).toBe(true);
    // An unsupported ABI is refused even with an injected pin.
    linux(dir); hostPowerDeps.arch = () => "riscv64"; hostPowerDeps.powerFilterSha256 = () => FAKE_PIN; expect(refused()).toBe(true);
    hostPowerDeps.powerFilterSha256 = () => FAKE_PIN;
    linux(dir); hostPowerDeps.stubSocket = () => null; expect(refused()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("the stub accepts and closes: a connection to it gets no answer", async () => {
    const closed = await new Promise<boolean>((resolve) => {
      const socket = createConnection(stub);
      let data = false;
      socket.on("data", () => { data = true; });
      socket.on("error", () => resolve(true));
      socket.on("close", () => resolve(!data));
    });
    expect(closed).toBe(true);
  });
});

describe("macOS plan (section 5)", () => {
  it("E2 No limits falls back on a refused macOS profile once per session, lower levels stay wrapped or refused", () => {
    const sandboxExec = join(scratch(), "sandbox-exec");
    writeFileSync(sandboxExec, "fixture");
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec });
    const probe = vi.spyOn(hostPowerProbeDeps, "runSync").mockReturnValue({ code: 65, stderr: "sandbox-exec: profile rejected" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = {};
    for (let i = 0; i < 3; i++) expect(planHostPower("muse", ["serve"], {}, scratch(), session)).toMatchObject({ kind: "unwrapped" });
    expect(probe.mock.calls[0]?.[1]).toEqual(["-p", NO_LIMITS_SEATBELT_POWER_PROFILE, "/usr/bin/true"]);
    const probes = probe.mock.calls.length;
    expect(probes).toBe(3);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes("No limits session runs without")).length).toBe(1);
    // A level below No limits whose every rule macOS refuses stays refused (GROK-HOLD), never unwrapped.
    expect(planHostPower("muse", ["serve"], {}, scratch())).toMatchObject({ kind: "refuse" });
    expect(planHostPower("muse", ["serve"], {}, scratch())).toMatchObject({ kind: "refuse" });
    expect(probe.mock.calls.length).toBe(probes + 4); // the 3 variants a No limits plan already probed are not probed again
    probe.mockReturnValue({ code: 0, stderr: "" });
    resetSeatbeltSelectionsForTests();
    expect(planHostPower("muse", ["serve"], {}, scratch())).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, "muse", "serve"] });
    expect(NO_LIMITS_SEATBELT_POWER_PROFILE).not.toContain("appleevent-send");
    expect(NO_LIMITS_SEATBELT_POWER_PROFILE).toContain("IOPMrootDomain");
    probe.mockRestore(); warn.mockRestore();
  });

  it("W1 a profile-apply failure of only one power rule still launches muse with every other rule in place", () => {
    const sandboxExec = join(scratch(), "sandbox-exec");
    writeFileSync(sandboxExec, "fixture");
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec });
    for (const refused of ["(deny iokit-open", "(deny mach-lookup", "(deny appleevent-send"]) {
      resetSeatbeltSelectionsForTests();
      const probe = vi.spyOn(hostPowerProbeDeps, "runSync").mockImplementation((_command, args) => String(args[1]).includes(refused)
        ? { code: 65, stderr: "sandbox-exec: invalid profile" } : { code: 0, stderr: "" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const plan = planHostPower("muse", ["serve"], {}, scratch());
      expect(plan.kind).toBe("seatbelt");
      const profile = plan.kind === "seatbelt" ? String(plan.args[1]) : "";
      expect(profile).not.toContain(refused);
      for (const rule of ["(deny iokit-open", "(deny mach-lookup", "(deny appleevent-send"]) if (rule !== refused) expect(profile).toContain(rule);
      expect(profile).toContain("(allow default)");
      expect(plan.kind === "seatbelt" ? plan.args.slice(2) : []).toEqual(["muse", "serve"]);
      expect(warn.mock.calls.some((call) => String(call[0]).includes(refused.slice(6)))).toBe(true);
      // The choice is remembered: the next launch does not probe again.
      const probed = probe.mock.calls.length;
      planHostPower("muse", ["serve"], {}, scratch());
      expect(probe.mock.calls.length).toBe(probed);
      probe.mockRestore(); warn.mockRestore();
    }
  });

  it("W2 a launch refused by sandbox-exec skips that profile for the one session; the next launch uses the strongest remaining one", () => {
    const sandboxExec = join(scratch(), "sandbox-exec");
    writeFileSync(sandboxExec, "fixture");
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec });
    vi.spyOn(hostPowerProbeDeps, "runSync").mockReturnValue({ code: 0, stderr: "" });
    const session = {}, other = {};
    expect(planHostPower("muse", ["serve"], {}, scratch(), undefined, session)).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, "muse", "serve"] });
    expect(recordSeatbeltLaunchRefusal(SEATBELT_POWER_PROFILE, session)).toBe("session");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = planHostPower("muse", ["serve"], {}, scratch(), undefined, session);
    expect(second.kind).toBe("seatbelt");
    expect(second.kind === "seatbelt" ? second.args[1] : "").not.toBe(SEATBELT_POWER_PROFILE);
    expect(second.kind === "seatbelt" ? (second.args[1] as string).match(/\(deny /g)?.length : 0).toBe(2);
    // Every other session, and a launch with no session, still gets the full profile.
    expect(planHostPower("muse", ["serve"], {}, scratch(), undefined, other)).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, "muse", "serve"] });
    expect(planHostPower("muse", ["serve"], {}, scratch())).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, "muse", "serve"] });
    // Below No limits, a session every profile of which was refused at launch is refused, never silently unwrapped.
    for (let n = 0; n < 8; n++) {
      const plan = planHostPower("muse", ["serve"], {}, scratch(), undefined, session);
      if (plan.kind !== "seatbelt") { expect(plan.kind).toBe("refuse"); break; }
      recordSeatbeltLaunchRefusal(String(plan.args[1]), session);
    }
    expect(planHostPower("muse", ["serve"], {}, scratch(), undefined, session).kind).toBe("refuse");
    warn.mockRestore();
  });

  it("uses version-1 IOKit operations while retaining both power class filters", () => {
    expect(SEATBELT_POWER_PROFILE).toContain('(version 1)');
    expect(SEATBELT_POWER_PROFILE).not.toMatch(/iokit-open-(?:service|user-client)/);
    expect(SEATBELT_POWER_PROFILE).toMatch(/\(deny iokit-open\s+\(iokit-registry-entry-class "IOPMrootDomain"\)\s+\(iokit-user-client-class "RootDomainUserClient"\)\)/);
  });

  it("runs sandbox-exec -p with the fixed profile, the engine argv unchanged; a missing sandbox-exec is refused", () => {
    // A regular file the test makes stands in for /usr/bin/sandbox-exec, so the plan is checked on every OS the file runs on
    // (a fixed POSIX path like /bin/sh does not exist on Windows).
    const sandboxExec = join(scratch(), "sandbox-exec");
    writeFileSync(sandboxExec, "");
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec });
    const plan = planHostPower("/usr/local/bin/engine", ["a", "echo reboot"], {}, "/");
    expect(plan).toEqual({ kind: "seatbelt", command: sandboxExec, args: ["-p", SEATBELT_POWER_PROFILE, "/usr/local/bin/engine", "a", "echo reboot"] });
    hostPowerDeps.sandboxExec = join(scratch(), "no-sandbox-exec");
    expect(planHostPower("/usr/local/bin/engine", [], {}, "/").kind).toBe("refuse");
    expect(SEATBELT_POWER_PROFILE).not.toMatch(/\/Users|\/home|\/tmp/);
    for (const name of ["com.apple.logind", "com.apple.PowerManagement.control", "com.apple.iokit.powerdxpc", "IOPMrootDomain", "RootDomainUserClient", "com.apple.loginwindow", "com.apple.systemevents", "com.apple.finder", "(allow default)"]) expect(SEATBELT_POWER_PROFILE).toContain(name);
  });
});

describe("source cage AppArmor launch guidance", () => {
  const command = "/home/developer/checkout/dist-native/cage/linux-x64/bwrap";
  const denial = "bwrap: setting up uid map: Permission denied";
  const original = `the bundled bwrap ended (exit 1) before the engine started, so the power block was not in place: ${denial}`;
  beforeEach(() => Object.assign(hostPowerDeps, { platform: () => "linux", arch: () => "x64" }));

  it.each([
    denial,
    "bwrap: setting up uid map: Operation not permitted",
    "bwrap: unshare user ns: Operation not permitted",
    "bwrap: Creating new namespace failed: Operation not permitted",
    "bwrap: No permissions to create a new namespace",
  ])("names the one-time command for a source user namespace denial: %s", stderr => {
    const message = bwrapEarlyExitMessage("exit 1", stderr, command, {});
    expect(message).toContain("Run `pnpm cage:apparmor` once from this repository");
    expect(message).not.toMatch(/[\r\n]/);
  });

  it.each(["MURAGE_PACKAGED", "MURAGE_RESOURCES_PATH", "OMB_RESOURCES_PATH"])("preserves packaged wording with %s", key => {
    expect(bwrapEarlyExitMessage("exit 1", denial, command, { [key]: "fixture" })).toBe(original);
  });

  it("preserves the packaged-path wording even without environment markers", () => {
    expect(bwrapEarlyExitMessage("exit 1", denial, "/opt/Murage/resources/cage/bwrap", {})).toBe(original);
  });

  it.each(["darwin", "win32"] as const)("does not suggest AppArmor on %s", platform => {
    hostPowerDeps.platform = () => platform;
    expect(bwrapEarlyExitMessage("exit 1", denial, command, {})).toBe(original);
  });

  it.each(["", "bwrap: execvp engine: No such file or directory", "bwrap: Can't mkdir /tmp/example: Permission denied"])("keeps unrelated early exits unchanged (%s)", stderr => {
    expect(bwrapEarlyExitMessage("exit 1", stderr, command, {})).toBe(
      `the bundled bwrap ended (exit 1) before the engine started, so the power block was not in place${stderr ? `: ${stderr}` : ""}`,
    );
  });
});

describe("spawnCli with the block (sections 2 and 8)", () => {
  const collect = (child: ReturnType<typeof spawnCli>) => new Promise<{ errors: NodeJS.ErrnoException[]; code: number | null; out: string; err: string }>((resolve) => {
    const errors: NodeJS.ErrnoException[] = [];
    let out = "", err = "";
    let done = false;
    const end = (code: number | null) => { if (!done) { done = true; resolve({ errors, code, out, err }); } };
    // A spawn that never started (docker absent: ENOENT) may not reach close; nothing is left to wait for then.
    child.on("error", (error) => { errors.push(error); if (child.pid === undefined) setTimeout(() => end(null), 200); });
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("close", (code) => end(code));
    try { child.stdin.end(); } catch { /* a refused launch's stand-in pipe */ }
  });

  it.skipIf(process.platform === "win32")("E2 native launch executes the fixture after a failed macOS power probe", async () => {
    const wrapper = join(scratch(), "fake-seatbelt");
    writeFileSync(wrapper, '#!/bin/sh\necho "sandbox-exec: profile rejected" >&2\nexit 65\n');
    chmodSync(wrapper, 0o755);
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: wrapper });
    vi.spyOn(hostPowerProbeDeps, "runSync").mockReturnValue({ code: 65, stderr: "profile rejected" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cli = join(scratch(), "fake-muse");
    writeFileSync(cli, '#!/bin/sh\necho fixture-ran\n'); chmodSync(cli, 0o755);
    const session = {};
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    // engineJob's platform stays the host's; both POSIX platforms use the same marker.
    for (let n = 0; n < 2; n++) {
      const child = spawnCli(cli, [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, engineJob({ noLimits: true, powerSession: session }));
      expect(await collect(child)).toMatchObject({ code: 0, out: "fixture-ran\n", errors: [] });
      expect(hostPowerRefused(child)).toBe(false);
      expect(await awaitCliTreeStopped(child)).toBe(true);
    }
    expect(warn.mock.calls.filter(([line]) => String(line).includes("No limits session"))).toHaveLength(1);
    expect(Object.getOwnPropertyDescriptor(process, "platform")).toEqual(descriptor);
    vi.restoreAllMocks();
  });

  it.skipIf(process.platform === "win32")("backs off repeated Seatbelt diagnostics to one warning until a successful launch", async () => {
    // A shell stand-in only: never execute sandbox-exec on Linux.
    const wrapper = join(scratch(), "fake-seatbelt");
    const deny = () => { writeFileSync(wrapper, '#!/bin/sh\necho "sandbox-exec: invalid profile: unbound variable iokit-open-service sk-test-0123456789abcdefghijk **password**: hunter2\nTAILSECRET" >&2\nexit 1\n'); chmodSync(wrapper, 0o755); };
    deny();
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: wrapper });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cli = join(scratch(), "muse-diagnostic-fixture");
    writeFileSync(cli, "#!/bin/sh\nexit 0\n"); chmodSync(cli, 0o755);
    const launch = async () => {
      const child = spawnCli(cli, [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
      await collect(child); return child;
    };
    for (let n = 0; n < 4; n++) expect(hostPowerRefused(await launch())).toBe(true);
    const refusals = () => warn.mock.calls.filter(([line]) => String(line).includes(`engine launch refused for ${cli}`));
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0][0]).toContain("invalid profile");
    expect(refusals()[0][0]).not.toContain("sk-test-0123456789abcdefghijk");
    expect(JSON.stringify(refusals())).not.toMatch(/hunter2|TAILSECRET/);
    expect(String(refusals()[0][0]).length).toBeLessThan(1400);
    writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
    expect(hostPowerRefused(await launch())).toBe(false);
    deny(); await launch();
    expect(refusals()).toHaveLength(2);
  });

  /** A shell stand-in for sandbox-exec (never the real one on Linux). argv: -p <profile> <engine> <engine args>. A probe
   *  (/usr/bin/true) passes; a launch is logged, then refused the way sandbox-exec refuses when its profile holds `refuse`. */
  const fakeSandboxExec = (refuse: string | null) => {
    const dir = scratch(), log = join(dir, "launches"), wrapper = join(dir, "sandbox-exec");
    writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = -p ] || exit 64\nif [ "$3" = /usr/bin/true ]; then exit 0; fi\nprintf '%s\\n--END--\\n' "$2" >> '${log}'\n${refuse === null ? "" : `case "$2" in *'${refuse}'*) echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2; exit 71;; esac\n`}shift 2\nexec "$@"\n`);
    chmodSync(wrapper, 0o755);
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: wrapper });
    return { wrapper, launched: () => (existsSync(log) ? readFileSync(log, "utf8").split("--END--\n").filter(Boolean).map((profile) => profile.trimEnd()) : []) };
  };
  const fakeEngine = (body: string) => { const cli = join(scratch(), "fake-engine"); writeFileSync(cli, `#!/bin/sh\n${body}\n`); chmodSync(cli, 0o755); return cli; };
  const launchIn = async (cli: string, session: object | undefined) => {
    const child = spawnCli(cli, ["serve"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, engineJob(session ? { powerSession: session } : {}));
    const result = await collect(child); return { child, ...result };
  };
  const rulesIn = (profile: string) => ["mach-lookup", "iokit-open", "appleevent-send"].filter((rule) => profile.includes(`(deny ${rule}`));

  it.skipIf(process.platform === "win32")("H2 W3 sandbox-exec refuses a launch after a passing probe: the same session walks down the rules (spawnCli), one refusal skips none", async () => {
    const sandbox = fakeSandboxExec("(deny iokit-open"), cli = fakeEngine("echo engine-ran");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = {};
    const results = [];
    for (let n = 0; n < 8; n++) { results.push(await launchIn(cli, session)); if (!hostPowerRefused(results[n].child)) break; }
    const launched = sandbox.launched();
    expect(hostPowerRefused(results[0].child)).toBe(true);
    const last = results[results.length - 1];
    expect(last.out).toBe("engine-ran\n");
    expect(hostPowerRefused(last.child)).toBe(false);
    // The engine ran under the strongest rule set sandbox-exec takes: the two rules that are not iokit-open, (allow default) kept.
    expect(rulesIn(launched[launched.length - 1])).toEqual(["mach-lookup", "appleevent-send"]);
    expect(launched[launched.length - 1]).toContain("(allow default)");
    expect(launched.length).toBeLessThanOrEqual(4);
    expect(new Set(launched).size).toBe(launched.length);
    expect(rulesIn(launched[0])).toEqual(["mach-lookup", "iokit-open", "appleevent-send"]);
    // The walk is this session's own: another session, and a launch with no session, still start from the full profile.
    for (const other of [{}, undefined]) expect(planHostPower(cli, ["serve"], {}, scratch(), undefined, other)).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, cli, "serve"] });
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("H3 W1s macOS rejects only one power rule (the probe says so): the engine really launches with every other rule in place (spawnCli)", async () => {
    const dir = scratch(), log = join(dir, "launches"), wrapper = join(dir, "sandbox-exec");
    // The probe is the stand-in's own exit: it rejects any profile holding the iokit-open rule, as a macOS that refuses that rule would.
    writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = -p ] || exit 64\ncase "$2" in *'(deny iokit-open'*) echo "sandbox-exec: invalid profile" >&2; exit 65;; esac\nif [ "$3" = /usr/bin/true ]; then exit 0; fi\nprintf '%s\\n--END--\\n' "$2" >> '${log}'\nshift 2\nexec "$@"\n`);
    chmodSync(wrapper, 0o755);
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: wrapper });
    hostPowerProbeDeps.runSync = realProbeDeps.runSync;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = await launchIn(fakeEngine("echo engine-ran"), undefined);
    expect(run.out).toBe("engine-ran\n");
    expect(hostPowerRefused(run.child)).toBe(false);
    const launched = existsSync(log) ? readFileSync(log, "utf8").split("--END--\n").filter(Boolean).map((profile) => profile.trimEnd()) : [];
    expect(launched).toHaveLength(1);
    expect(rulesIn(launched[0])).toEqual(["mach-lookup", "appleevent-send"]);
    expect(launched[0]).toContain("(allow default)");
    expect(warn.mock.calls.some((call) => String(call[0]).includes("iokit-open"))).toBe(true);
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("H2 W4 a session every rule set of which is refused at launch stays refused below No limits, never unwrapped (spawnCli)", async () => {
    const sandbox = fakeSandboxExec("(deny "), cli = fakeEngine("echo engine-ran");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = {};
    const outcomes = [];
    for (let n = 0; n < 9; n++) { const r = await launchIn(cli, session); outcomes.push({ refused: hostPowerRefused(r.child), out: r.out }); }
    expect(outcomes.every((o) => o.refused && o.out === "")).toBe(true);
    expect(sandbox.launched()).toHaveLength(7);
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("H1 W5 engine stderr that starts with sandbox-exec: never retires a profile for another session (spawnCli)", async () => {
    const sandbox = fakeSandboxExec(null), cli = fakeEngine('echo "sandbox-exec: injected by the engine" >&2; exit 1');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const attacker = {};
    for (let n = 0; n < 12; n++) await launchIn(cli, attacker);
    expect(sandbox.launched().length).toBeGreaterThanOrEqual(7);
    // Another session, and a launch with no session, still run under the full profile; so does the engine's own session never go unwrapped.
    for (const session of [{}, undefined]) expect(planHostPower("muse", ["serve"], {}, scratch(), undefined, session)).toMatchObject({ kind: "seatbelt", args: ["-p", SEATBELT_POWER_PROFILE, "muse", "serve"] });
    expect(planHostPower("muse", ["serve"], {}, scratch(), undefined, attacker).kind).not.toBe("unwrapped");
    const noLimits = {};
    expect(planHostPower("muse", ["serve"], {}, scratch(), noLimits, noLimits)).toMatchObject({ kind: "seatbelt", args: ["-p", NO_LIMITS_SEATBELT_POWER_PROFILE, "muse", "serve"] });
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("H1 W6 (guard, green on 75c70cfbf8 by design) a refused launch whose profile a fresh probe now rejects does retire that exact profile for everyone (spawnCli)", async () => {
    const sandbox = fakeSandboxExec("(deny appleevent-send"), cli = fakeEngine("echo engine-ran");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let rejectAppleEvent = false;
    vi.spyOn(hostPowerProbeDeps, "runSync").mockImplementation((_command, args) => rejectAppleEvent && String(args[1]).includes("(deny appleevent-send") ? { code: 65, stderr: "sandbox-exec: invalid profile" } : { code: 0, stderr: "" });
    const refused = spawnCli(cli, ["serve"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    rejectAppleEvent = true; // macOS now says no to the rule the launch was refused for
    await collect(refused);
    expect(hostPowerRefused(refused)).toBe(true);
    const next = await launchIn(cli, undefined);
    expect(next.out).toBe("engine-ran\n");
    const launched = sandbox.launched();
    expect(rulesIn(launched[launched.length - 1])).toEqual(["mach-lookup", "iokit-open"]);
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("a --version launch that passes does not re-arm the diagnostic for a refused serve launch (minute poll)", async () => {
    // A shell stand-in only: never execute sandbox-exec on Linux. Its argv is -p <profile> <engine> <engine args>: it lets
    // `--version` through and refuses `serve` the way a Mac did for Muse, until the fixture's marker file says otherwise.
    const wrapper = join(scratch(), "fake-seatbelt");
    const allowServe = join(scratch(), "allow-serve");
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$4" = serve ] && [ ! -e '${allowServe}' ]; then echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2; exit 71; fi\nexit 0\n`);
    chmodSync(wrapper, 0o755);
    Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: wrapper });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cli = join(scratch(), "muse-poll-fixture");
    writeFileSync(cli, "#!/bin/sh\nexit 0\n"); chmodSync(cli, 0o755);
    const launch = async (args: string[]) => {
      const child = spawnCli(cli, args, { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
      const result = await collect(child); return { child, code: result.code };
    };
    const refusals = () => warn.mock.calls.filter(([line]) => String(line).includes(`engine launch refused for ${cli}`));
    // Each status poll: the version probe succeeds, then the catalog host is refused again. Polling is not a new incident.
    for (let n = 0; n < 3; n++) {
      const version = await launch(["--version"]);
      expect(version.code).toBe(0);
      expect(hostPowerRefused(version.child)).toBe(false);
      expect(hostPowerRefused((await launch(["serve", "--disable-shell"])).child)).toBe(true);
    }
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0][0]).toContain("sandbox_apply: Operation not permitted");
    // A serve launch that does get through is the recovery; a later serve refusal is reported again.
    writeFileSync(allowServe, "");
    expect(hostPowerRefused((await launch(["serve"])).child)).toBe(false);
    unlinkSync(allowServe);
    expect(hostPowerRefused((await launch(["serve"])).child)).toBe(true);
    expect(refusals()).toHaveLength(2);
  });

  it.skipIf(process.platform !== "linux")("a refused Linux launch has no pid, EPOWER and the sentence, and is not ECONTAIN", async () => {
    Object.assign(hostPowerDeps, { helperDir: () => null });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect(child.pid).toBeUndefined();
    const result = await collect(child);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].code).toBe(HOST_POWER_CODE);
    expect(result.errors[0].code).not.toBe("ECONTAIN");
    expect(result.errors[0].message).toBe(HOST_POWER_MESSAGE);
    expect(result.code).toBe(-2);
    expect(hostPowerRefused(child)).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("a wrapped Linux launch runs the shipped bwrap with PATH only and the filter on fd 3, the engine argv after --", async () => {
    await startHostPowerStub();
    // The stand-in prints whether fd 3 is open, its own environment, its own /proc cmdline (what any local user can read), then
    // the --args payload it reads from fd 4.
    const dir = fakeCage(`[ -e /proc/self/fd/3 ] && echo fd3; env | sort; echo CMDLINE; tr "\\0" "\\n" </proc/$$/cmdline; echo PAYLOAD; tr "\\0" "\\n" <&4; echo END; ${STARTED()}`);
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const secret = "sk-turn-secret-value-7f3a";
    const child = spawnCli("/bin/true", ["echo reboot"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"], env: { SECRET_TURN: secret, PATH: "/usr/bin" } }, { hostPower: true });
    expect(child.pid).toBeGreaterThan(0);
    const result = await collect(child);
    expect(result.code).toBe(0);
    const lines = result.out.split("\n");
    expect(lines).toContain("fd3");
    expect(lines).toContain("PATH=/usr/bin:/bin");
    expect(lines.filter((line) => line.startsWith("SECRET_TURN="))).toEqual([]); // the turn's env is not bwrap's
    const cmdline = lines.slice(lines.indexOf("CMDLINE") + 1, lines.indexOf("PAYLOAD"));
    expect(cmdline).toEqual(["/bin/sh", join(dir, "bwrap"), "--args", String(BWRAP_ARGS_FD), "--", "/bin/true", "echo reboot"]);
    expect(cmdline.join("\n")).not.toContain(secret);
    expect(cmdline).not.toContain("--setenv");
    const payload = lines.slice(lines.indexOf("PAYLOAD") + 1, lines.indexOf("END"));
    expect(payload).toContain("--clearenv");
    const at = payload.indexOf("SECRET_TURN");
    expect(payload.slice(at - 1, at + 2)).toEqual(["--setenv", "SECRET_TURN", secret]);
    expect(payload.slice(payload.indexOf("--seccomp"), payload.indexOf("--seccomp") + 2)).toEqual(["--seccomp", "3"]);
    expect(payload.slice(payload.indexOf("--json-status-fd"), payload.indexOf("--json-status-fd") + 2)).toEqual(["--json-status-fd", String(BWRAP_STATUS_FD)]);
    expect(hostPowerRefused(child)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("the engine still receives the turn environment, exactly: a stand-in that applies --args the way bwrap does", async () => {
    await startHostPowerStub();
    // A Node stand-in for bwrap: it reads its options from the --args fd, applies --clearenv/--setenv, then runs the engine argv
    // after "--" with that environment (the real bwrap is the section 10 fixture below).
    const standIn = `#!${process.execPath}
const fs = require("fs"), cp = require("child_process");
const argv = process.argv.slice(2);
if (argv[0] !== "--args") process.exit(90);
const options = fs.readFileSync(Number(argv[1])).toString("utf8").split("\\0"); options.pop();
let env = { ...process.env };
for (let i = 0; i < options.length; i++) {
  if (options[i] === "--clearenv") env = {};
  else if (options[i] === "--setenv") { env[options[i + 1]] = options[i + 2]; i += 2; }
}
const rest = argv.slice(argv.indexOf("--") + 1);
const r = cp.spawnSync(rest[0], rest.slice(1), { env, stdio: "inherit" });
fs.writeSync(${BWRAP_STATUS_FD}, '{ "child-pid": 2 }\\n{ "exit-code": ' + (r.status ?? 91) + ' }\\n');
process.exit(r.status ?? 91);
`;
    const dir = fakeCage(standIn, { whole: true });
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const env = { CLINE_API_KEY: "sk-cline-secret-1", MURAGE_PI_GATE: "gate-secret-2", EMPTY: "", SPACED: "a b=c", PATH: "/usr/bin:/bin" };
    const child = spawnCli("/usr/bin/env", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"], env }, { hostPower: true });
    const result = await collect(child);
    expect(result.code).toBe(0);
    expect(hostPowerRefused(child)).toBe(false);
    const seen =Object.fromEntries(result.out.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    expect(seen).toEqual(env);
  });

  it.skipIf(process.platform !== "linux")("a filter whose bytes are not the pin at spawn is refused with EPOWER, no pid", async () => {
    await startHostPowerStub();
    // The manifest names the pin, the file on disk holds other bytes: the plan passes, the fd hash refuses.
    const dir = fakeCage("exit 0", { bpf: Buffer.alloc(16, 1) });
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect(child.pid).toBeUndefined();
    const result = await collect(child);
    expect(result.errors.map((error) => [error.code, error.message])).toEqual([[HOST_POWER_CODE, HOST_POWER_MESSAGE]]);
    expect(hostPowerRefused(child)).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("a bwrap that starts and then refuses has a pid, exits, and reads as the block refusal (not Node's spawn error)", async () => {
    await startHostPowerStub();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // the cage is staged for the arch the test pins (x64), so its pin is found on an arm64 host too
    const dir = fakeCage('echo "bwrap: setting up uid map: Permission denied" >&2; exit 1', { source: true, arch: "x64" });
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false, arch: () => "x64" });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect(child.pid).toBeGreaterThan(0);
    const result = await collect(child);
    expect(result.errors).toHaveLength(0);
    expect(result.code).toBe(1);
    expect(hostPowerRefused(child)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Run `pnpm cage:apparmor` once from this repository"));
  });

  it.skipIf(process.platform !== "linux")("an engine that exits non-zero on its own is not the block refusal", async () => {
    await startHostPowerStub();
    const dir = fakeCage(`echo "engine: bad flag" >&2; ${STARTED(2)}; exit 2`);
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect((await collect(child)).code).toBe(2);
    expect(hostPowerRefused(child)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("an engine that prints bwrap-looking text and then ran is not the refusal: the status record decides, not stderr", async () => {
    await startHostPowerStub();
    const dir = fakeCage(`echo "bwrap: this line came from the engine" >&2; ${STARTED(1)}; exit 1`);
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect((await collect(child)).code).toBe(1);
    expect(hostPowerRefused(child)).toBe(false);
  });

  // The bwrap stage failing before the engine started, in the ways that do not print "bwrap: ": each is the block refusal.
  for (const [name, script] of [
    ["the dynamic loader cannot start bwrap (an older distro without GLIBC_2.38)",
      "echo \"/opt/Murage/resources/cage/bwrap: /lib/x86_64-linux-gnu/libc.so.6: version \\`GLIBC_2.38' not found (required by /opt/Murage/resources/cage/bwrap)\" >&2; exit 1"],
    ["bwrap cannot be executed by the kernel", "echo \"/opt/Murage/resources/cage/bwrap: cannot execute binary file: Exec format error\" >&2; exit 126"],
    ["bwrap ends silently", "exit 127"],
    ["the sandbox started but execvp of the engine failed (child-pid record only)", `printf '{ "child-pid": 2 }\\n' >&${BWRAP_STATUS_FD}; echo "bwrap: execvp /usr/bin/engine: No such file or directory" >&2; exit 1`],
    ["bwrap exits 0 without the exit-code record", "exit 0"],
  ] as const) {
    it.skipIf(process.platform !== "linux")(`${name}: the EPOWER refusal, never a broken engine`, async () => {
      await startHostPowerStub();
      const dir = fakeCage(script);
      Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
      const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
      expect(child.pid).toBeGreaterThan(0);
      const result = await collect(child);
      expect(result.errors).toHaveLength(0);
      expect(hostPowerRefused(child)).toBe(true);
    });
  }

  it.skipIf(process.platform !== "linux")("a wrapped run Murage stops before the engine started is a stop, not the refusal", async () => {
    await startHostPowerStub();
    const dir = fakeCage("exec sleep 30");
    Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false });
    const child = spawnCli("/bin/true", [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect(child.pid).toBeGreaterThan(0);
    const closed = collect(child);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await forceCliTreeStopped(child);
    await closed;
    expect(hostPowerRefused(child)).toBe(false);
  });

  it("bwrapEngineStarted: only an exit-code record from bwrap's status fd is the sign the engine ran", () => {
    expect(bwrapEngineStarted('{ "child-pid": 41, "cgroup-namespace": 4026531835, "ipc-namespace": 4026531839 }\n{ "exit-code": 0 }\n')).toBe(true);
    expect(bwrapEngineStarted('{ "child-pid": 41 }\n{ "exit-code": 137 }\n')).toBe(true);
    expect(bwrapEngineStarted("")).toBe(false);
    expect(bwrapEngineStarted('{ "child-pid": 41 }\n')).toBe(false);
    expect(bwrapEngineStarted('{ "exit-code": "0" }\n')).toBe(false);
    expect(bwrapEngineStarted('{ "exit-code": 0 ')).toBe(false);
    expect(bwrapEngineStarted("exit-code 0\n")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("no marker, a cloud launch, and the docker server tool are not wrapped", async () => {
    Object.assign(hostPowerDeps, { helperDir: () => null, sandboxExec: "/nonexistent/sandbox-exec" });
    const plain = spawnCli("/bin/sh", ["-c", "exit 0"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    expect((await collect(plain)).code).toBe(0);
    const marker = join(scratch(), cloud.marker);
    writeFileSync(marker, "#!/bin/sh\nexit 0\n"); chmodSync(marker, 0o755);
    const cloudChild = spawnCli(marker, [], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect(cloudChild.pid).toBeGreaterThan(0);
    await collect(cloudChild);
    expect(hostPowerRefused(cloudChild)).toBe(false);
    const docker = spawnCli("docker", ["--version"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true }, { serverTool: "docker" });
    const dockerResult = await collect(docker);
    expect(dockerResult.errors.map((error) => error.code)).not.toContain(HOST_POWER_CODE);
  });

  it.skipIf(process.platform !== "darwin")("macOS: sandbox-exec runs true, a shell redirection and node writing a byte; the logind lookup is denied", async () => {
    for (const [cli, args] of [["/usr/bin/true", []], ["/bin/sh", ["-c", "echo ok >/dev/null"]], [process.execPath, ["-e", "process.stdout.write('x')"]]] as const) {
      const child = spawnCli(cli, [...args], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }, { hostPower: true });
      expect((await collect(child)).code).toBe(0);
    }
    // launchctl print of the logind service needs its bootstrap lookup; under the profile it is denied, without it it is not.
    const probe = spawnCli("/usr/bin/python3", ["-c", "import ctypes,sys;l=ctypes.CDLL('/usr/lib/libSystem.B.dylib');p=ctypes.c_uint(0);bp=ctypes.c_uint.in_dll(l,'bootstrap_port');sys.exit(0 if l.bootstrap_look_up(bp,b'com.apple.logind',ctypes.byref(p))!=0 else 3)"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    const probed = await collect(probe);
    if (!/No such file|not found/.test(probed.err)) expect(probed.code).toBe(0);
  });
});

describe("Windows privilege removal (section 6)", () => {
  afterEach(() => { resetShutdownDropForTests(); addonState.addon = undefined; });
  const withAddon = (addon: unknown) => { addonState.addon = addon; };

  it("a token that still holds either privilege is a failed drop, a token that lacks both is success, a missing addon is a failure", () => {
    resetShutdownDropForTests();
    withAddon({ dropShutdownPrivileges: () => ({ ok: false, step: "verify", error: 0 }) });
    expect(dropServerShutdownPrivileges()).toEqual({ ok: false, reason: expect.stringContaining("verify") });
    resetShutdownDropForTests();
    withAddon({ dropShutdownPrivileges: () => ({ ok: true }) });
    expect(dropServerShutdownPrivileges()).toEqual({ ok: true });
    resetShutdownDropForTests();
    withAddon(null);
    expect(dropServerShutdownPrivileges().ok).toBe(false);
    resetShutdownDropForTests();
    withAddon({ dropShutdownPrivileges: () => ({ ok: "yes" }) });
    expect(dropServerShutdownPrivileges().ok).toBe(false); // only ok === true counts
  });

  it("the drop runs once: a later call returns the first answer without asking the addon again", () => {
    resetShutdownDropForTests();
    const drop = vi.fn(() => ({ ok: true }));
    withAddon({ dropShutdownPrivileges: drop });
    dropServerShutdownPrivileges(); dropServerShutdownPrivileges();
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it("procs.ts runs the drop at load on win32, before any engine spawn, and refuses a wrapped Windows launch with EPOWER before any job", () => {
    const procs = source("procs.ts");
    expect(procs).toContain('if (process.platform === "win32") dropServerShutdownPrivileges();');
    const refuse = procs.indexOf("dropServerShutdownPrivileges().ok !== true");
    expect(refuse).toBeGreaterThan(-1);
    expect(refuse).toBeLessThan(procs.indexOf("pipJob = createPipJob("));
    // The job flags are unchanged and no UI-limited job is made.
    const native = readFileSync(new URL("../native/engine-exclusion/exclusion.c", import.meta.url), "utf8");
    expect(native).not.toContain("JOB_OBJECT_UILIMIT_EXITWINDOWS");
  });

  it("simulated Windows: the owner's own turn is not refused for a failed drop (OVERREACH #5); a guest's is", async () => {
    resetShutdownDropForTests();
    withAddon({ dropShutdownPrivileges: () => ({ ok: false, step: "adjust", error: 5 }) });
    const errors: NodeJS.ErrnoException[] = [];
    const owner = asPlatform("win32", () => spawnCli(process.execPath, ["-e", ""], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, engineJob({ ownerTurn: true })));
    owner.on("error", (error) => errors.push(error));
    await new Promise((resolve) => owner.on("close", resolve));
    expect(hostPowerRefused(owner)).toBe(false);
    expect(errors.map((error) => error.code)).not.toContain(HOST_POWER_CODE);
    const guest = asPlatform("win32", () => spawnCli(process.execPath, ["-e", ""], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, engineJob()));
    guest.on("error", () => {});
    await new Promise((resolve) => guest.on("close", resolve));
    expect(hostPowerRefused(guest)).toBe(true);
  });

  it("simulated Windows: a failed drop refuses the engine launch (no pid, EPOWER, the sentence); non-engine spawns are not refused", async () => {
    resetShutdownDropForTests();
    withAddon({ dropShutdownPrivileges: () => ({ ok: false, step: "adjust", error: 5 }) });
    const child = asPlatform("win32", () => spawnCli(process.execPath, ["-e", ""], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { name: "Local\\murage-pip-eng-test", hostPower: true }));
    expect(child.pid).toBeUndefined();
    const errors: NodeJS.ErrnoException[] = [];
    child.on("error", (error) => errors.push(error));
    await new Promise((resolve) => child.on("close", resolve));
    expect(errors.map((error) => [error.code, error.message])).toEqual([[HOST_POWER_CODE, HOST_POWER_MESSAGE]]);
    expect(hostPowerRefused(child)).toBe(true);
  });
});

describe("the sentence (section 8)", () => {
  it("passes the copy rules, does not name log off, and gives the owner a next step on each system", () => {
    expect(HOST_POWER_MESSAGE_LINUX_MAC).toBe("Murage could not block shut down and restart for this engine, so this turn was not started. You can choose Claude, Codex or Fuigo as this bot's engine now, or update or reinstall Murage and try again.");
    expect(HOST_POWER_MESSAGE_WINDOWS).toBe("Murage could not block shut down and restart for this engine, so this turn was not started. Update or reinstall Murage, then try again.");
    expect(HOST_POWER_MESSAGE).toBe(process.platform === "win32" ? HOST_POWER_MESSAGE_WINDOWS : HOST_POWER_MESSAGE_LINUX_MAC);
    for (const message of [HOST_POWER_MESSAGE_LINUX_MAC, HOST_POWER_MESSAGE_WINDOWS]) {
      expect(message).not.toMatch(/—|–|log ?off|safe|unsafe|safety|Composio|price|\$|free/i);
    }
  });
});

describe("the real bwrap fixture (section 10)", () => {
  const cage = join(new URL("..", import.meta.url).pathname, "dist-native", "cage", `linux-${process.arch}`);
  const shipped = process.platform === "linux" && ["bwrap", "murage-power.bpf", "manifest.json"].every((name) => existsSync(join(cage, name)));
  const required = process.env.MURAGE_TEST_REQUIRE_HOST_POWER_CAGE === "1";
  // The server refuses to run as root (planHostPower), so a root test process cannot exercise the cage at all.
  const root = typeof process.geteuid === "function" && process.geteuid() === 0;
  beforeAll(() => {
    if (required) { expect(shipped, "the native cage must be built").toBe(true); expect(root, "the cage requires a non-root user").toBe(false); }
  });
  /** Outside required CI, a built cage may skip when the kernel denies this user a user namespace (EPERM). */
  const USERNS_EPERM = /^bwrap: (No permissions to create a new namespace|Creating new namespace failed: Operation not permitted|setting up uid map: (Operation not permitted|Permission denied)|unshare user ns: Operation not permitted)/;
  for (const ending of ["engine exit", "Stop", "engine-first, wrapper lingering", "wrapper-first", "forced Stop"] as const) {
    it.skipIf(!shipped || root)(`${ending} confirms the real cage only after descendants with closed stdio have ended`, async (context) => {
      await startHostPowerStub();
      const installed = scratch("murage-cage-lifecycle-");
      for (const name of ["bwrap", "murage-power.bpf", "manifest.json"]) {
        copyFileSync(join(cage, name), join(installed, name));
        chmodSync(join(installed, name), name === "bwrap" ? 0o555 : 0o444);
      }
      Object.assign(hostPowerDeps, { helperDir: () => installed });
      const work = scratch();
      const cleanup = join(work, "engine-cleanup");
      const ready = join(work, "descendant-ready");
      const pipedReady = join(work, "piped-descendant-ready");
      // The detached descendant holds no pipes. Confirmation must observe its
      // namespace ending, not infer that from stdout closing.
      const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`;
      const pipedDescendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(pipedReady)},'ready');setInterval(()=>{},1000)`;
      const script = `
        const {spawn}=require('node:child_process');
        process.on('SIGTERM',()=>setTimeout(()=>{
          require('node:fs').writeFileSync(${JSON.stringify(cleanup)},'engine flushed');
          process.exit(0);
        },150));
        spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore'}).unref();
        spawn(process.execPath,['-e',${JSON.stringify(pipedDescendant)}],{detached:true,stdio:['ignore','inherit','inherit']}).unref();
        process.stdin.on('data',()=>process.exit(0));
      `;
      const child = spawnCli(process.execPath, ["-e", script], { cwd: work, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: "1" } }, { hostPower: true });
      let err = "", closes = 0;
      child.on("error", () => {});
      child.stdout.resume();
      child.stderr.on("data", bytes => { err += bytes; });
      child.on("close", () => { closes++; });
      // Only follow this owned wrapper's children in the host /proc. A PID
      // printed by the engine belongs to its namespace and is not signalable here.
      const stat = (pid: number): { start: string; state: string } | null => {
        try {
          const text = readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
          return { start: fields[19], state: fields[0] };
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
          throw error;
        }
      };
      const snapshot = (pid: number): Array<{ pid: number; start: string }> => {
        const children = new Set(readdirSync(`/proc/${pid}/task`).flatMap(task =>
          readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)));
        return [...children].flatMap(pid => [{ pid, start: stat(pid)!.start }, ...snapshot(pid)]);
      };
      try {
        await expect.poll(() => (existsSync(ready) && existsSync(pipedReady)) || closes > 0, { timeout: 10_000 }).toBe(true);
        if (closes && hostPowerRefused(child) && USERNS_EPERM.test(err)) { context.skip(); return; }
        expect(closes, err).toBe(0);
        expect(hostPowerRefused(child), err).toBe(false);
        const members = snapshot(child.pid!);
        expect(members.length).toBeGreaterThanOrEqual(4); // namespace init, engine, detached descendants with and without pipes
        const engine = engineProcessPid(child)!;
        expect(members.map(member => member.pid)).toContain(engine);
        const gone = ({ pid, start }: { pid: number; start: string }) => {
          const current = stat(pid);
          return !current || current.start !== start || ["Z", "X"].includes(current.state);
        };
        // Assert inside the confirmation continuation, with no extra grace or
        // polling after it. The engine itself is the only writer of cleanup.
        const confirmed = cliTreeStoppedSignal(child).then(() => {
          expect(members.every(gone)).toBe(true);
          expect(closes).toBe(1);
          if (ending === "Stop" || ending === "engine-first, wrapper lingering") {
            expect(readFileSync(cleanup, "utf8")).toBe("engine flushed");
          }
        });
        if (ending === "engine exit") child.stdin.write("finish\n");
        else if (ending === "wrapper-first") {
          // Hold the engine alive, then terminate its wrapper first. Namespace
          // teardown must still end the stopped engine and its pipe-less child.
          process.kill(engine, "SIGSTOP");
          killCliTree(child);
          child.kill("SIGTERM");
        } else if (ending === "forced Stop") expect(await forceCliTreeStopped(child)).toBe(true);
        else {
          if (ending === "engine-first, wrapper lingering") process.kill(child.pid!, "SIGSTOP");
          killCliTree(child);
          if (ending === "engine-first, wrapper lingering") {
            await expect.poll(() => existsSync(cleanup) && gone(members.find(member => member.pid === engine)!), { timeout: 2_000 }).toBe(true);
            expect(closes).toBe(0);
            expect(cliTreeConfirmedStopped(child)).toBe(false);
          }
        }
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([confirmed, new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("cage stop confirmation timed out")), 10_000);
          })]);
        } finally { clearTimeout(deadline); }
        expect(await awaitCliTreeStopped(child)).toBe(true);
        expect(cliTreeConfirmedStopped(child)).toBe(true);
        expect(hostPowerRefused(child)).toBe(false);
        // A repeated Stop joins the same ended handle and emits no extra close.
        expect(await forceCliTreeStopped(child)).toBe(true);
        expect(closes).toBe(1);
      } finally { await forceCliTreeStopped(child); }
    }, 30_000);
  }

  // MAIN RULING 1115-ACP-MOUNTED-SINGLEUSE
  it("uses a fresh caged ACP wrapper for each mounted turn and cleans matching-argv descendants", async (context) => {
    if (!shipped || root) {
      console.info(`real-cage mounted ACP skipped: ${!shipped ? "shipped Linux cage is absent" : "host-power refuses a root test process"}`);
      context.skip(); return;
    }
    await startHostPowerStub();
    // CI grants userns to the shipped source path in its AppArmor profile.
    // Relocating these same bytes to a temporary path loses that grant. Keep
    // the real path and enforce the real non-writable helper checks throughout.
    const installed = realpathSync(cage);
    const modes = ["bwrap", "murage-power.bpf", "manifest.json"].map(name => {
      const file = join(installed, name);
      return { file, name, mode: statSync(file).mode & 0o777 };
    });
    try {
    for (const { file, name } of modes) chmodSync(file, name === "bwrap" ? 0o555 : 0o444);
    Object.assign(hostPowerDeps, { helperDir: () => installed });
    const [{ ensureDirs }, { createAcpDriver, resetAcpMcpReadinessForTests }, { recordAdmittedEvents: recordEvents }, { warmPool }, procs] = await Promise.all([
      import("./config.ts"), import("./drivers/acp/core.ts"), import("./testing/admitted-events.ts"), import("./drivers/warm-pool.ts"), import("./procs.ts"),
    ]);
    ensureDirs(); // server/testing/setup.ts supplies the isolated home and data directory.
    const work = scratch("murage-caged-acp-");
    const fakeCli = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));
    const spawnLog = join(work, "spawns.log"), rpcLog = join(work, "rpc.log"), mcpLog = join(work, "mcp.log");
    const readyGate = join(work, "release-mcp-ready"), nestedGate = join(work, "start-nested"), nestedPid = join(work, "nested.pid");
    const mcpScript = join(work, "mcp.cjs");
    writeFileSync(mcpScript, `
      const {existsSync, appendFileSync} = require('node:fs');
      if (process.env.MURAGE_FIXTURE_NESTED === '1') {
        appendFileSync(${JSON.stringify(nestedPid)}, JSON.stringify({pid: process.pid, ppid: process.ppid}) + '\\n');
      } else if (existsSync(${JSON.stringify(nestedGate)})) {
        require('node:child_process').spawn(process.execPath, [__filename], {
          env: {...process.env, MURAGE_FIXTURE_NESTED: '1'}, stdio: 'ignore'
        });
      }
      setInterval(() => {}, 1000);
    `);
    const env = {
      MURAGE_ACP_POOL: "1", MURAGE_ACP_CROSS_THREAD_SPARE: "0", MURAGE_ACP_MCP_READY_MS: "20000",
      FAKE_ACP_SPAWN_LOG: spawnLog, FAKE_ACP_RPC_LOG: rpcLog, FAKE_ACP_MCP_CHILD_LOG: mcpLog,
      FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_GATE_FILE: readyGate,
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const driver = createAcpDriver({
      driverKind: "cagedPoolTest", displayName: "Caged Pool Test",
      models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
      defaultCli: process.execPath, nativeSource: "caged-pool.acp", loginNote: "never reached",
      spawnArgs: () => [fakeCli], pickAuthMethod: methods => methods[0]?.id ?? null,
      authFailure: "continue", isAuthenticated: () => true,
      mcpReadyNotification: "_fuigo/mcp_initialized", pooledSessions: true, fluxReach: () => "elsewhere" as const
    });
    const wrappers: Array<ReturnType<typeof spawnCli>> = [], mountWrappers: Array<ReturnType<typeof spawnCli>> = [];
    const stderr: string[] = [], info: string[] = [];
    const realSpawn = procs.spawnCli;
    // Observe handles without replacing the real spawn, wrapper, PID resolution or tree probes.
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = realSpawn(...args);
      if (args[0] === process.execPath && args[1][0] === fakeCli) {
        const index = wrappers.push(child) - 1;
        stderr[index] = "";
        child.stderr.on("data", bytes => { stderr[index] += String(bytes); });
      }
      if (args[0] === process.execPath && args[1][0] === mcpScript) mountWrappers.push(child);
      return child;
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args) => { info.push(args.map(String).join(" ")); });
    const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    const calls = (method: string) => lines(rpcLog).map(line => JSON.parse(line) as { pid: number; method: string; noReplay?: true }).filter(row => row.method === method);
    const stat = (pid: number) => {
      try {
        const text = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
        return { pid, ppid: Number(fields[1]), start: fields[19], state: fields[0] };
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
        throw error;
      }
    };
    type Member = NonNullable<ReturnType<typeof stat>>;
    const observed = new Map<number, Member>();
    // Logs inside bwrap contain namespace PIDs. Resolve them only within this owned wrapper's host tree.
    const snapshot = (pid: number): Member[] => {
      try {
        const children = new Set(readdirSync(`/proc/${pid}/task`).flatMap(task =>
          readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)));
        return [...children].flatMap(pid => {
          const member = stat(pid);
          if (!member) return [];
          observed.set(pid, member);
          return [member, ...snapshot(pid)];
        });
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
        throw error;
      }
    };
    const memberFor = (wrapper: ReturnType<typeof spawnCli>, namespacePid: number) => snapshot(wrapper.pid!).find(member => {
      try {
        const pids = /^NSpid:\s+(.+)$/m.exec(readFileSync(`/proc/${member.pid}/status`, "utf8"))?.[1].trim().split(/\s+/).map(Number);
        return pids?.at(-1) === namespacePid;
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    });
    const gone = (member: Member) => {
      const current = stat(member.pid);
      return !current || current.start !== member.start || ["Z", "X"].includes(current.state);
    };
    let instance: Awaited<ReturnType<typeof driver.create>> | undefined;
    let recorder: ReturnType<typeof recordEvents> | undefined;
    try {
      instance = await driver.create({ instanceId: "caged-pool", displayName: "Caged Pool Test", environment: {}, enabled: true, config: { cli: process.execPath, fullAuto: false } });
      recorder = recordEvents(instance.adapter);
      let previousEngine: Member | undefined, previousMcp: Member | undefined;
      for (const turn of [1, 2, 3]) {
        if (turn > 1) unlinkSync(readyGate);
        if (turn === 3) writeFileSync(nestedGate, "start");
        const { turnId } = await instance.adapter.sendTurn({
          threadId: "t-caged-pool", text: `turn ${turn}`, cwd: work,
          ...(turn > 1 ? { resumeCursor: "fake-acp-session" } : {}),
          // Rotate the integration contract on each single-use mounted turn.
          integrations: { agents: { command: process.execPath, args: [mcpScript], env: { MURAGE_FIXTURE_TURN: String(turn) } } },
        });
        const mcpLaunches = 2 * turn - 1; // cold session/load starts and replaces its fixture MCP child
        await expect.poll(() => lines(mcpLog).length >= mcpLaunches || recorder!.events.some(event => event.type === "turn.completed" && event.turnId === turnId), { timeout: 10_000 }).toBe(true);
        const wrapper = wrappers[turn - 1];
        if (turn === 1 && wrapper && hostPowerRefused(wrapper) && USERNS_EPERM.test(stderr[0])) {
          console.warn("real-cage mounted ACP skipped: kernel denies this user's user namespace");
          context.skip(); return;
        }
        expect(wrappers).toHaveLength(turn); // every mounted generation acquires a fresh wrapper
        // The block, with the adapter's one power session (drivers/acp/core.ts powerSession; procs.ts engineJob) on every spawn.
        const engineSpawns = spawnSpy.mock.calls.filter(args => args[1][0] === fakeCli);
        for (const args of engineSpawns) expect(args[3]).toEqual({ hostPower: true, powerSession: expect.any(Object) });
        expect(new Set(engineSpawns.map(args => (args[3] as { powerSession?: object } | undefined)?.powerSession)).size).toBe(1);
        expect(hostPowerRefused(wrapper), stderr[turn - 1]).toBe(false);
        expect(lines(mcpLog), JSON.stringify({ stderr, info, events: recorder.events, exitCode: wrapper.exitCode, signalCode: wrapper.signalCode, gap: hostPowerGap() })).toHaveLength(mcpLaunches);
        expect(readFileSync(`/proc/${wrapper.pid}/cmdline`, "utf8").split("\0")[0]).toBe(realpathSync(join(cage, "bwrap")));
        const currentEngine = stat(engineProcessPid(wrapper)!);
        expect(currentEngine).not.toBeNull();
        expect(currentEngine!.pid).not.toBe(wrapper.pid);
        const engine = currentEngine!;
        if (previousEngine) {
          expect(engine.pid).not.toBe(previousEngine.pid);
          expect(gone(previousEngine)).toBe(true);
          expect(wrapper).not.toBe(wrappers[turn - 2]);
        }
        expect(memberFor(wrapper, Number(lines(spawnLog).at(-1)))).toMatchObject({ pid: engine.pid, start: engine.start });
        const mcpNamespacePid = Number(lines(mcpLog).at(-1));
        await expect.poll(() => memberFor(wrapper, mcpNamespacePid), { timeout: 5_000 }).toBeDefined();
        const shim = memberFor(wrapper, mcpNamespacePid)!;
        expect(shim.ppid).toBe(engine.pid);
        expect(shim.ppid).not.toBe(wrapper.pid);
        const shimScript = fileURLToPath(new URL("./drivers/cli-mount-shim.ts", import.meta.url));
        expect(readFileSync(`/proc/${shim.pid}/cmdline`, "utf8").replace(/\0/g, " ").trim()).toBe(`${process.execPath} ${shimScript} --server agents`);
        // A mounted integration runs in its own cage, behind the native shim.
        expect(mountWrappers).toHaveLength(turn);
        const mountWrapper = mountWrappers[turn - 1];
        expect(hostPowerRefused(mountWrapper)).toBe(false);
        expect(readFileSync(`/proc/${mountWrapper.pid}/cmdline`, "utf8").split("\0")[0]).toBe(realpathSync(join(cage, "bwrap")));
        for (const args of spawnSpy.mock.calls.filter(args => args[1][0] === mcpScript)) expect(args[3]).toEqual({ hostPower: true });
        const mcp = stat(engineProcessPid(mountWrapper)!)!;
        expect(mcp).not.toBeNull();
        expect(mcp.pid).not.toBe(engine.pid);
        expect(mcp.pid).not.toBe(mountWrapper.pid);
        snapshot(mountWrapper.pid!);
        expect(readFileSync(`/proc/${mcp.pid}/cmdline`, "utf8").replace(/\0/g, " ").trim()).toBe(`${process.execPath} ${mcpScript}`);
        if (previousMcp) {
          expect(mcp.pid).not.toBe(previousMcp.pid);
          await expect.poll(() => gone(previousMcp!), { timeout: 5_000 }).toBe(true);
        }
        if (turn === 3) {
          await expect.poll(() => lines(nestedPid).length, { timeout: 5_000 }).toBe(1);
          const nestedMember = () => memberFor(mountWrapper, (JSON.parse(lines(nestedPid)[0]) as { pid: number }).pid);
          await expect.poll(nestedMember, { timeout: 5_000 }).toBeDefined();
          const nested = nestedMember()!;
          expect(nested).toBeDefined();
          expect(nested.ppid).toBe(mcp.pid);
          expect(nested.ppid).not.toBe(engine.pid);
          // Both argv strings match the handed server exactly. Only parentage disqualifies the nested child.
          for (const member of [mcp, nested]) expect(readFileSync(`/proc/${member.pid}/cmdline`, "utf8").replace(/\0/g, " ").trim()).toBe(`${process.execPath} ${mcpScript}`);
        }
        writeFileSync(readyGate, "ready");
        expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true, stopReason: null });
        expect(calls("session/prompt")).toHaveLength(turn);
        await expect(instance.adapter.awaitTurnTeardown!("t-caged-pool", turnId)).resolves.toEqual({ closeConfirmed: true });
        expect(wrappers).toHaveLength(turn);
        expect(lines(spawnLog)).toHaveLength(turn); // namespace PID 2 may repeat; count actual launches
        expect(calls("initialize")).toHaveLength(turn);
        expect(calls("authenticate")).toHaveLength(turn);
        expect(calls("session/new")).toHaveLength(1);
        expect(calls("session/load")).toHaveLength(turn - 1);
        if (turn === 2) expect(calls("session/load")[0]).toMatchObject({ noReplay: true });
        expect(info.some(line => /reason=(pre-prompt-leftover|post-turn-descendant)/.test(line))).toBe(false);
        expect(warmPool.idleCount()).toBe(0);
        expect(await awaitCliTreeStopped(wrapper)).toBe(true);
        expect(await awaitCliTreeStopped(mountWrapper)).toBe(true);
        expect(gone(engine)).toBe(true);
        expect(gone(mcp)).toBe(true);
        // Even the matching-argv grandchild is never retained as a trusted idle server.
        expect([...observed.values()].every(gone)).toBe(true);
        previousEngine = engine;
        previousMcp = mcp;
      }
    } finally {
      try { await instance?.dispose(); }
      finally {
        try {
          const stopped = await Promise.all([...wrappers, ...mountWrappers].map(wrapper => forceCliTreeStopped(wrapper)));
          expect(stopped.every(Boolean)).toBe(true);
          expect([...observed.values()].every(gone)).toBe(true);
        } finally {
          recorder?.stop();
          resetAcpMcpReadinessForTests();
          spawnSpy.mockRestore(); infoSpy.mockRestore(); vi.unstubAllEnvs();
        }
      }
    }
    } finally { for (const { file, mode } of modes) chmodSync(file, mode); }
  }, 90_000);

  // MAIN RULING 1115-ACP-MOUNTED-SINGLEUSE
  it("reuses one caged ACP wrapper across three non-mounted turns with no integrations", async (context) => {
    if (!shipped || root) {
      console.info(`real-cage non-mounted ACP skipped: ${!shipped ? "shipped Linux cage is absent" : "host-power refuses a root test process"}`);
      context.skip(); return;
    }
    await startHostPowerStub();
    const installed = realpathSync(cage);
    const modes = ["bwrap", "murage-power.bpf", "manifest.json"].map(name => {
      const file = join(installed, name);
      return { file, name, mode: statSync(file).mode & 0o777 };
    });
    try {
      for (const { file, name } of modes) chmodSync(file, name === "bwrap" ? 0o555 : 0o444);
      Object.assign(hostPowerDeps, { helperDir: () => installed });
      const [{ ensureDirs }, { createAcpDriver, resetAcpMcpReadinessForTests }, { recordAdmittedEvents: recordEvents }, { warmPool }, procs] = await Promise.all([
        import("./config.ts"), import("./drivers/acp/core.ts"), import("./testing/admitted-events.ts"), import("./drivers/warm-pool.ts"), import("./procs.ts"),
      ]);
      ensureDirs();
      const work = scratch("murage-caged-acp-unmounted-");
      const fakeCli = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));
      const spawnLog = join(work, "spawns.log"), rpcLog = join(work, "rpc.log"), gate = join(work, "release-prompt");
      for (const [name, value] of Object.entries({
        MURAGE_ACP_POOL: "1", MURAGE_ACP_CROSS_THREAD_SPARE: "0",
        FAKE_ACP_SPAWN_LOG: spawnLog, FAKE_ACP_RPC_LOG: rpcLog,
        FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: gate,
      })) vi.stubEnv(name, value);
      const driver = createAcpDriver({
        driverKind: "cagedPoolTest", displayName: "Caged Pool Test",
        models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
        defaultCli: process.execPath, nativeSource: "caged-pool.acp", loginNote: "never reached",
        spawnArgs: () => [fakeCli], pickAuthMethod: methods => methods[0]?.id ?? null,
        authFailure: "continue", isAuthenticated: () => true,
        mcpReadyNotification: "_fuigo/mcp_initialized", pooledSessions: true, fluxReach: () => "elsewhere" as const,
      });
      const wrappers: Array<ReturnType<typeof spawnCli>> = [];
      const stderr: string[] = [], info: string[] = [];
      const realSpawn = procs.spawnCli;
      const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
        const child = realSpawn(...args);
        if (args[0] === process.execPath && args[1][0] === fakeCli) {
          const index = wrappers.push(child) - 1;
          stderr[index] = "";
          child.stderr.on("data", bytes => { stderr[index] += String(bytes); });
        }
        return child;
      });
      const infoSpy = vi.spyOn(console, "info").mockImplementation((...args) => { info.push(args.map(String).join(" ")); });
      const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
      const calls = (method: string) => lines(rpcLog).map(line => JSON.parse(line) as { pid: number; method: string; noReplay?: true }).filter(row => row.method === method);
      const stat = (pid: number) => {
        try {
          const text = readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
          return { pid, start: fields[19], state: fields[0] };
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
          throw error;
        }
      };
      type Member = NonNullable<ReturnType<typeof stat>>;
      const observed = new Map<number, Member>();
      const snapshot = (pid: number): void => {
        const children = new Set(readdirSync(`/proc/${pid}/task`).flatMap(task =>
          readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)));
        for (const pid of children) {
          const member = stat(pid);
          if (member) { observed.set(pid, member); snapshot(pid); }
        }
      };
      const gone = (member: Member) => {
        const current = stat(member.pid);
        return !current || current.start !== member.start || ["Z", "X"].includes(current.state);
      };
      let instance: Awaited<ReturnType<typeof driver.create>> | undefined;
      let recorder: ReturnType<typeof recordEvents> | undefined;
      try {
        instance = await driver.create({ instanceId: "caged-unmounted-pool", displayName: "Caged Pool Test", environment: {}, enabled: true, config: { cli: process.execPath, fullAuto: false } });
        recorder = recordEvents(instance.adapter);
        let engine: Member | undefined;
        for (const turn of [1, 2, 3]) {
          if (turn > 1) unlinkSync(gate);
          // No integrations: this is the poolable control. All three turns
          // continue the same live native session without re-establishing it.
          const input = { threadId: "t-caged-unmounted-pool", text: `turn ${turn}`, cwd: work,
            ...(turn > 1 ? { resumeCursor: "fake-acp-session" } : {}) };
          expect("integrations" in input).toBe(false);
          const { turnId } = await instance.adapter.sendTurn(input);
          await expect.poll(() => calls("session/prompt").length >= turn || recorder!.events.some(event => event.type === "turn.completed" && event.turnId === turnId), { timeout: 10_000 }).toBe(true);
          const wrapper = wrappers[0];
          if (turn === 1 && wrapper && hostPowerRefused(wrapper) && USERNS_EPERM.test(stderr[0])) {
            console.warn("real-cage non-mounted ACP skipped: kernel denies this user's user namespace");
            context.skip(); return;
          }
          expect(wrappers).toHaveLength(1);
          expect(spawnSpy.mock.calls.find(args => args[1][0] === fakeCli)?.[3]).toEqual({ hostPower: true, powerSession: expect.any(Object) });
          expect(hostPowerRefused(wrapper), stderr[0]).toBe(false);
          expect(readFileSync(`/proc/${wrapper.pid}/cmdline`, "utf8").split("\0")[0]).toBe(realpathSync(join(cage, "bwrap")));
          const current = stat(engineProcessPid(wrapper)!);
          expect(current).not.toBeNull();
          expect(current!.pid).not.toBe(wrapper.pid);
          engine ??= current!;
          expect(current).toMatchObject({ pid: engine.pid, start: engine.start });
          snapshot(wrapper.pid!);
          expect(observed.get(engine.pid)).toMatchObject({ pid: engine.pid, start: engine.start });
          writeFileSync(gate, "ready");
          expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true, stopReason: null });
          await expect(instance.adapter.awaitTurnTeardown!(input.threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
          expect(warmPool.idleCount()).toBe(1);
          expect(wrappers).toHaveLength(1);
          expect(engineProcessPid(wrapper)).toBe(engine.pid);
          expect(gone(engine)).toBe(false);
          expect(lines(spawnLog)).toHaveLength(1);
          expect(calls("initialize")).toHaveLength(1);
          expect(calls("authenticate")).toHaveLength(1);
          expect(calls("session/new")).toHaveLength(1);
          expect(calls("session/load")).toHaveLength(0);
          expect(calls("session/prompt")).toHaveLength(turn);
          expect(info.some(line => /reason=(pre-prompt-leftover|post-turn-descendant)/.test(line))).toBe(false);
        }
      } finally {
        try { await instance?.dispose(); }
        finally {
          try {
            expect((await Promise.all(wrappers.map(wrapper => forceCliTreeStopped(wrapper)))).every(Boolean)).toBe(true);
            expect([...observed.values()].every(gone)).toBe(true);
            expect(warmPool.idleCount()).toBe(0);
          } finally {
            recorder?.stop(); resetAcpMcpReadinessForTests();
            spawnSpy.mockRestore(); infoSpy.mockRestore(); vi.unstubAllEnvs();
          }
        }
      }
    } finally { for (const { file, mode } of modes) chmodSync(file, mode); }
  }, 90_000);

  it.skipIf(!required && (!shipped || root))("reads its cwd, opens the minimal /dev, runs a redirection and node, receives the turn env, and cannot reach the system bus", async (context) => {
    await startHostPowerStub();
    // Keep the executable at the path covered by CI's AppArmor userns profile. Only the writable seam is replaced;
    // the real host architecture, manifest, executable bytes and production filter pin are checked normally.
    Object.assign(hostPowerDeps, { helperDir: () => realpathSync(cage), writable: () => false });
    const work = scratch();
    writeFileSync(join(work, "f.txt"), "hello");
    const script = [
      "cat f.txt >/dev/null", "echo ok >/dev/null",
      "for n in null zero full random urandom tty ptmx pts; do [ -e /dev/$n ] || exit 11; done",
      "{ [ ! -e /dev/mem ] || exit 12; }",
      '{ [ "$MURAGE_POWER_TURN_VALUE" = "turn value 1" ] || exit 15; }',
      `"${process.execPath}" -e "process.stdout.write('x')"`,
      // the system bus path, when the host has one, is the stub inside: the connection is closed at once
      `{ [ ! -S /run/dbus/system_bus_socket ] || "${process.execPath}" -e "const s=require('net').createConnection('/run/dbus/system_bus_socket');s.on('data',()=>process.exit(13));s.on('error',()=>process.exit(0));s.on('close',()=>process.exit(0));setTimeout(()=>process.exit(14),3000)"; }`,
    ].join(" && ");
    const child = spawnCli("/bin/sh", ["-c", script], { cwd: work, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: "1", MURAGE_POWER_TURN_VALUE: "turn value 1" } }, { hostPower: true });
    const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      let out = "", err = "";
      child.on("error", () => {});
      child.stdout.on("data", (c) => { out += c; }); child.stderr.on("data", (c) => { err += c; });
      child.on("close", (code) => resolve({ code, out, err }));
    });
    // Required CI treats every refusal as a failure; other hosts may lack user namespace permission.
    if (!required && hostPowerRefused(child) && child.pid !== undefined && USERNS_EPERM.test(result.err)) { context.skip(); return; }
    expect({ refused: hostPowerRefused(child), err: result.err }).toEqual({ refused: false, err: "" });
    expect(result.code).toBe(0);
    expect(result.out).toBe("x");
  });

  it.skipIf(!required && (!shipped || root))("the real bwrap: an engine that cannot be exec'd reads as the refusal; one that ran and failed does not", async (context) => {
    await startHostPowerStub();
    // Keep the executable at the path covered by CI's AppArmor userns profile. Only the writable seam is replaced;
    // the real host architecture, manifest, executable bytes and production filter pin are checked normally.
    Object.assign(hostPowerDeps, { helperDir: () => realpathSync(cage), writable: () => false });
    const run = (command: string, args: string[]) => {
      const child = spawnCli(command, args, { cwd: scratch(), stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } }, { hostPower: true });
      return new Promise<{ child: typeof child; code: number | null; err: string; errors: string[] }>((resolve) => {
        let err = "";
        const errors: string[] = [];
        child.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? ""); });
        child.stdout.on("data", () => {}); child.stderr.on("data", (c) => { err += c; });
        child.on("close", (code) => resolve({ child, code, err, errors }));
        try { child.stdin.end(); } catch { /* closed */ }
      });
    };
    const ran = await run("/bin/sh", ["-c", "exit 3"]);
    if (!required && hostPowerRefused(ran.child) && USERNS_EPERM.test(ran.err)) { context.skip(); return; }
    expect({ code: ran.code, refused: hostPowerRefused(ran.child), err: ran.err }).toEqual({ code: 3, refused: false, err: "" });
    // 4da61ffa45 resolves absent executables before planning the cage.
    const missing = await run("/nonexistent/murage-engine", []);
    expect({ pid: missing.child.pid, code: missing.code, err: missing.err, errors: missing.errors,
      missing: engineExecutableMissing(missing.child), refused: hostPowerRefused(missing.child) })
      .toEqual({ pid: undefined, code: -2, err: "", errors: ["ENOENT"], missing: true, refused: false });
    // An executable can pass that presence check yet fail exec inside bwrap:
    // its shebang interpreter does not exist. Keep the real negative-exec proof.
    const broken = join(scratch(), "broken-engine");
    writeFileSync(broken, "#!/nonexistent/murage-interpreter\n");
    chmodSync(broken, 0o755);
    const failed = await run(broken, []);
    expect(failed.err.startsWith(`bwrap: execvp ${broken}:`)).toBe(true);
    expect(engineExecutableMissing(failed.child)).toBe(false);
    expect(hostPowerRefused(failed.child)).toBe(true);
  });
});

// A long TMPDIR (a developer's TMPDIR under $HOME/.cache, a deep CI checkout) puts $TMPDIR/murage-power-XXXXXX/bus.sock past the
// 108-byte socket limit. The stub then goes to the runtime folder or /tmp, and only when nothing fits is the turn refused, with a
// sentence that names the fix.
describe("the stub socket under a long TMPDIR", () => {
  const long = "/" + "deep-temp-folder/".repeat(7) + "tmp";
  it("uses the temp folder when the socket path fits there", () => {
    Object.assign(hostPowerDeps, { tmpdir: () => "/tmp", runtimeDir: () => undefined });
    expect(hostPowerStubBase()).toBe("/tmp");
  });
  it("falls back to the runtime folder, then /tmp, when the temp folder path is too long", () => {
    Object.assign(hostPowerDeps, { tmpdir: () => long, runtimeDir: () => "/run/user/1000" });
    expect(hostPowerStubBase()).toBe("/run/user/1000");
    // "/tmp" fits as written, so it is returned without being resolved (and without needing to exist, as on Windows).
    Object.assign(hostPowerDeps, { tmpdir: () => long, runtimeDir: () => long, fallbackTmp: () => "/tmp" });
    expect(hostPowerStubBase()).toBe("/tmp");
  });
  it.skipIf(process.platform !== "linux")("binds the stub from a long TMPDIR, and refuses with the TMPDIR sentence when nothing fits", async () => {
    await stopHostPowerStubForTests();
    Object.assign(hostPowerDeps, { tmpdir: () => long, runtimeDir: () => undefined });
    const bound = await startHostPowerStub();
    expect(bound).not.toBeNull();
    expect(Buffer.byteLength(bound!)).toBeLessThanOrEqual(107);
    expect(hostPowerMessage()).toBe(HOST_POWER_MESSAGE);
    await stopHostPowerStubForTests();
    const tooLong = "/" + "x".repeat(120);
    Object.assign(hostPowerDeps, { tmpdir: () => tooLong, runtimeDir: () => tooLong, fallbackTmp: () => tooLong });
    expect(await startHostPowerStub()).toBeNull();
    expect(hostPowerDeps.stubSocket()).toBeNull();
    expect(hostPowerMessage()).toBe(HOST_POWER_MESSAGE_LONG_TMPDIR);
    expect(HOST_POWER_MESSAGE_LONG_TMPDIR).not.toMatch(/\u2014|safe/i);
    await stopHostPowerStubForTests();
  });
});

// 1.0.9 (House rules v2, rules 1 and 8): a computer that cannot give an engine the block is an environment gap, and the turn runs
// on the harness. Reproduced on stock Ubuntu 24.04 with the 1.0.8 AppImage: "bwrap: setting up uid map: Permission denied".
describe("environment gap: the turn runs without the block (1.0.9)", () => {
  const UID_MAP = "bwrap: setting up uid map: Permission denied";
  const linux = (dir: string | null, euid = 1000) => Object.assign(hostPowerDeps, {
    platform: () => "linux" as const, geteuid: () => euid, getegid: () => 1000, helperDir: () => dir, writable: () => false,
  });
  const collect = (child: ReturnType<typeof spawnCli>) => new Promise<{ errors: NodeJS.ErrnoException[]; code: number | null; out: string }>((resolve) => {
    const errors: NodeJS.ErrnoException[] = [];
    let out = "", done = false;
    const end = (code: number | null) => { if (!done) { done = true; resolve({ errors, code, out }); } };
    child.on("error", (error) => { errors.push(error); if (child.pid === undefined) setTimeout(() => end(null), 200); });
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => end(code));
    try { child.stdin.end(); } catch { /* a refused launch's stand-in pipe */ }
  });
  const denying = (line: string) => fakeCage(`echo "${line}" >&2; exit 1`);

  it("names each environment class from the kernel and container facts; the label never decides what runs", () => {
    const read = (values: Record<string, string>) => (file: string) => values[file] ?? null;
    const none = () => false;
    expect(usernsGapCause(read({}), (file) => file === "/.dockerenv")).toBe("container");
    expect(usernsGapCause(read({}), (file) => file === "/run/.containerenv")).toBe("container");
    expect(usernsGapCause(read({ "/proc/1/cgroup": "0::/system.slice/docker-1234.scope" }), none)).toBe("container");
    expect(usernsGapCause(read({ "/proc/sys/kernel/unprivileged_userns_clone": "0" }), none)).toBe("userns-off");
    expect(usernsGapCause(read({ "/proc/sys/user/max_user_namespaces": "0" }), none)).toBe("userns-off");
    expect(usernsGapCause(read({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1" }), none)).toBe("userns-restricted");
    expect(usernsGapCause(read({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "0" }), none)).toBe("userns-denied");
  });

  it("reads bwrap's own namespace refusals, and nothing else, as the environment", () => {
    for (const line of [UID_MAP, "bwrap: setting up uid map: Operation not permitted", "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces",
      "bwrap: Creating new namespace failed: Operation not permitted",
      "bwrap: Creating new namespace failed, likely because the kernel does not support user namespaces.  bwrap must be installed setuid on such systems.", "bwrap: unshare user ns: Permission denied", `${UID_MAP}\nmore`]) expect(usernsDenied(line), line).toBe(true);
    for (const line of ["", "bwrap: execvp true: No such file or directory", "/opt/cage/bwrap: /lib/libc.so.6: version `GLIBC_2.38' not found", "engine: setting up uid map: Permission denied", `prefix ${UID_MAP}`,
      // bwrap prints a chdir failure's path unescaped: a turn-chosen cwd can put the words on a later line, never the first.
      `bwrap: Can't chdir to /work/x\n${UID_MAP}`, `${UID_MAP} and more`]) expect(usernsDenied(line), line).toBe(false);
    // ENOSPC is the environment only with user namespaces off (max 0); otherwise it is a used-up count any process could cause.
    for (const line of ["bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)", "bwrap: Creating new namespace failed: No space left on device"]) {
      expect(usernsDenied(line, (file) => (file === "/proc/sys/user/max_user_namespaces" ? "0" : null)), line).toBe(true);
      expect(usernsDenied(line, (file) => (file === "/proc/sys/user/max_user_namespaces" ? "62126" : null)), line).toBe(false);
      expect(usernsDenied(line, () => null), line).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")("root: probed and wrapped like any server; a root container the probe finds refused is a gap; root never excuses tampering", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    linux(fakeCage("exit 0"), 0);
    hostPowerDeps.othersMayWrite = () => false;
    await startHostPowerStub();
    expect(await probeHostPowerEnvironment()).toBeNull();
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("bwrap");
    resetHostPowerGapForTests();
    const dir = denying("bwrap: Creating new namespace failed: Operation not permitted");
    linux(dir, 0);
    hostPowerDeps.othersMayWrite = () => false;
    expect(await probeHostPowerEnvironment()).toMatchObject({ detail: "bwrap: Creating new namespace failed: Operation not permitted" });
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("unwrapped");
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith("[host-power] this computer cannot apply the power block"))).toHaveLength(1);
    // A helper root does not own alone is refused, gap or not, and is not probed.
    hostPowerDeps.othersMayWrite = (file) => file === join(dir, "bwrap");
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `${join(dir, "bwrap")} is writable by a user other than root` });
    resetHostPowerGapForTests();
    const run = vi.fn(realProbeDeps.run);
    hostPowerProbeDeps.run = run;
    expect(await probeHostPowerEnvironment()).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("AppArmor-restricted, container and userns-off refusals of the verified bwrap: the probe finds the gap and the plan is unwrapped", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const line of [UID_MAP, "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces", "bwrap: Creating new namespace failed, likely because the kernel does not support user namespaces.  bwrap must be installed setuid on such systems."]) {
      resetHostPowerGapForTests();
      const dir = denying(line);
      linux(dir);
      const seen: string[][] = [];
      hostPowerProbeDeps.run = async (command, args) => { seen.push([command, ...args]); return realProbeDeps.run(command, args); };
      const gap = await probeHostPowerEnvironment();
      expect(gap?.detail).toBe(line);
      expect(["container", "userns-off", "userns-restricted", "userns-denied"]).toContain(gap?.cause);
      // The probe ran the verified helper with the block's namespaces and nothing else.
      expect(seen).toEqual([[join(dir, "bwrap"), ...probeOptions(1000, 1000)]]);
      expect(probeOptions(1000, 1000).slice(0, 10)).toEqual(["--unshare-user", "--uid", "1000", "--gid", "1000", "--unshare-pid", "--cap-drop", "ALL", "--die-with-parent", "--new-session"]);
      expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "unwrapped", reason: line });
    }
  });

  it.skipIf(process.platform === "win32")("a bwrap that makes its namespaces is no gap; a startup probe failing with words never seen before, or timing out, is a gap and the turn runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await startHostPowerStub();
    linux(fakeCage("exit 0"));
    expect(await probeHostPowerEnvironment()).toBeNull();
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("bwrap");
    for (const line of ["bwrap: execvp true: No such file or directory", "bwrap: some wording no Murage build has seen", "/opt/cage/bwrap: /lib/libc.so.6: version GLIBC_2.38 not found"]) {
      resetHostPowerGapForTests();
      linux(denying(line));
      expect(await probeHostPowerEnvironment()).toEqual({ cause: "probe-failed", detail: line });
      expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "unwrapped", reason: line });
    }
    // The raw reason is in the app log.
    expect(warn.mock.calls.some(([said]) => String(said).startsWith("[host-power] the power-block probe failed:") && String(said).includes("GLIBC_2.38"))).toBe(true);
    resetHostPowerGapForTests();
    linux(fakeCage("exit 0"));
    hostPowerProbeDeps.run = async () => ({ code: null, stderr: "", timedOut: true });
    expect(await probeHostPowerEnvironment()).toEqual({ cause: "probe-failed", detail: "the probe did not finish within 5 s" });
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("unwrapped");
    // A startup probe that ends after a launch's bounded probe answered "the block starts here" (wrapped turns may be running and
    // could have shaped it) is judged strictly: unknown words or a kill leave the block on.
    for (const late of [{ code: 1, stderr: "bwrap: some wording no Murage build has seen" }, { code: null, stderr: "", timedOut: true }]) {
      resetHostPowerGapForTests();
      linux(fakeCage("exit 0"));
      let finish: (result: { code: number | null; stderr: string; timedOut?: boolean }) => void = () => {};
      hostPowerProbeDeps.run = () => new Promise((resolve) => { finish = resolve; });
      const startup = probeHostPowerEnvironment();
      expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("bwrap");
      finish(late);
      expect(await startup).toBeNull();
      expect(hostPowerGap()).toBeNull();
    }
  });

  it.skipIf(process.platform === "win32")("a re-probe a launch's refusal asked for (a turn may be running) still reads only bwrap's own namespace refusal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    linux(fakeCage("exit 0"));
    expect(await probeHostPowerEnvironment()).toBeNull();
    linux(denying("bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)"));
    expect(await reprobeHostPowerEnvironment()).toBeNull();
    linux(denying("bwrap: some wording no Murage build has seen"));
    expect(await reprobeHostPowerEnvironment()).toBeNull();
    expect(hostPowerGap()).toBeNull();
    linux(denying(UID_MAP));
    expect(await reprobeHostPowerEnvironment()).toMatchObject({ detail: UID_MAP });
  });

  it.skipIf(process.platform === "win32")("tampering is never a gap: a writable or swapped helper is not probed and stays refused even when a gap is known", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = vi.fn(realProbeDeps.run);
    hostPowerProbeDeps.run = run;
    const dir = denying(UID_MAP);
    linux(dir);
    hostPowerDeps.writable = (file) => file === join(dir, "bwrap");
    expect(await probeHostPowerEnvironment()).toBeNull();
    expect(run).not.toHaveBeenCalled();
    noteHostPowerGap("userns-restricted", UID_MAP);
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `${join(dir, "bwrap")} is writable by this user` });
    hostPowerDeps.writable = () => false;
    writeFileSync(join(dir, "murage-power.bpf"), Buffer.alloc(16));
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `${join(dir, "murage-power.bpf")} is not the pinned power filter` });
    writeFileSync(join(dir, "murage-power.bpf"), FAKE_BPF);
    writeFileSync(join(dir, "bwrap"), "#!/bin/sh\nexit 0\n");
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `${join(dir, "bwrap")} is not the shipped bwrap` });
    linux(null);
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).toBe("refuse");
    // With no probe answered, a helper that fails its checks is refused and not probed, whatever a probe would have said.
    resetHostPowerGapForTests();
    const runSync = vi.fn(() => ({ code: 1, stderr: "bwrap: some wording no Murage build has seen" }));
    hostPowerProbeDeps.runSync = runSync;
    const bad = denying("bwrap: some wording no Murage build has seen");
    linux(bad);
    hostPowerDeps.writable = (file) => file === join(bad, "bwrap");
    expect(planHostPower("/usr/bin/engine", [], {}, "/")).toEqual({ kind: "refuse", reason: `${join(bad, "bwrap")} is writable by this user` });
    hostPowerDeps.writable = () => false;
    writeFileSync(join(bad, "murage-power.bpf"), Buffer.alloc(16));
    // A swapped filter is not probed and never runs without the block (a wrapped launch hashes it through bwrap's fd: refused).
    expect(planHostPower("/usr/bin/engine", [], {}, "/").kind).not.toBe("unwrapped");
    expect(runSync).not.toHaveBeenCalled();
    expect(hostPowerGap()).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("spawnCli: with a gap the engine runs as an ordinary spawn (a pid, its own output, no EPOWER), the same for every wrapped engine", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await startHostPowerStub();
    linux(denying(UID_MAP));
    await probeHostPowerEnvironment();
    for (const job of [engineJob(), engineJob({ posixHostPower: true }), { hostPower: true } as const]) {
      const child = spawnCli("/bin/echo", ["engine ran"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, job);
      expect(child.pid).toBeGreaterThan(0);
      const result = await collect(child);
      expect(result.errors).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.out).toBe("engine ran\n");
      expect(hostPowerRefused(child)).toBe(false);
    }
  });

  it.skipIf(process.platform !== "linux")("a turn that starts while the startup probe is still out waits for a bounded probe and runs; it is never refused for a pending probe", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await startHostPowerStub();
    for (const line of [UID_MAP, "bwrap: some wording no Murage build has seen"]) {
      resetHostPowerGapForTests();
      linux(denying(line));
      // The startup probe has not answered (it never will here).
      hostPowerProbeDeps.run = () => new Promise(() => {});
      void probeHostPowerEnvironment();
      hostPowerProbeDeps.runSync = realProbeDeps.runSync;
      const child = spawnCli("/bin/echo", ["engine ran"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
      const result = await collect(child);
      expect(result.errors).toEqual([]);
      expect(result.out).toBe("engine ran\n");
      expect(hostPowerRefused(child)).toBe(false);
      expect(hostPowerGap()?.detail).toBe(line);
    }
    // A bounded probe that does not finish in time is "cannot start here": the turn runs.
    resetHostPowerGapForTests();
    linux(fakeCage("exit 0"));
    hostPowerProbeDeps.runSync = () => ({ code: null, stderr: "", timedOut: true });
    const late = spawnCli("/bin/echo", ["engine ran"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
    expect((await collect(late)).out).toBe("engine ran\n");
    expect(hostPowerRefused(late)).toBe(false);
    // A probe that answered "the block starts here" leaves the turn wrapped.
    resetHostPowerGapForTests();
    linux(fakeCage(`[ "$1" = "--unshare-user" ] && exit 0; ${STARTED()}`));
    hostPowerProbeDeps.runSync = realProbeDeps.runSync;
    expect(planHostPower("/bin/echo", [], {}, "/").kind).toBe("bwrap");
  });

  it.skipIf(process.platform !== "linux")("a turn cannot forge the gap: words a launch prints are checked by the probe, and a working bwrap keeps the block", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await startHostPowerStub();
    // The probe (its first option is --unshare-user) succeeds; a launch (bwrap --args) fails before exec, printing the denial
    // words as a crafted cwd could make it (first line, and a later line).
    for (const said of [UID_MAP, `bwrap: Can't chdir to /x\n${UID_MAP}`]) {
      resetHostPowerGapForTests();
      linux(fakeCage(`[ "$1" = "--unshare-user" ] && exit 0; ${said.split("\n").map((line) => `echo "${line}" >&2`).join("; ")}; exit 1`));
      const first = spawnCli("/bin/echo", ["engine ran"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true });
      expect((await collect(first)).out).toBe("");
      expect(hostPowerRefused(first)).toBe(true);
      expect(await probeHostPowerEnvironment()).toBeNull();
      expect(hostPowerGap()).toBeNull();
      expect(planHostPower("/bin/echo", [], {}, "/").kind).toBe("bwrap");
    }
  });

  it("the owner line: once, never without a gap, owed again if it did not reach the thread, not again after a restart; plain copy", () => {
    const marker = join(scratch(), "power-guard-notice.json");
    expect(hostPowerGapNoticeDue(marker)).toBe(false);
    noteHostPowerGap("userns-restricted", UID_MAP);
    expect(hostPowerGapNoticeDue(marker)).toBe(true);
    // Not marked (the append failed): still owed.
    expect(hostPowerGapNoticeDue(marker)).toBe(true);
    markHostPowerGapNoticeShown(marker);
    expect(hostPowerGapNoticeDue(marker)).toBe(false);
    expect(existsSync(marker)).toBe(true);
    resetHostPowerGapForTests();
    noteHostPowerGap("userns-restricted", UID_MAP);
    expect(hostPowerGapNoticeDue(marker)).toBe(false);
    expect(HOST_POWER_GAP_NOTICE).toBe("On this computer your bots are protected by their access level, and Murage checks their commands before they run.");
    expect(HOST_POWER_GAP_NOTICE).not.toMatch(/—|–|sandbox|cage|bwrap|namespace|AppArmor|could not|cannot|can't|unable|fail|refus|reinstall|unsafe|risk/i);
    expect(HOST_POWER_GAP_NOTICE.split("\n")).toHaveLength(1);
  });

  it("the drivers the block does not wrap are exactly the ones that pass posixHostPower false", () => {
    expect([...HOST_POWER_UNWRAPPED_DRIVERS].sort()).toEqual(["claudeAgent", "codex", "fuigoAgent"]);
    expect(source("drivers/claude.ts")).toContain("engineJob({ posixHostPower: false");
    expect(source("drivers/codex.ts")).toContain("engineJob({ posixHostPower: false");
    expect(source("drivers/acp/core.ts")).toContain('{ posixHostPower: support.driverKind !== "fuigoAgent",');
    expect(source("index.ts")).toContain("!HOST_POWER_UNWRAPPED_DRIVERS.has(instance.driverKind) && hostPowerGapNoticeDue(");
  });

  it("draft-only bots keep their promise: every wrapped engine is refused with a next step before any spawn", () => {
    for (const driverKind of ["kimiAgent", "grokAgent", "antigravityAgent", "piAgent", "hermesAgent", "clineAgent", "qwenAgent", "droidAgent", "cursorAgent", "opencodeGo", "boxAgent", "fuigoAgent", "codex"]) {
      expect(draftOnlyQualifies({ driverKind }), driverKind).toEqual({ ok: false, line: DRAFT_ONLY_ENGINE_LINE });
    }
    expect(DRAFT_ONLY_ENGINE_LINE).toMatch(/Choose one of those in this bot's settings/);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();


it("SAC explains the Windows component block in the refused turn card without reinstall advice", async () => {
  resetShutdownDropForTests();
  addonState.addon = null; addonState.blocked = true;
  try {
    const child = asPlatform("win32", () => spawnCli(process.execPath, ["-e", ""], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] }, { hostPower: true }));
    expect(child.pid).toBeUndefined();
    const errors: NodeJS.ErrnoException[] = [];
    child.on("error", error => errors.push(error));
    await new Promise(resolve => child.on("close", resolve));
    const message = "Windows blocked a Murage component, so this turn was not started. Update Murage to the fixed version, then try again.";
    expect(errors.map(error => [error.code, error.message])).toEqual([[HOST_POWER_CODE, message]]);
    expect(asPlatform("win32", () => hostPowerMessage())).toBe(message);
    expect(hostPowerRefused(child)).toBe(true);
  } finally { addonState.addon = undefined; addonState.blocked = false; resetShutdownDropForTests(); }
});
