import { botFolderOrThrow } from "./bot-folder.ts";
import { atProcessExit } from "./process-exit.ts";
import { redactSecretsInText } from "./redact.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// S4 power (docs/designs/S4-POWER-STRUCTURAL-108.md, revision 4.1): the one block each desktop system applies to an engine spawn
// that section 2 wraps. Linux: the shipped bwrap with a user and pid namespace, the bus sockets covered by a stub that closes every
// connection, a fresh minimal /dev and the small power seccomp filter (section 4). macOS: `/usr/bin/sandbox-exec -p` with a fixed
// default-allow profile (section 5). Windows is the privilege removal on the server's own token (procs.ts, section 6), not here.
// This module plans the launch; procs.ts spawnCli runs it. It imports nothing of procs.ts and starts no process itself: the
// environment probe's bwrap run is the launcher procs.ts installs into hostPowerProbeDeps (Rule 74c, launch-no-tty guard).
import { createHash } from "node:crypto";
import { writeFileSync } from "./counted-fs.ts";
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_ROOT } from "./proxy-paths.ts";

/** The code on the pid-less child a refused wrapped launch returns (section 2). Not ECONTAIN, which stays the Windows job failure. */
export const HOST_POWER_CODE = "EPOWER";
/** Section 8 on Linux and macOS: Claude, Codex and Fuigo are not wrapped there (section 2), so switching to one of them is a next
 *  step that holds for every refusal cause (the cage not starting, a hash mismatch, an architecture with no filter pin). */
export const HOST_POWER_MESSAGE_LINUX_MAC = "Murage could not block shut down and restart for this engine, so this turn was not started. You can choose Claude, Codex or Fuigo as this bot's engine now, or update or reinstall Murage and try again.";
/** Section 8 on Windows: every engine is under the block there (section 6), so the next step is the addon that a current install
 *  brings back. */
export const HOST_POWER_MESSAGE_WINDOWS_BLOCKED = "Windows blocked a Murage component, so this turn was not started. Update Murage to the fixed version, then try again.";
export const HOST_POWER_MESSAGE_WINDOWS = "Murage could not block shut down and restart for this engine, so this turn was not started. Update or reinstall Murage, then try again.";
/** Linux: the stub socket could not be placed because every temp folder path is too long for a socket; the next step is a
 *  shorter TMPDIR, not another engine. */
export const HOST_POWER_MESSAGE_LONG_TMPDIR = "Murage could not block shut down and restart for this engine because its temp folder path is too long, so this turn was not started. Set TMPDIR to a shorter folder, such as /tmp, then restart Murage.";
/** Section 8: the owner-facing message for a wrapped turn that was not started because the block could not be applied. */
export const HOST_POWER_MESSAGE = process.platform === "win32" ? HOST_POWER_MESSAGE_WINDOWS : HOST_POWER_MESSAGE_LINUX_MAC;

/** Section 5: fixed version-1 SBPL, no path or turn string. Apple's WebKit macOS common.sb maps both
 * IOKIT_OPEN_SERVICE and IOKIT_OPEN_USER_CLIENT to iokit-open unless USE(SANDBOX_VERSION_3).
 * Naming the version-3 operations in a version-1 profile can refuse the entire launch on older macOS.
 * https://github.com/apple-oss-distributions/WebKit/blob/main/Source/WebKit/Shared/Sandbox/macOS/common.sb */
const SEATBELT_HEADER = `(version 1)
(allow default)
`;
/** The power block's rules, one per SBPL form. Each can be left out on its own when this macOS refuses to apply it
 *  (selectSeatbeltProfile); the text of the whole is what SEATBELT_POWER_PROFILE has always been. */
const SEATBELT_RULES: ReadonlyArray<{ name: string; text: string }> = [
  { name: "mach-lookup", text: `(deny mach-lookup
  (global-name "com.apple.logind")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.iokit.powerdxpc"))
` },
  { name: "iokit-open", text: `(deny iokit-open
  (iokit-registry-entry-class "IOPMrootDomain")
  (iokit-user-client-class "RootDomainUserClient"))
` },
  { name: "appleevent-send", text: `(deny appleevent-send
  (appleevent-destination "com.apple.loginwindow")
  (appleevent-destination "com.apple.systemevents")
  (appleevent-destination "com.apple.finder"))
` },
];
export const SEATBELT_POWER_PROFILE = SEATBELT_HEADER + SEATBELT_RULES.map((rule) => rule.text).join("");

/** No limits permits ordinary automation; only the power facilities remain denied. */
export const NO_LIMITS_SEATBELT_POWER_PROFILE = SEATBELT_HEADER + SEATBELT_RULES.filter((rule) => rule.name !== "appleevent-send").map((rule) => rule.text).join("");

/** Section 4: the bwrap process's own environment. The turn's reaches the engine through --clearenv and --setenv, which bwrap reads
 *  from its --args pipe (BWRAP_ARGS_FD), never from its argv: /proc/<pid>/cmdline is readable by every local user for the life of
 *  the turn, and the turn environment carries keys. */
export const BWRAP_ENVIRONMENT: Readonly<Record<string, string>> = Object.freeze({ PATH: "/usr/bin:/bin" });
/** Section 4: bwrap arguments (argv and the --args pipe together) over this many bytes are refused (no fallback lets the turn
 *  environment reach bwrap another way). */
export const BWRAP_ARGV_LIMIT_BYTES = 1024 * 1024;
/** bwrap 0.13.1 refuses more than 9000 arguments (MAX_ARGS, argv and --args counted together); a plan over it is refused here. */
export const BWRAP_MAX_ARGS = 9000;
/** The sha256 of the shipped murage-power.bpf per Node architecture, the pin in native/power-seccomp/POWER-BPF-HASHES.txt that
 *  scripts/build-murage-cage.mjs enforces. Linux x64 and arm64 are pinned; an architecture with no pin is refused. */
export const POWER_FILTER_SHA256: Readonly<Record<string, string>> = Object.freeze({
  x64: "72cf57db4cd8ff5ec32f5a477be727ac0cfa29d8a9b240515dc4fb2504aed4a6",
  arm64: "ed3bd9b4e5761211665c25c00153aaf1de2c21851a414c5e76ef689c7eb06c3a",
});
/** Section 4: the system bus paths the stub covers when they exist (the per-user ones are added from XDG_RUNTIME_DIR). */
export const SYSTEM_BUS_PATHS = ["/run/dbus/system_bus_socket", "/var/run/dbus/system_bus_socket", "/run/systemd/private"] as const;

/** The test override is for tests only: not in a packaged app, never outside a test process (the engine-exclusion rule). */
function testProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" && !env.MURAGE_PACKAGED && !env.MURAGE_RESOURCES_PATH && !env.OMB_RESOURCES_PATH;
}
/** server/testing/setup.ts sets this so the existing suite's fake engines keep running as before; the host-power tests clear it.
 *  It is a value in the test process's memory, not an environment variable, and is ignored outside a test process. */
export const HOST_POWER_TEST_UNWRAPPED = Symbol.for("murage.hostPower.testUnwrapped");

/** The seams the host-power tests replace. Production reads the real process and file system. */
export const hostPowerDeps = {
  platform: (): NodeJS.Platform => process.platform,
  arch: (): string => process.arch,
  geteuid: (): number => (typeof process.geteuid === "function" ? process.geteuid() : -1),
  getegid: (): number => (typeof process.getegid === "function" ? process.getegid() : -1),
  /** Whether this user can write the file: access(W_OK), so a read-only mount (an AppImage) and a root-owned install both read as
   *  not writable. The desktop server's real and effective ids are the same. */
  writable: (file: string): boolean => { try { accessSync(file, fsConstants.W_OK); return true; } catch { return false; } },
  /** A server running as root can write every file, so access(W_OK) says nothing there: the helper must be root's own and not
   *  writable by its group or anyone else. */
  othersMayWrite: (file: string): boolean => { try { const info = lstatSync(file); return info.uid !== 0 || (info.mode & 0o022) !== 0; } catch { return true; } },
  /** The folder that holds the shipped bwrap and murage-power.bpf, or null when this build has none. */
  helperDir: (): string | null => defaultHelperDir(),
  sandboxExec: "/usr/bin/sandbox-exec",
  /** The stub socket's path once it is bound (startHostPowerStub), else null. */
  stubSocket: (): string | null => stub.path,
  /** The temp folder the stub's own folder is made in (os.tmpdir(), which follows $TMPDIR). */
  tmpdir: (): string => tmpdir(),
  /** The per-user runtime folder, when the session has one. */
  runtimeDir: (): string | undefined => process.env.XDG_RUNTIME_DIR || undefined,
  /** The last place the stub's folder may go. */
  fallbackTmp: (): string => "/tmp",
  /** The pinned murage-power.bpf sha256 for this architecture, or null when it has none. */
  powerFilterSha256: (arch: string): string | null => POWER_FILTER_SHA256[arch] ?? null,
};

function defaultHelperDir(): string | null {
  const resources = process.env.MURAGE_RESOURCES_PATH ?? process.env.OMB_RESOURCES_PATH;
  const root = typeof SERVER_ROOT === "string" ? SERVER_ROOT : null;
  const candidates = [
    ...(resources ? [join(resources, "cage")] : []),
    ...(root ? [join(root, "..", "cage"), join(root, "..", "dist-native", "cage", `linux-${hostPowerDeps.arch()}`)] : []),
  ];
  return candidates.find((dir) => existsSync(join(dir, "bwrap"))) ?? null;
}

/** True when this test process asked for the existing suite's unwrapped launches (never in a packaged app). */
export function hostPowerTestUnwrapped(): boolean {
  return testProcess() && (globalThis as Record<symbol, unknown>)[HOST_POWER_TEST_UNWRAPPED] === true;
}

/** Whether spawnCli applies the desktop block to a spawn that carries `hostPower: true` on this system. */
export function hostPowerPlatform(): "linux" | "darwin" | null {
  const platform = hostPowerDeps.platform();
  return platform === "linux" || platform === "darwin" ? platform : null;
}

// ── The stub socket (section 4) ─────────────────────────────────────────────

const stub: { path: string | null; dir: string | null; server: Server | null; starting: Promise<string | null> | null; problem: string | null } = { path: null, dir: null, server: null, starting: null, problem: null };

const TMPDIR_TOO_LONG = "its temp folder path is too long for a socket; set TMPDIR to a shorter folder (such as /tmp) and restart Murage";
/** The owner-facing sentence for a refusal caused by the stub, when that cause has a next step of its own. */
export function hostPowerStubMessage(): string | null {
  return stub.problem === TMPDIR_TOO_LONG ? HOST_POWER_MESSAGE_LONG_TMPDIR : null;
}
/** A unix socket path holds at most 108 bytes on Linux (107 and the NUL). */
const SOCKET_PATH_MAX = 107;
/** Where the stub's folder goes: the temp folder when the socket path fits there, else the runtime folder, else /tmp. A long
 *  $TMPDIR (a developer's `TMPDIR=$HOME/.cache/...`, a deep CI checkout) would otherwise fail the bind and refuse every turn. */
export function hostPowerStubBase(): string | null {
  const fits = (base: string) => Buffer.byteLength(join(base, "murage-power-XXXXXX", "bus.sock")) <= SOCKET_PATH_MAX;
  const candidates = [hostPowerDeps.tmpdir(), hostPowerDeps.runtimeDir(), hostPowerDeps.fallbackTmp()].filter((dir): dir is string => Boolean(dir));
  for (const base of candidates) {
    if (fits(base)) return base;
    let real: string; try { real = realpathSync(base); } catch { continue; }
    if (fits(real)) return real;
  }
  return null;
}

/** At server startup (Linux): bind one unix socket in a 0700 directory that accepts only to close the connection. Every wrapped
 *  engine uses the same socket. Until it is bound (or when it cannot be), a wrapped Linux turn does not start. */
export function startHostPowerStub(): Promise<string | null> {
  if (stub.starting) return stub.starting;
  stub.starting = new Promise((resolve) => {
    let dir: string;
    const base = hostPowerStubBase();
    if (!base) {
      stub.problem = TMPDIR_TOO_LONG;
      console.warn(`[host-power] the bus stub could not be placed: ${stub.problem}`);
      resolve(null); return;
    }
    try { dir = mkdtempSync(join(base, "murage-power-")); } catch (error) {
      stub.problem = `its temp folder could not be made in ${base}`;
      console.warn(`[host-power] the bus stub folder could not be made: ${error instanceof Error ? error.message : String(error)}`);
      resolve(null); return;
    }
    // mkdtemp makes the folder 0700.
    const path = join(dir, "bus.sock");
    const server = createServer((socket) => { socket.on("error", () => {}); socket.destroy(); });
    server.on("error", (error) => {
      stub.problem = `its socket could not be opened (${error.message})`;
      console.warn(`[host-power] the bus stub could not be bound: ${error.message}`);
      try { server.close(); } catch { /* not listening */ }
      try { rmSync(dir!, { recursive: true, force: true }); } catch { /* best effort */ }
      resolve(null);
    });
    server.listen(path, () => {
      server.unref();
      stub.path = path; stub.dir = dir; stub.server = server; stub.problem = null;
      atProcessExit(() => { try { rmSync(dir!, { recursive: true, force: true }); } catch { /* best effort */ } });
      resolve(path);
    });
  });
  return stub.starting;
}

/** Tests: close the stub and forget it. */
export async function stopHostPowerStubForTests(): Promise<void> {
  const { server, dir } = stub;
  stub.path = null; stub.dir = null; stub.server = null; stub.starting = null; stub.problem = null;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dir) rmSync(dir, { recursive: true, force: true });
}

// ── The plan ───────────────────────────────────────────────────────────────

export type HostPowerPlan =
  | { kind: "refuse"; reason: string }
  /** This computer cannot give an engine the block (an environment gap, hostPowerGap): the engine runs as an unwrapped spawn,
   *  under the access level, the never-list and the command reader. Never for a helper that failed its checks (tampering). */
  | { kind: "unwrapped"; reason: string }
  | { kind: "seatbelt"; command: string; args: string[] }
  /** `args` is bwrap's visible argv (`--args <fd> -- <engine argv>`); `argsData` is every bwrap option, the turn environment's
   *  --setenv pairs among them, NUL-separated for the --args pipe. `bpfSha256` is the pin openPowerFilter checks. */
  | { kind: "bwrap"; command: string; args: string[]; argsData: Buffer; bpf: string; bpfSha256: string; env: Record<string, string> };

/** A shipped helper file: absolute, realpath'd, a regular file, not a symlink, not writable by this euid. Null when it is fine. */
function helperProblem(file: string): string | null {
  let info;
  try { info = lstatSync(file); } catch { return `${file} is missing`; }
  if (info.isSymbolicLink()) return `${file} is a symlink`;
  if (!info.isFile()) return `${file} is not a regular file`;
  let real: string;
  try { real = realpathSync(file); } catch { return `${file} could not be resolved`; }
  if (real !== file) return `${file} is not its real path`;
  if (hostPowerDeps.geteuid() === 0) { if (hostPowerDeps.othersMayWrite(file)) return `${file} is writable by a user other than root`; }
  else if (hostPowerDeps.writable(file)) return `${file} is writable by this user`;
  return null;
}

/** The shipped helper after its checks (section 4): bwrap and the filter present, real paths, not symlinks, not writable by this
 *  user, bwrap the binary the cage manifest names and the manifest naming this server's filter pin. A problem is tampering or a
 *  broken install, never the environment. */
function verifiedHelper(arch: string, bpfSha256: string): { helperDir: string; bwrap: string; bpf: string } | { problem: string } {
  const dir = hostPowerDeps.helperDir();
  if (!dir) return { problem: "the shipped bwrap is missing: run `pnpm build:murage-cage` (needs Docker and the Linux build tools)" };
  let helperDir: string;
  try { helperDir = realpathSync(dir); } catch { return { problem: `${dir} could not be resolved` }; }
  const bwrap = join(helperDir, "bwrap"), bpf = join(helperDir, "murage-power.bpf");
  for (const file of [bwrap, bpf]) { const problem = helperProblem(file); if (problem) return { problem }; }
  // The bytes: bwrap must be the binary the cage manifest names, and the manifest must name this server's filter pin (the filter's
  // own bytes are hashed through the fd bwrap is handed, openPowerFilter).
  const digests = cageDigests(helperDir, arch, bpfSha256);
  if ("problem" in digests) return { problem: digests.problem };
  if (fileSha256(bwrap, 64 * 1024 * 1024) !== digests.bwrap) return { problem: `${bwrap} is not the shipped bwrap` };
  return { helperDir, bwrap, bpf };
}
/** Before a run without the block is granted (root, or a gap): the filter's own bytes must be the pin too, so an install whose
 *  filter was swapped is refused with or without a gap (a wrapped launch hashes them through the fd bwrap is handed instead,
 *  openPowerFilter). */
function filterBytesProblem(bpf: string, bpfSha256: string): string | null {
  return fileSha256(bpf, 1024 * 1024) === bpfSha256 ? null : `${bpf} is not the pinned power filter`;
}

// ── The environment gap (1.0.9) ─────────────────────────────────────────────
// House rules v2, rules 1 and 8: a local check never leaves an owner unable to run their bots. Where this computer cannot give
// an engine the block (the verified bwrap may not create a user namespace: Ubuntu 23.10+ AppArmor restricting unprivileged user
// namespaces for an AppImage, a container's seccomp profile, a kernel with them turned off), a
// wrapped engine runs as an ordinary spawn under the access level, the never-list and the command reader. The cause is logged
// once and the owner is told once (HOST_POWER_GAP_NOTICE). A helper that fails its checks is never a gap.

export type HostPowerGapCause = "container" | "userns-off" | "userns-restricted" | "userns-denied" | "probe-failed";
export type HostPowerGap = { cause: HostPowerGapCause; detail: string };
/** The one owner-facing line, shown once (hostPowerGapNoticeDue). Says what protects the bots; no sandbox words. */
export const HOST_POWER_GAP_NOTICE = "On this computer your bots are protected by their access level, and Murage checks their commands before they run.";

/** The driver kinds whose spawns are not under the block on Linux and macOS (section 2, revision 4.1): they pass
 *  `posixHostPower: false` (claude.ts, codex.ts, acp/core.ts for fuigoAgent). Every other engine is wrapped. */
export const HOST_POWER_UNWRAPPED_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "fuigoAgent"]);

/** `answered`: a probe of the verified helper (startup's, or the bounded one a launch runs while startup's is still out) has
 *  finished, so a launch no longer waits for one. */
const gapState: { gap: HostPowerGap | null; probing: Promise<HostPowerGap | null> | null; answered: boolean } = { gap: null, probing: null, answered: false };

/** The environment gap this server found, or null when the block applies (or the probe has not answered yet). */
export function hostPowerGap(): HostPowerGap | null { return gapState.gap; }

/** H71 (Sean 10-28): the Diagnostics line "Extra protection on this computer" for Mac and Linux (Windows answers in procs.ts).
 *  Linux: a found gap is "not-available"; an answered probe with no gap is "on"; before that, "checking" while the verified helper
 *  passes its checks (so the line is never a guess) and "not-available" when it does not (its launches are refused). Mac: "on"
 *  when the system tool the profile needs is present, unless macOS rejected every rule set of the power profile in a probe. */
export function posixExtraProtection(): "on" | "not-available" | "checking" {
  const platform = hostPowerPlatform();
  if (platform === "darwin") {
    const rejectedAll = seatbeltVariants(SEATBELT_POWER_PROFILE).every((variant) => seatbeltProbed.get(variant.profile)?.ok === false);
    return existsSync(hostPowerDeps.sandboxExec) && !rejectedAll ? "on" : "not-available";
  }
  if (platform !== "linux" || gapState.gap) return "not-available";
  if (gapState.answered) return "on";
  return probeTarget() ? "checking" : "not-available";
}

/** Record the gap once, with its reason in the app log. A later cause does not replace the first. */
export function noteHostPowerGap(cause: HostPowerGapCause, detail: string): HostPowerGap {
  if (gapState.gap) return gapState.gap;
  gapState.gap = { cause, detail };
  console.warn(`[host-power] this computer cannot apply the power block (${cause}: ${detail}); wrapped engines run under the access level, the never-list and the command reader`);
  return gapState.gap;
}

const readKernelSetting = (file: string): string | null => { try { return readFileSync(file, "utf8").trim(); } catch { return null; } };
/** bwrap's own words, on the first line of its stderr, when the kernel or a security module refused it a user namespace (bwrap
 *  0.13.1: the uid map write, unshare EPERM, "No permissions ...", EINVAL "Creating new namespace failed, likely ...", ENOSPC
 *  "Creating new namespace failed: nesting depth or ... exceeded (ENOSPC)" and the generic "Creating new namespace failed: ...").
 *  Only the first line: a later line can carry a path the turn chose (bwrap's own chdir error prints the cwd unescaped). */
export function usernsDenied(stderr: string, read: (file: string) => string | null = readKernelSetting): boolean {
  const first = stderr.split("\n", 1)[0];
  if (!/^bwrap: (?:setting up uid map: (?:Permission denied|Operation not permitted)$|unshare user ns: (?:Permission denied|Operation not permitted)$|Creating new namespace failed[:,] |No permissions to create a new namespace)/.test(first)) return false;
  // ENOSPC is also what a user's namespace count being used up says, which any process of this user can cause for a moment: it
  // is the environment only when the kernel allows no user namespaces at all.
  if (/\(ENOSPC\)$|No space left on device$/.test(first)) return read("/proc/sys/user/max_user_namespaces") === "0";
  return true;
}

/** Why a verified bwrap was refused a user namespace, for the log: a container, user namespaces off, the AppArmor restriction, or
 *  (none of those visible) a plain denial. The label never changes what runs. */
export function usernsGapCause(read: (file: string) => string | null = readKernelSetting, present: (file: string) => boolean = existsSync): HostPowerGapCause {
  if (present("/.dockerenv") || present("/run/.containerenv") || /(?:docker|containerd|kubepods|libpod|lxc)/.test(read("/proc/1/cgroup") ?? "")) return "container";
  if (read("/proc/sys/kernel/unprivileged_userns_clone") === "0" || read("/proc/sys/user/max_user_namespaces") === "0") return "userns-off";
  if (read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1") return "userns-restricted";
  return "userns-denied";
}

/** The probe's bwrap options: the block's user and pid namespace with nothing else, so a refusal can only be the namespace. */
export function probeOptions(euid: number, egid: number): string[] {
  return ["--unshare-user", "--uid", String(euid), "--gid", String(egid), "--unshare-pid", "--cap-drop", "ALL", "--die-with-parent", "--new-session",
    "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--chdir", "/", "--", "true"];
}

/** How long a probe may take. A probe that has not finished by then is a failed probe (this computer cannot start the block). */
export const HOST_POWER_PROBE_TIMEOUT_MS = 5_000;
export type ProbeResult = { code: number | null; stderr: string; timedOut?: boolean };

/** What a probe launcher is handed: the verified bwrap, its probe argv, and the fixed run (cwd "/", BWRAP_ENVIRONMENT, bounded by
 *  HOST_POWER_PROBE_TIMEOUT_MS and 64 KiB of output). */
export const HOST_POWER_PROBE_RUN = Object.freeze({ cwd: "/", env: BWRAP_ENVIRONMENT, timeout: HOST_POWER_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 });
/** No launcher installed: the probe did not run, which judgeProbe reads as a failed probe (never a refused turn). */
const NO_PROBE_LAUNCHER = (): ProbeResult => ({ code: null, stderr: "" });

/** Seam for the probe's one bwrap run: `run` for the startup probe and a re-probe, `runSync` for the bounded probe a wrapped launch
 *  runs when no probe has answered yet (planHostPower is synchronous). procs.ts installs both at load (its shared launcher, a
 *  session of their own on posix); this module imports no process launcher. */
export const hostPowerProbeDeps: {
  run: (command: string, args: string[]) => Promise<ProbeResult>;
  runSync: (command: string, args: string[]) => ProbeResult;
} = {
  run: async () => NO_PROBE_LAUNCHER(),
  runSync: NO_PROBE_LAUNCHER,
};

/** The verified helper a probe may run, or null when it fails its checks (tampering or a broken install: never probed, its
 *  launches stay refused). */
function probeTarget(): { bwrap: string; args: string[] } | null {
  if (hostPowerDeps.platform() !== "linux") return null;
  const arch = hostPowerDeps.arch();
  const pin = hostPowerDeps.powerFilterSha256(arch);
  if (!["x64", "arm64"].includes(arch) || !pin) return null;
  const helper = verifiedHelper(arch, pin);
  if ("problem" in helper || filterBytesProblem(helper.bpf, pin)) return null;
  return { bwrap: helper.bwrap, args: probeOptions(hostPowerDeps.geteuid(), hostPowerDeps.getegid()) };
}

/** Judge one probe run. `strict` false (a probe Murage starts on its own: startup's, or the bounded one before the first
 *  answer, before any wrapped engine has run): the helper passed every check and the probe's argv, environment and cwd ("/") are
 *  fixed, so ANY failure, whatever bwrap
 *  printed or a timeout, means this computer cannot start the block. `strict` true (a re-probe a wrapped launch's refusal asked
 *  for, when a turn may be running): only bwrap's own namespace refusal on the first line is the environment. */
function judgeProbe(result: ProbeResult, strict: boolean): HostPowerGap | null {
  if (result.code === 0 && !result.timedOut) return gapState.gap;
  const first = result.stderr.split("\n")[0].trim().slice(0, 200);
  if (usernsDenied(result.stderr, readKernelSetting)) return noteHostPowerGap(usernsGapCause(), first);
  if (strict) return gapState.gap;
  const why = result.timedOut ? `the probe did not finish within ${HOST_POWER_PROBE_TIMEOUT_MS / 1000} s` : first || `bwrap ended (exit ${String(result.code)}) with no message`;
  console.warn(`[host-power] the power-block probe failed: ${JSON.stringify(result.stderr.slice(0, 2000))} (exit ${String(result.code)}${result.timedOut ? ", timed out" : ""})`);
  return noteHostPowerGap("probe-failed", why);
}

function runProbe(strict: boolean): Promise<HostPowerGap | null> {
  return (async () => {
    const target = probeTarget();
    if (!target) return gapState.gap;
    const result = await hostPowerProbeDeps.run(target.bwrap, target.args);
    // A startup probe that ends after another probe answered (wrapped turns may be running by then) is judged strictly.
    const gap = judgeProbe(result, strict || gapState.answered);
    gapState.answered = true;
    return gap;
  })();
}

/** At server startup (Linux, desktop): find out once whether this computer lets the verified bwrap make the block's namespaces.
 *  A helper that fails its checks is not probed (its launches stay refused). Any other failure of this probe is a gap. */
export function probeHostPowerEnvironment(): Promise<HostPowerGap | null> {
  if (gapState.probing) return gapState.probing;
  gapState.probing = runProbe(false);
  return gapState.probing;
}

/** A wrapped launch while no probe has answered (the startup probe still running): run the same probe here, bounded by
 *  HOST_POWER_PROBE_TIMEOUT_MS, so the launch is never refused because the probe is pending. Called by planHostPower only after
 *  the helper passed its checks. */
function awaitProbeAnswer(): void {
  if (gapState.answered) return;
  const target = probeTarget();
  if (!target) return;
  judgeProbe(hostPowerProbeDeps.runSync(target.bwrap, target.args), false);
  gapState.answered = true;
}

/** A wrapped launch's bwrap said, before the engine started, that it was refused a namespace. That stderr is not trusted on its
 *  own (a turn can shape later lines): it only asks for the same independent probe startup runs, judged strictly, because a
 *  running turn could make this probe fail some other way. */
export function reprobeHostPowerEnvironment(): Promise<HostPowerGap | null> {
  if (gapState.gap) return Promise.resolve(gapState.gap);
  gapState.probing = runProbe(true);
  return gapState.probing;
}

/** Whether the owner is still owed the one gap line: a gap is known, it was not shown in this run, and the data folder's
 *  power-guard-notice.json (`marker`, data-dir-inventory.ts) does not say it was shown on this computer. */
export function hostPowerGapNoticeDue(marker: string): boolean {
  return gapState.gap !== null && !noticeState.shown && !existsSync(marker);
}
/** After the line reached the thread: never again in this run, and the marker for later runs (a marker that cannot be written
 *  still keeps it to once per run). */
export function markHostPowerGapNoticeShown(marker: string): void {
  noticeState.shown = true;
  try { writeFileSync(marker, JSON.stringify({ shownAt: new Date().toISOString(), cause: gapState.gap?.cause ?? null }) + "\n", { mode: 0o600 }); } catch { /* once per run */ }
}
const noticeState = { shown: false };

/** Tests: forget the gap, the probe and the notice. */
export function resetHostPowerGapForTests(): void { gapState.gap = null; gapState.probing = null; gapState.answered = false; noticeState.shown = false; }

/** The pathname of each `unix:path=` entry in a D-Bus address; `abstract` when any entry is an abstract socket. */
export function sessionBusPaths(address: string | undefined): { paths: string[]; abstract: boolean } {
  const paths: string[] = [];
  let abstract = false;
  for (const entry of (address ?? "").split(";")) {
    const match = /^unix:(.*)$/.exec(entry.trim());
    if (!match) continue;
    for (const pair of match[1].split(",")) {
      const [key, ...rest] = pair.split("=");
      const value = rest.join("=");
      if (key === "abstract") abstract = true;
      else if (key === "path" && value) paths.push(decodeURIComponent(value));
    }
  }
  return { paths, abstract };
}

const sameFile = (a: string, b: string): boolean => {
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};
const exists = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

/** Section 4: the bus paths the stub covers, each only when it exists. */
export function coveredBusPaths(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const add = (path: string) => { if (path && !out.includes(path) && exists(path)) out.push(path); };
  add(SYSTEM_BUS_PATHS[0]);
  if (!sameFile(SYSTEM_BUS_PATHS[1], SYSTEM_BUS_PATHS[0])) add(SYSTEM_BUS_PATHS[1]);
  add(SYSTEM_BUS_PATHS[2]);
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime) { add(join(runtime, "bus")); add(join(runtime, "systemd", "private")); }
  for (const path of sessionBusPaths(env.DBUS_SESSION_BUS_ADDRESS).paths) add(path);
  return out;
}

/** Section 4: the bwrap options, flags in the design's order. They reach bwrap on the --args pipe; its argv is only
 *  `--args <fd> -- <engine argv>` (bwrapArgv), the engine and its argv unchanged after `--`. */
export function bwrapOptions(input: { euid: number; egid: number; helperDir: string; stub: string; busPaths: string[]; bpfFd: number; cwd: string; env: Record<string, string> }): string[] {
  return [
    "--unshare-user", "--uid", String(input.euid), "--gid", String(input.egid), "--unshare-pid", "--cap-drop", "ALL", "--die-with-parent", "--new-session",
    "--bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--ro-bind", input.helperDir, input.helperDir,
    ...input.busPaths.flatMap((path) => ["--bind", input.stub, path]),
    "--seccomp", String(input.bpfFd),
    "--json-status-fd", String(BWRAP_STATUS_FD),
    "--chdir", input.cwd,
    "--clearenv",
    ...Object.entries(input.env).flatMap(([name, value]) => ["--setenv", name, value]),
  ];
}

/** The fd bwrap reads its options from (--args): the fifth stdio entry, after the engine's three pipes and the filter. */
export const BWRAP_ARGS_FD = 4;
/** The fd bwrap writes its JSON status to (--json-status-fd): the sixth stdio entry. bwrap writes `{ "child-pid": N, ... }` once
 *  the sandbox process exists, and `{ "exit-code": N }` when it ends ONLY if the engine's execvp succeeded (bwrap 0.13.1
 *  report_child_exit_status reads its close-on-exec setup pipe: one byte means the engine was exec'd). That exit-code record is
 *  the one positive sign the engine started; a wrapped run that ends without it never ran the engine (bwrapEngineStarted). */
export const BWRAP_STATUS_FD = 5;

/** Whether bwrap's --json-status-fd output says the engine was exec'd: a line that is a JSON object with a numeric "exit-code".
 *  Anything else (no output at all when bwrap itself could not load, a "child-pid" line only when setup or execvp failed, bytes
 *  that do not parse) means the engine never started. */
export function bwrapEngineStarted(status: string): boolean {
  for (const line of status.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const record = JSON.parse(text) as Record<string, unknown> | null;
      if (record && typeof record === "object" && Number.isInteger(record["exit-code"])) return true;
    } catch { /* not a status record */ }
  }
  return false;
}

/** Section 4: bwrap's visible argv. No option value and no environment value is on it. */
export function bwrapArgv(command: string, args: string[]): string[] {
  return ["--args", String(BWRAP_ARGS_FD), "--", command, ...args];
}

/** The --args payload: each option NUL-terminated, as bwrap's parser splits it. */
export function bwrapArgsData(options: string[]): Buffer {
  return Buffer.from(options.map((option) => `${option}\0`).join(""), "utf8");
}

const argvBytes = (argv: string[]): number => argv.reduce((total, value) => total + Buffer.byteLength(value) + 1, 0);

/** The turn environment as bwrap --setenv pairs: string values only, the names a spawn's environment can carry. */
function turnEnvironment(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? process.env)) if (typeof value === "string" && name !== "" && !name.includes("=")) out[name] = value;
  return out;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Read a whole regular file through an fd with positional reads (the fd's offset stays at 0), up to `limit` bytes. */
function readWholeFd(fd: number, limit: number): Buffer | null {
  const info = fstatSync(fd);
  if (!info.isFile() || info.size > limit) return null;
  const bytes = Buffer.alloc(info.size);
  let at = 0;
  while (at < bytes.length) {
    const read = readSync(fd, bytes, at, bytes.length - at, at);
    if (read <= 0) return null;
    at += read;
  }
  // A file that grew after fstat is not the file that was hashed.
  return readSync(fd, Buffer.alloc(1), 0, 1, at) === 0 ? bytes : null;
}

/** The sha256 of a file read once through one fd, or null when it cannot be read as a regular file. */
function fileSha256(file: string, limit: number): string | null {
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch { return null; }
  try { const bytes = readWholeFd(fd, limit); return bytes ? sha256(bytes) : null; } catch { return null; } finally { closeSync(fd); }
}

/** The cage manifest scripts/build-murage-cage.mjs writes next to bwrap (after-pack.mjs checks it at packaging): its bwrap digest,
 *  and its power filter digest, which must be this server's own pin. */
function cageDigests(helperDir: string, arch: string, powerPin: string): { bwrap: string } | { problem: string } {
  const file = join(helperDir, "manifest.json");
  const problem = helperProblem(file);
  if (problem) return { problem };
  let manifest: { schema?: unknown; target?: unknown; executable?: unknown; binarySha256?: unknown; filters?: Record<string, { sha256?: unknown } | undefined> };
  try {
    let fd: number;
    try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch { return { problem: `${file} could not be opened` }; }
    try { const bytes = readWholeFd(fd, 1024 * 1024); if (!bytes) return { problem: `${file} could not be read` }; manifest = JSON.parse(bytes.toString("utf8")); } finally { closeSync(fd); }
  } catch { return { problem: `${file} is not a cage manifest` }; }
  const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (manifest?.schema !== 1 || manifest.target !== `linux-${arch}` || manifest.executable !== "bwrap" || !hex(manifest.binarySha256)) return { problem: `${file} is not the cage manifest for linux-${arch}` };
  if (manifest.filters?.["murage-power.bpf"]?.sha256 !== powerPin) return { problem: `${file} names a different power filter` };
  return { bwrap: manifest.binarySha256 };
}

/** The file descriptor bwrap reads the filter from: stdio is the engine's three pipes, this fd, then the --args pipe. */
export const BWRAP_SECCOMP_FD = 3;

/** Plan a wrapped launch on Linux or macOS (the caller checked the marker, the cloud launch and the docker server tool). A refusal
 *  is a pid-less EPOWER child; nothing is spawned. */
const noLimitsMacSessions = new WeakMap<object, boolean>();
const noLimitsPowerNoticed = new WeakSet<object>();
/** A real wrapper refusal outranks a passing probe. The caller only records
 * this after sandbox-exec itself refused, before the engine ran. */
export function recordNoLimitsMacPowerRefusal(session: object, cause: string): void {
  if (hostPowerPlatform() !== "darwin" || noLimitsMacSessions.get(session) === true) return;
  noLimitsMacSessions.set(session, true);
  const detail = redactSecretsInText(cause).replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, 500);
  console.warn(`[host-power] No limits session runs without the macOS power block: ${detail || "sandbox-exec refused the launch"}`);
}
export function noLimitsPowerFallbackActive(session: object): boolean { return noLimitsMacSessions.get(session) === true; }
export function takeNoLimitsPowerFallbackNotice(session: object): string | undefined {
  if (!noLimitsPowerFallbackActive(session) || noLimitsPowerNoticed.has(session)) return;
  noLimitsPowerNoticed.add(session);
  return "This engine is running without Murage's shutdown and restart protection because macOS refused it.";
}
/** A No limits turn whose launch sandbox-exec refused may start again: its session already runs without the block, or the refused
 *  child really ran (pid) and the next launch of the session takes the next narrower rule set. */
export function noLimitsPowerRetry(session: object, pid: number | undefined): boolean {
  return noLimitsPowerFallbackActive(session) || (hostPowerPlatform() === "darwin" && pid !== undefined);
}
/** Probe once per driver session; an actual launch can still correct the result. */
export function noLimitsMacPowerFallback(session: object): boolean {
  const cached = noLimitsMacSessions.get(session);
  if (cached !== undefined) return cached;
  const result = hostPowerProbeDeps.runSync(hostPowerDeps.sandboxExec, ["-p", NO_LIMITS_SEATBELT_POWER_PROFILE, "/usr/bin/true"]);
  if (result.code !== 0) recordNoLimitsMacPowerRefusal(session, `profile probe exit ${String(result.code)}: ${result.stderr}`);
  else noLimitsMacSessions.set(session, false);
  return noLimitsPowerFallbackActive(session);
}


/** What the macOS power block applies for one launch: the profile that runs (null: none), the rules left out, and why. */
export interface SeatbeltSelection { profile: string | null; dropped: string[]; reason: string; /** every remaining profile was refused by sandbox-exec at launch for this session */ launchRefused: boolean }
/** What sandbox-exec itself said about a profile, process-wide: only a definite non-zero exit of a probe of that exact profile
 *  (fresh evidence, never the engine's stderr) is kept here. */
const seatbeltProbed = new Map<string, { ok: boolean; why: string }>();
/** Profiles one session's launches were refused (after a passing probe). Scoped to that session; never process-wide. */
const seatbeltSessionRefused = new WeakMap<object, Set<string>>();
/** The text of the last launch refusal for a session, for the one notice if its rule sets run out. */
const seatbeltSessionDetail = new WeakMap<object, string>();
const seatbeltDropLogged = new Set<string>();
/** The most launches one turn may spend walking down the profile ladder: every variant, and then the unwrapped one. */
export const SEATBELT_LAUNCH_ATTEMPTS = 8;
/** A profile with some of the base profile's rules left out, strongest first: all rules, then every one-rule-fewer set, and so on
 *  down to a single rule. */
function seatbeltVariants(base: string): Array<{ profile: string; dropped: string[] }> {
  const rules = SEATBELT_RULES.filter((rule) => base.includes(rule.text));
  const out: Array<{ profile: string; dropped: string[] }> = [];
  for (let mask = (1 << rules.length) - 1; mask > 0; mask--) {
    const kept = rules.filter((_, i) => mask & (1 << i));
    out.push({ profile: SEATBELT_HEADER + kept.map((rule) => rule.text).join(""), dropped: rules.filter((rule) => !kept.includes(rule)).map((rule) => rule.name) });
  }
  return out.sort((x, y) => x.dropped.length - y.dropped.length);
}

/** Probe one exact profile. A probe that could not run (no exit code) is no evidence either way: the profile stands. */
function seatbeltProbePasses(profile: string): { ok: boolean; why: string } {
  const known = seatbeltProbed.get(profile);
  if (known !== undefined) return known;
  const result = hostPowerProbeDeps.runSync(hostPowerDeps.sandboxExec, ["-p", profile, "/usr/bin/true"]);
  const rejected = typeof result.code === "number" && result.code !== 0;
  const answer = { ok: !rejected, why: rejected ? redactSecretsInText(`probe exit ${String(result.code)}: ${result.stderr}`).replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, 500) : "" };
  if (typeof result.code === "number") seatbeltProbed.set(profile, answer);
  return answer;
}

/** Pick the strongest power-block profile this macOS applies and this session was not refused. A probe rejecting a profile never
 *  refuses the launch: the rule macOS does not take is left out and recorded, the others stay. When no rule applies (profile null),
 *  launchRefused says it was this session's own launch refusals that used the profiles up; the caller decides (planHostPower). */
export function selectSeatbeltProfile(base: string, session?: object): SeatbeltSelection {
  const refused = session ? seatbeltSessionRefused.get(session) : undefined;
  let why = "", launchRefused = false;
  for (const variant of seatbeltVariants(base)) {
    if (refused?.has(variant.profile)) { launchRefused = true; continue; }
    const probe = seatbeltProbePasses(variant.profile);
    if (!probe.ok) { why = probe.why || why; continue; }
    if (variant.dropped.length > 0 && !seatbeltDropLogged.has(variant.profile)) {
      seatbeltDropLogged.add(variant.profile);
      console.warn(`[host-power] macOS could not apply the power block rule(s) ${variant.dropped.join(", ")}; the engine launches with the other rules in place: ${why}`);
    }
    return { profile: variant.profile, dropped: variant.dropped, reason: why, launchRefused: false };
  }
  const dropped = SEATBELT_RULES.filter((rule) => base.includes(rule.text)).map((rule) => rule.name);
  if (launchRefused && !why && session) why = seatbeltSessionDetail.get(session) ?? "";
  if (!launchRefused && !seatbeltDropLogged.has(base)) {
    seatbeltDropLogged.add(base);
    console.warn(`[host-power] macOS could not apply any power block rule: ${why}`);
  }
  return { profile: null, dropped, reason: why, launchRefused };
}

/** A launch under a profile was refused with the "sandbox-exec: " stderr text. After exec that text can come from the engine or
 *  its tools, so it never retires anything by itself: the exact profile is probed again, and only a definite non-zero exit of that
 *  probe retires it (process-wide, like any probe result). Otherwise the profile is skipped for this one session only, so its next
 *  launch takes the next narrower rule set. Returns what was recorded. */
export function recordSeatbeltLaunchRefusal(profile: string, session?: object, detail = ""): "probe" | "session" | "none" {
  if (hostPowerPlatform() !== "darwin") return "none";
  const again = hostPowerProbeDeps.runSync(hostPowerDeps.sandboxExec, ["-p", profile, "/usr/bin/true"]);
  if (typeof again.code === "number" && again.code !== 0) { seatbeltProbed.set(profile, { ok: false, why: redactSecretsInText(`probe exit ${String(again.code)}: ${again.stderr}`).replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, 500) }); return "probe"; }
  if (!session) return "none";
  let set = seatbeltSessionRefused.get(session);
  if (!set) seatbeltSessionRefused.set(session, set = new Set());
  set.add(profile);
  if (detail) seatbeltSessionDetail.set(session, detail);
  return "session";
}

/** Test seam: forget what this process learned about the macOS profiles. */
export function resetSeatbeltSelectionsForTests(): void { seatbeltProbed.clear(); seatbeltDropLogged.clear(); }

export function planHostPower(command: string, args: string[], env: NodeJS.ProcessEnv | undefined, cwd: string | undefined, noLimitsSession?: object, powerSession?: object): HostPowerPlan {
  cwd = botFolderOrThrow({ cwd });
  const platform = hostPowerPlatform();
  if (platform === "darwin") {
    if (noLimitsSession && noLimitsPowerFallbackActive(noLimitsSession)) return { kind: "unwrapped", reason: "No limits: macOS could not apply the power block" };
    const file = hostPowerDeps.sandboxExec;
    let present = false;
    try { present = statSync(file).isFile(); } catch { present = false; }
    if (!present) return { kind: "refuse", reason: `${file} is missing` };
    const session = powerSession ?? noLimitsSession;
    const selection = selectSeatbeltProfile(noLimitsSession ? NO_LIMITS_SEATBELT_POWER_PROFILE : SEATBELT_POWER_PROFILE, session);
    if (selection.profile === null) {
      // No rule set applies (every probe rejected, or sandbox-exec refused every one at launch for this session). Only a No limits
      // session runs without sandbox-exec (its one session, with the notice); a level below it stays refused (GROK-HOLD: whether
      // anything weaker is acceptable there is not decided here).
      if (!noLimitsSession) return { kind: "refuse", reason: selection.launchRefused ? "sandbox-exec refused every power block rule set at launch" : "macOS could not apply any power block rule" };
      recordNoLimitsMacPowerRefusal(noLimitsSession, selection.reason || "sandbox-exec refused every power block rule set at launch");
      return { kind: "unwrapped", reason: "macOS could not apply any power block rule" };
    }
    return { kind: "seatbelt", command: file, args: ["-p", selection.profile, command, ...args] };
  }
  if (platform !== "linux") return { kind: "refuse", reason: `no power block on ${String(hostPowerDeps.platform())}` };
  const arch = hostPowerDeps.arch();
  const bpfSha256 = hostPowerDeps.powerFilterSha256(arch);
  if (!["x64", "arm64"].includes(arch) || !bpfSha256) return { kind: "refuse", reason: `architecture ${arch} has no power filter` };
  const euid = hostPowerDeps.geteuid();
  const helper = verifiedHelper(arch, bpfSha256);
  if ("problem" in helper) return { kind: "refuse", reason: helper.problem };
  const { helperDir, bwrap, bpf } = helper;
  // Only after the helper passed every check above: a writable, swapped or unpinned helper is tampering and stays refused. A
  // verified bwrap that this computer does not let create a user namespace (Ubuntu 24.04 AppArmor for an AppImage, a container's
  // seccomp profile, user namespaces turned off), as the probe found, is the environment: the turn runs without the block. A
  // server running as root is wrapped like any other (bwrap makes its namespaces as root, and the filter and the bus stub still
  // apply); it is a gap only when the probe says so (a root container).
  awaitProbeAnswer();
  const gap = hostPowerGap();
  if (gap) {
    const swapped = filterBytesProblem(bpf, bpfSha256);
    if (swapped) return { kind: "refuse", reason: swapped };
    return { kind: "unwrapped", reason: gap.detail };
  }
  const stubPath = hostPowerDeps.stubSocket();
  if (!stubPath) return { kind: "refuse", reason: stub.problem ? `Murage could not set up its power-control socket: ${stub.problem}` : "the bus stub is not bound" };
  const turnEnv = turnEnvironment(env);
  const lookup: NodeJS.ProcessEnv = { ...process.env, ...turnEnv };
  for (const source of [process.env, turnEnv]) if (sessionBusPaths(source.DBUS_SESSION_BUS_ADDRESS).abstract) return { kind: "refuse", reason: "the session bus address is abstract" };
  const busPaths = [...new Set([...coveredBusPaths(process.env), ...coveredBusPaths(lookup)])];
  // A NUL inside a value would split it into extra bwrap options on the --args pipe.
  for (const [name, value] of Object.entries(turnEnv)) if (name.includes("\0") || value.includes("\0")) return { kind: "refuse", reason: "the turn environment holds a NUL byte" };
  const options = bwrapOptions({ euid, egid: hostPowerDeps.getegid(), helperDir, stub: stubPath, busPaths, bpfFd: BWRAP_SECCOMP_FD, cwd, env: turnEnv });
  const argv = bwrapArgv(command, args);
  if (options.some((option) => option.includes("\0"))) return { kind: "refuse", reason: "a bwrap option holds a NUL byte" };
  if (argvBytes([bwrap, ...argv]) + argvBytes(options) > BWRAP_ARGV_LIMIT_BYTES) return { kind: "refuse", reason: "the bwrap arguments would exceed 1 MiB" };
  if (argv.length + options.length > BWRAP_MAX_ARGS) return { kind: "refuse", reason: `the bwrap arguments would exceed ${BWRAP_MAX_ARGS}` };
  return { kind: "bwrap", command: bwrap, args: argv, argsData: bwrapArgsData(options), bpf, bpfSha256, env: { ...BWRAP_ENVIRONMENT } };
}

/** Open the filter for one bwrap spawn and hash its bytes through that same fd (positional reads: its offset stays at 0 for
 *  bwrap). The fd is returned only when the bytes are the pin; null otherwise, and the launch is refused. The caller hands this fd
 *  to bwrap and closes it once the spawn returned. */
export function openPowerFilter(bpf: string, pinnedSha256: string): number | null {
  let fd: number;
  try { fd = openSync(bpf, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch { return null; }
  let ok = false;
  try { const bytes = readWholeFd(fd, 1024 * 1024); ok = bytes !== null && sha256(bytes) === pinnedSha256; } catch { ok = false; }
  if (!ok) { closePowerFilter(fd); return null; }
  return fd;
}
export function closePowerFilter(fd: number): void { try { closeSync(fd); } catch { /* already closed */ } }

/** Explain an already refused bwrap launch. Its status fd still decides whether the engine ran. */
export function bwrapEarlyExitMessage(status: string, stderr: string, command: string, env: NodeJS.ProcessEnv = process.env): string {
  const said = stderr.split("\n")[0].trim().slice(0, 200);
  const message = `the bundled bwrap ended (${status}) before the engine started, so the power block was not in place${said ? `: ${said}` : ""}`;
  const sourceRun = hostPowerDeps.platform() === "linux" && !env.MURAGE_PACKAGED && !env.MURAGE_RESOURCES_PATH && !env.OMB_RESOURCES_PATH
    && command.endsWith(`/dist-native/cage/linux-${hostPowerDeps.arch()}/bwrap`);
  const usernsDenial = usernsDenied(stderr);
  return sourceRun && usernsDenial
    ? `${message}. Run \`pnpm cage:apparmor\` once from this repository (it asks for your sudo password one time) to install the source cage AppArmor profile, then try again.`
    : message;
}

/** macOS: sandbox-exec's own refusal, read from the first bytes of the wrapped child's stderr (sandbox-exec names itself). Linux
 *  does not read stderr: the bwrap stage is judged by its status fd (bwrapEngineStarted). */
export function wrapperRefusalText(stderrPrefix: string): boolean {
  return stderrPrefix.startsWith("sandbox-exec: ") && !wrapperEngineMissingText(stderrPrefix);
}

/** sandbox-exec already applied its profile and failed at engine exec. This is installation/permissions,
 * never a power-block rejection. No fallback is permitted for either stage. */
export function wrapperEngineMissingText(stderrPrefix: string): boolean {
  return /^sandbox-exec: execvp\(\) of .+ failed(?::|$)/.test(stderrPrefix);
}
