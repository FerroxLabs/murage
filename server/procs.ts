import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { redactSecretsInText } from "./redact.ts";
import { heldStep } from "./observe.ts";
import { probeFolder } from "./probe-folder.ts";
import { botFolderOrThrow, programFolderOrThrow } from "./bot-folder.ts";
import { launcherEnvironment } from "./launcher-environment.ts";
import { cloudTurnLaunch } from "./cloud-home/turn-process.ts";
import { enginePathFromEnv, noteEngineEnv, noteEnginePath } from "./outside-scan.ts";
import { registerCloudTurnUnit } from "./cloud-home/cloud-process-hooks.ts";
import { noteEngineStarted } from "./earlier-engines.ts";
// Cross-platform process spawning for the agent CLIs. Four Windows
// differences are exposed to drivers through this module:
//   1. CreateProcess can't exec npm .cmd/.bat shims or node-shebang scripts
//      directly. env-path resolves those to their real .exe / `node script`
//      entry without a shell, so quoting-sensitive JSON argv stays intact.
//   2. No process-group kill (kill(-pid) is POSIX) — taskkill /T reaps the
//      whole tree, CLI + its spawned MCP proxies alike.
//   3. Console apps spawned from the GUI shell flash a console window
//      unless windowsHide is set.
//   4. CreateProcess has a 32,767-character command-line limit. Keep prompt
//      bodies on stdin or in private files and fail clearly if a future
//      driver accidentally puts one back in argv.
import {
  spawn,
  spawnSync,
  execFile,
  type ChildProcess,
  type ChildProcessByStdio,
  type ExecFileOptions,
  type SpawnOptions,
  type SpawnSyncReturns,
  type StdioOptions,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { delimiter, isAbsolute, join, resolve as resolvePath, win32 as windowsPath } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { assignPipJob, closePipJob, createPipJob, PipJobRefusedError, stopWindowsJob } from "./memory/pip-job.ts";
import { exclusionAddonBlockedByWindows, loadExclusionAddon, type NativeHandle } from "./engine-exclusion.ts";
import {
  closePowerFilter, HOST_POWER_CODE, HOST_POWER_MESSAGE, HOST_POWER_MESSAGE_WINDOWS_BLOCKED, HOST_POWER_PROBE_RUN, hostPowerDeps, hostPowerPlatform, hostPowerProbeDeps, hostPowerStubMessage, hostPowerTestUnwrapped, posixExtraProtection, openPowerFilter, planHostPower, recordSeatbeltLaunchRefusal,
  reprobeHostPowerEnvironment, type ProbeResult, usernsDenied, wrapperRefusalText, wrapperEngineMissingText, bwrapEngineStarted, bwrapEarlyExitMessage, BWRAP_ARGS_FD, BWRAP_SECCOMP_FD, BWRAP_STATUS_FD,
} from "./host-power.ts";
import { createHash, randomUUID } from "node:crypto";
import { findCliCandidates, isCliExecutable, resolveCliSpawn, type ResolvedSpawn } from "./env-path.ts";
import { platformConfirmStopped, recordProcessHandle } from "./platform-process-hooks.ts";
import { groupMembers, hostGroupOwned, hostProcessExited, hostProcessGone, hostProcessIdentity, hostProcessIsChild, resolveBwrapProcesses, trackCliGroups, type HostProcessIdentity } from "./bwrap-process.ts";

export { launcherEnvironment };

export function resolveCli(cli: string, args: string[] = [], searchPath?: string): ResolvedSpawn {
  return resolveCliSpawn(cli, args, searchPath);
}

/** The PATH of an environment handed to a probe (Windows keys are case-insensitive, so `Path` counts), or undefined. */
export function envSearchPath(env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined): string | undefined {
  if (!env) return undefined;
  if (typeof env.PATH === "string") return env.PATH;
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return key && typeof env[key] === "string" ? env[key] : undefined;
}

/** Presence checks never run the engine. Missing results are shared across routes for ten minutes;
 * explicit picker/Settings refreshes may re-check sooner. Successful paths are pinned before wrapping. */
export const ENGINE_PRESENCE_RECHECK_MS = 10 * 60_000;
export const engineExecutableDeps = {
  executable: isCliExecutable,
};
const engineExecutables = new Map<string, { at: number; resolved: ResolvedSpawn | null; candidates?: string[] }>();
function engineSearchPath(env: NodeJS.ProcessEnv | undefined): string {
  return envSearchPath(env) ?? ((!env || process.platform === "win32") ? process.env.PATH : undefined) ?? "/usr/bin:/bin";
}
function executableScope(cli: string, env: NodeJS.ProcessEnv | undefined): string {
  return `${JSON.stringify([cli, engineSearchPath(env)])}:`;
}
function executableKey(cli: string, env: NodeJS.ProcessEnv | undefined, cwd: string): string {
  return executableScope(cli, env) + JSON.stringify(cwd);
}
export function resolveEngineExecutable(cli: string, env: NodeJS.ProcessEnv | undefined, cwd: string, manual = false): ResolvedSpawn | null {
  const key = executableKey(cli, env, cwd);
  if (manual) {
    // A user re-check must also release negative results left by session/catalog launches in other folders.
    const scope = executableScope(cli, env);
    for (const cachedKey of engineExecutables.keys()) if (cachedKey.startsWith(scope)) engineExecutables.delete(cachedKey);
  }
  const cached = engineExecutables.get(key);
  if (!manual && cached && Date.now() - cached.at < ENGINE_PRESENCE_RECHECK_MS) return cached.resolved;
  const searchPath = engineSearchPath(env);
  const resolved = resolveCli(cli, [], searchPath);
  const candidates = isAbsolute(resolved.command) || resolved.command.includes("/") || resolved.command.includes("\\")
    ? [resolvePath(cwd, resolved.command)]
    : searchPath.split(delimiter).map(dir => resolvePath(cwd, dir, resolved.command));
  const command = candidates.find(file => engineExecutableDeps.executable(file));
  const result = command ? { command, args: resolved.args } : null;
  // Bound retained configuration/path keys even when engines are repeatedly edited.
  if (engineExecutables.size >= 512) engineExecutables.delete(engineExecutables.keys().next().value!);
  engineExecutables.set(key, { at: Date.now(), resolved: result });
  return result;
}
/** Registry discovery shares admission's presence deadline. In particular, a missing engine never
 * triggers a second PATH walk just to populate the detected-binary dropdown on a background read. */
export function findEngineCliCandidates(cli: string, env: NodeJS.ProcessEnv, cwd: string, manual = false): string[] {
  if (!resolveEngineExecutable(cli, env, cwd, manual)) return [];
  const cached = engineExecutables.get(executableKey(cli, env, cwd))!;
  return cached.candidates ??= findCliCandidates(cli);
}
export function noteEngineMissing(cli: string, env: NodeJS.ProcessEnv | undefined, cwd: string): void {
  engineExecutables.set(executableKey(cli, env, cwd), { at: Date.now(), resolved: null });
}
export function engineExecutableMissing(child: ChildProcess): boolean {
  return cliOwnership.get(child)?.engineMissing === true;
}

/** Leave headroom below CreateProcess' 32,767 UTF-16 code-unit limit for
 * libuv's quoting and environment-specific executable expansion. */
export const WINDOWS_SAFE_COMMAND_LINE_CHARS = 30_000;

/** Conservative size of the command line libuv will give CreateProcess.
 * JSON string quoting escapes every slash/quote case Windows quoting needs,
 * so this can over-count but cannot hide a dangerous launch. */
export function estimatedWindowsCommandLineChars(resolved: ResolvedSpawn): number {
  return [resolved.command, ...resolved.args].reduce(
    (total, value) => total + JSON.stringify(value).length + 1,
    0,
  );
}

export function assertSafeCliArgv(
  resolved: ResolvedSpawn,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  if (estimatedWindowsCommandLineChars(resolved) <= WINDOWS_SAFE_COMMAND_LINE_CHARS) return;
  const error = new Error(
    "agent CLI launch arguments exceed Windows' command-line limit; pass large prompts through stdin or a file",
  ) as NodeJS.ErrnoException;
  error.code = "ENAMETOOLONG";
  throw error;
}

export const CLI_TERM_GRACE_MS = 3_000;
export const CLI_FORCE_WAIT_MS = 1_000;
/** How long a reset or dispatch caller that passes an explicit deadline waits for
 * the shared confirmation past its SIGTERM grace before reading "not stopped".
 * It is the caller's deadline only: the confirmation keeps running and is
 * joined, not restarted, by later callers. Callers that pass none wait exactly
 * as 1.0.1 did. */
export const CLI_CONFIRM_CAP_MS = 2_500;
/** The deadline a reset or dispatch caller passes for the default SIGTERM grace. */
export const CLI_CALLER_DEADLINE_MS = CLI_TERM_GRACE_MS + CLI_CONFIRM_CAP_MS;
/** q1024-relayquar: whether a pid still names a live process (signal 0; EPERM is alive under another uid). */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException | null)?.code === "EPERM"; }
}
/** How long a pending confirmation stays cached as THE pending stop; past it a
 * retry starts a fresh attempt (the old one may still succeed and is honoured). */
export const CLI_LIFECYCLE_CAP_MS = 20_000;
const CLI_LATE_CONFIRM_MS = 60_000;
interface CliOwnership {
  pid: number | undefined;
  platform: NodeJS.Platform;
  jobName?: string;
  jobHandle?: NativeHandle;
  closed: boolean;
  stopped: boolean;
  /** POSIX: the root closed and its process group was seen gone. Permanent: the
   * saved numeric group id may belong to an unrelated group from now on, so it is
   * never signalled again; a retry only re-runs the platform confirmation. */
  treeGone?: boolean;
  groupsLeft?: Map<number, HostProcessIdentity[]>;
  /** Durable success notification (outlives any attempt or caller deadline). */
  stoppedSignal?: Promise<true>;
  resolveStopped?: (value: true) => void;
  stopping?: Promise<boolean>;
  /** Cut an in-flight stop's SIGTERM grace short: kill the whole tree now. */
  escalate?: () => void;
  observations: StopRouteObservation[];
  observers: Set<StopRouteObserver>;
  /** Windows PIP: the root's `exit` was seen (its streams may stay open while a job member holds them). */
  exited?: boolean;
  /** Windows PIP: the CLI could not be put in its job. It was ended at once and the run is refused (PIP_JOB_REFUSAL). */
  jobRefused?: boolean;
  /** Windows job route (U24): the root is the job launcher; this is the engine CLI it started, from the launcher's report. */
  cliPid?: number;
  /** Windows without a job: the one taskkill this root ever gets was started (a later request sends the root kill only). */
  taskkillSent?: boolean;
  /** Windows without a job: the taskkill route still in flight. taskkill is a subprocess and can take seconds to answer (5 s to
   *  refuse with "Access denied" when WMI is unavailable to the session), so termination is not delivered until it returns and,
   *  on failure, the fallback kill went out. */
  delivering?: Promise<void>;
  /** When the last tracked delivery finished (Date.now()). */
  deliveredAt?: number;
  /** S4 power: the block could not be applied (the pid-less EPOWER child, or the wrapper refused before the engine ran). */
  hostPowerRefused?: boolean;
  engineMissing?: boolean;
  /** Linux cage: retain host identities independently of wrapper close and its pipes. */
  bwrap?: { root?: HostProcessIdentity; childPid?: number; init?: HostProcessIdentity };
  lateConfirmationTimer?: ReturnType<typeof setTimeout>;
  stopRequested?: boolean;
}
// Evidence belongs to this exact spawn/handle, never a PID recovered after a
// server restart. A retained live session is not stopped until requested.
const cliOwnership = new WeakMap<ChildProcess, CliOwnership>();
/** One diagnostic per failing Seatbelt launch (executable and its first argument) until that launch succeeds; polling is not a new
 *  incident. Keyed by the first argument too: a `muse --version` probe that exits 0 says nothing about a refused `muse serve`, and
 *  re-arming on it logged the same refusal at every status poll (1.0.19 macOS, once a minute). */
const seatbeltRefusalLogged = new Set<string>();
const seatbeltLaunchKey = (cli: string, args: readonly string[]): string => `${cli}\0${args[0] ?? ""}`;

/** The Windows job a CLI runs in (PIP: Local\\murage-pip-<id>; an engine turn: Local\\murage-pip-eng-<uuid>, the PIP naming the
 *  addon accepts). U24 design R2/R3: on Windows a turn with a job runs on the job route or not at all. The job is created first,
 *  the launcher (job-launcher.ts) is started and put in the job while it is still blocked, and only then does it start the CLI,
 *  so the CLI and everything it ever starts are in the job before their first instruction. A launch that cannot be contained
 *  (no addon, no launcher file, the job could not be created, the launcher could not be assigned) is refused: PIP as before
 *  (PipJobRefusedError / cliJobRefused), an engine with a returned child whose `error` carries code ECONTAIN. */
export interface CliJob { name: string; hostPower?: true; noLimitsSession?: object; powerSession?: object }
/** S4 power (design section 2): a Mac or Linux engine spawn under the block carries this marker and no job. */
export interface HostPowerMark { name?: undefined; hostPower: true; noLimitsSession?: object; powerSession?: object }
export type EngineSpawnJob = CliJob | HostPowerMark;

/** The one sentence an engine gets when its launch could not be contained (the turn was not started). It is the whole failure row, so it
 *  stays inside ERROR_MESSAGE_MAX with its remedy (SE10: the old sentence plus "spawn failed: " lost "reinstall Murage" to the cut). */
export const ENGINE_CONTAINMENT_MESSAGE = "Murage could not keep this engine under its control, so the turn did not start. Restart Murage; if it happens again, reinstall Murage.";
export const ENGINE_CONTAINMENT_CODE = "ECONTAIN";

let containmentWarned = false;
/** Windows engine turns: a fresh named job for the launcher and the CLI. Always a job on Windows (U24 design R3), and that object
 *  also sets `hostPower` (S4 design section 2: the privilege removal covers every engine). On Mac and Linux, `{ hostPower: true }`
 *  for a spawn the power block wraps, and undefined for one it does not: Claude, Codex and Fuigo pass `posixHostPower: false`,
 *  because the block does not nest with their own sandboxes there (section 2, revision 4.1). A Windows build that cannot contain
 *  engines (no usable addon, no launcher file) says so once in the app log; its launches are refused by spawnCli, never run
 *  uncontained. */
export function engineJob(options: { posixHostPower?: boolean; noLimits?: boolean; powerSession?: object; ownerTurn?: boolean } = {}): EngineSpawnJob | undefined {
  if (process.platform !== "win32") return engineWrapsHostPower(options) ? { hostPower: true, ...(options.powerSession ? { powerSession: options.powerSession } : {}), ...(options.noLimits && options.powerSession ? { noLimitsSession: options.powerSession } : {}) } : undefined;
  if (!containmentWarned && !containmentAvailable()) {
    containmentWarned = true;
    console.warn("[procs] engine turns on this Windows build cannot be contained (no usable engine-exclusion addon or job launcher) and will be refused");
  }
  // The owner's own turn keeps the containment job but not the privilege removal (OVERREACH #5): no refusal can come from it.
  return options.ownerTurn === true ? { name: `Local\\murage-pip-eng-${randomUUID()}` } : { name: `Local\\murage-pip-eng-${randomUUID()}`, hostPower: true };
}

/** Whether an engine spawn with these options is under the power block on this system (Windows: always; Mac and Linux: unless
 *  `posixHostPower` is false; elsewhere: no). A warm key whose spawn is under the block carries `hostPower: 1` (section 7). */
export function engineWrapsHostPower(options: { posixHostPower?: boolean; ownerTurn?: boolean } = {}): boolean {
  if (options.ownerTurn === true) return false; // OVERREACH #5: only guest and unattended turns are wrapped; the owner's own turn runs as the owner
  if (process.platform === "win32") return true;
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  return options.posixHostPower !== false;
}
/** Section 7: the constant warm-key field for a spawn under the block, nothing for one that is not. */
export function hostPowerKeyField(options: { posixHostPower?: boolean; ownerTurn?: boolean } = {}): { hostPower?: 1 } {
  return engineWrapsHostPower(options) ? { hostPower: 1 } : {};
}

// ── Windows: shutdown privilege removal (S4 design section 6) ─────────────────────────────────────────────────────────────────
type ShutdownDrop = { ok: true } | { ok: false; reason: string };
let shutdownDrop: ShutdownDrop | undefined;
/** Removes SeShutdownPrivilege and SeRemoteShutdownPrivilege from the server's own primary token, once, before any engine spawn
 *  (the addon removes and then verifies neither LUID remains). Unless the addon answers `ok === true`, the drop failed: every
 *  wrapped Windows engine launch is refused with EPOWER, and everything else the server does keeps working (the addon stays loaded
 *  for its other calls). Run at load of this module on win32; a later call returns the first answer. */
export function dropServerShutdownPrivileges(): ShutdownDrop {
  if (shutdownDrop) return shutdownDrop;
  let addon: ReturnType<typeof loadExclusionAddon> = null;
  try { addon = loadExclusionAddon(); } catch { addon = null; }
  if (typeof addon?.dropShutdownPrivileges !== "function") shutdownDrop = { ok: false, reason: "the engine-exclusion addon is missing or out of date" };
  else {
    try {
      const answer = addon.dropShutdownPrivileges() as { ok?: unknown; step?: unknown; error?: unknown } | null | undefined;
      shutdownDrop = answer?.ok === true ? { ok: true } : { ok: false, reason: `the privilege removal failed at ${String(answer?.step ?? "unknown")} (${String(answer?.error ?? "no code")})` };
    } catch (error) {
      shutdownDrop = { ok: false, reason: `the privilege removal threw: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!shutdownDrop.ok) console.warn(`[procs] engine turns on this Windows build will not be started: ${shutdownDrop.reason}`);
  return shutdownDrop;
}
/** Tests only: forget the answer so a simulated Windows test can run the drop against its own stand-in. */
export function resetShutdownDropForTests(): void {
  if (process.env.NODE_ENV !== "test" || process.env.MURAGE_PACKAGED) throw new Error("resetShutdownDropForTests is for tests only");
  shutdownDrop = undefined;
}
if (process.platform === "win32") dropServerShutdownPrivileges();

/** H71: what Diagnostics says about extra protection on this computer. Windows: the engine containment this build can apply. */
export function extraProtection(): "on" | "not-available" | "checking" {
  if (hostPowerDeps.platform() === "win32") return containmentAvailable() ? "on" : "not-available";
  return posixExtraProtection();
}

function containmentAvailable(): boolean {
  let addon: ReturnType<typeof loadExclusionAddon> = null;
  try { addon = loadExclusionAddon(); } catch { return false; }
  if (typeof addon?.jobCreate !== "function" || typeof addon.jobAssign !== "function") return false;
  return launcherPath() !== null;
}

/** The launcher file (job-launcher.ts in dev, its compiled sibling packaged), or null when the build lacks it. */
function launcherPath(): string | null {
  const path = SPAWNED_PROXIES.jobLauncher;
  return existsSync(path) ? path : null;
}

/** The frame the server writes to the launcher's stdin once it is in the job: a length line, then that many bytes of JSON. */
export function launcherFrame(env: NodeJS.ProcessEnv | undefined, cwd: string | undefined, proxyIpc = false): Buffer {
  // fd 3 remains status. The explicit S1 route adds launcher IPC on fd 4
  // and forwards it to the admitted proxy; ordinary launches cannot opt in.
  if (env?.MURAGE_RELEASE_INSTANCE && !proxyIpc) throw new Error("MEMORY_CONTEXT_REVOKED");
  const body = Buffer.from(JSON.stringify({ env: env ?? {}, cwd: botFolderOrThrow({ cwd }), ...(proxyIpc ? { proxyIpc: true } : {}) }), "utf8");
  return Buffer.concat([Buffer.from(`${body.length}\n`, "utf8"), body]);
}

/** Windows job route: the pid of the engine CLI the launcher started (undefined until its report arrives, or off the route). */
export function cliProcessPid(child: ChildProcess): number | undefined {
  return cliOwnership.get(child)?.cliPid;
}
/** The engine's host PID for tree probes: behind the job launcher or Linux cage, else the child. An unresolved cage returns undefined. */
export function engineProcessPid(child: ChildProcess): number | undefined {
  const owned = cliOwnership.get(child);
  if (owned?.bwrap) return bwrapProcesses(owned).engine?.pid;
  return cliProcessPid(child) ?? child.pid;
}

function bwrapProcesses(owned: CliOwnership): ReturnType<typeof resolveBwrapProcesses> {
  pinBwrapInit(owned);
  const cage = owned.bwrap;
  if (!cage?.root || !cage.init || owned.exited || owned.closed) return {};
  const resolved = resolveBwrapProcesses(cage.root);
  // The walk cross-checks the status record; it cannot replace the pinned init.
  return resolved.init?.pid === cage.init.pid && resolved.init.start === cage.init.start ? resolved : {};
}

function pinBwrapInit(owned: CliOwnership): void {
  const cage = owned.bwrap;
  if (cage?.childPid && !cage.init) cage.init = hostProcessIdentity(cage.childPid);
}

function bwrapNamespaceGone(owned: CliOwnership): boolean {
  pinBwrapInit(owned); // retry an unavailable stat, including after wrapper close
  const cage = owned.bwrap;
  if (!cage) return true;
  if (cage.init) return hostProcessGone(cage.init);
  // Only close drains the status pipe. A delayed child-pid record can arrive
  // after init exited, leaving no live starttime to pin. Confirm its absence
  // independently; an unreadable or live PID still retains ownership.
  return owned.closed && (cage.childPid === undefined || hostProcessExited(cage.childPid));
}
/** How this CLI's tree is held for Stop: a Windows job (every process it creates is in it) or nothing beyond the root. */
export function cliContainment(child: ChildProcess): "job" | "none" {
  const owned = cliOwnership.get(child);
  return owned?.jobName && !owned.jobRefused ? "job" : "none";
}

/** Windows job route: the job's members other than the launcher and engine, null when the job cannot be read or lacks either. */
export function cliJobExtraPids(child: ChildProcess): number[] | null {
  const owned = cliOwnership.get(child);
  if (!owned?.jobHandle || !owned.pid || !owned.cliPid || owned.exited || owned.stopRequested) return null;
  let pids: number[] | null | undefined;
  try { pids = loadExclusionAddon()?.jobPids?.(owned.jobHandle); } catch { return null; }
  if (!Array.isArray(pids) || !pids.includes(owned.pid) || !pids.includes(owned.cliPid)) return null;
  return pids.filter((pid) => pid !== owned.pid && pid !== owned.cliPid);
}

const engineContainmentError = (reason: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${ENGINE_CONTAINMENT_MESSAGE} (${reason})`), { code: ENGINE_CONTAINMENT_CODE, syscall: "spawn" });
/** S4 power: the block could not be applied, so the turn was not started (design section 2). The message is the section 8 sentence. */
const hostPowerError = (message: string = HOST_POWER_MESSAGE): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code: HOST_POWER_CODE, syscall: "spawn" });

/** Emit a spawn-time failure the way Node does for ENOENT: `error` on the next tick, to listeners the caller attached right
 *  after spawnCli returned. With no listener the sentence goes to the app log instead of becoming an uncaught exception. */
function emitLaunchError(child: ChildProcess, error: NodeJS.ErrnoException): void {
  process.nextTick(() => {
    if (child.listenerCount("error") > 0) child.emit("error", error);
    else if (error.code !== "ENOENT" && error.code !== "EACCES") console.warn(`[procs] ${error.message}`);
  });
}

/** An engine launch refused before anything was started (no addon, no launcher, no job): a child object that reports the refusal
 *  as Node reports ENOENT (error, then exit and close with -2), holds no process and no pid. */
function unstartedLaunch(command: string, args: string[], reason: string | NodeJS.ErrnoException): ChildProcessByStdio<Writable, Readable, Readable> {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: undefined, exitCode: null as number | null, signalCode: null, killed: false, connected: false, spawnfile: command, spawnargs: [command, ...args],
    stdin, stdout, stderr, stdio: [stdin, stdout, stderr, null, null], kill: () => false, ref: () => {}, unref: () => {},
  }) as unknown as ChildProcessByStdio<Writable, Readable, Readable>;
  stdin.on("error", () => {});
  // Owned like any refused launch (cliJobRefused, containment "none"); with no pid there is nothing to stop, so a stop confirms.
  const power = typeof reason !== "string" && reason.code === HOST_POWER_CODE;
  const missing = typeof reason !== "string" && (reason.code === "ENOENT" || reason.code === "EACCES");
  const ownership: CliOwnership = { pid: undefined, platform: process.platform, closed: false, stopped: false, jobRefused: !missing, observations: [], observers: new Set(), ...(power ? { hostPowerRefused: true } : {}), ...(missing ? { engineMissing: true } : {}) };
  cliOwnership.set(child, ownership);
  emitLaunchError(child, typeof reason === "string" ? engineContainmentError(reason) : reason);
  process.nextTick(() => {
    (child as { exitCode: number | null }).exitCode = -2;
    ownership.exited = true;
    child.emit("exit", -2, null);
    stdout.end(); stderr.end();
    ownership.closed = true;
    child.emit("close", -2, null);
  });
  return child;
}

/** A start that failed can leave its output pipes unconnected (Windows: `read ENOTCONN`), and an error on a stream nobody listens to ends
 *  the server with every bot's turn. The child's own `error` and `close` settle the turn; this one is logged, whatever it is. */
function logPipeErrors(cli: string, pipes: ReadonlyArray<unknown>): void {
  for (const pipe of pipes) (pipe as Readable | null | undefined)?.on("error", (error: Error) => console.warn(`[procs] an output pipe of ${cli} failed: ${error.message}`));
}

/** The turn an engine is spawned for. `processStarting` is named even when the turn has none (a warm-up), so a driver cannot forget it. */
export interface EngineTurnSpawn { threadId: string; processStarting: (() => () => void) | undefined }

/** Linux: where the channel of a wrapped tool server is, the entry after bwrap's own three (startWrapped). */
const BWRAP_IPC_FD = BWRAP_STATUS_FD + 1;

// These bundled mounts delegate tools over IPC or HTTP and run under the server's own uid.
const localMcpProxies = new Set([SPAWNED_PROXIES.agents, SPAWNED_PROXIES.memory, SPAWNED_PROXIES.permission,
  SPAWNED_PROXIES.connectors, SPAWNED_PROXIES.remoteMcp, SPAWNED_PROXIES.dweb, SPAWNED_PROXIES.browser,
  SPAWNED_PROXIES.unifiedBrowser, SPAWNED_PROXIES.computer, SPAWNED_PROXIES.hostComputer, SPAWNED_PROXIES.phoneJobs]);

export function spawnCli(
  cli: string,
  args: string[],
  opts: SpawnOptions,
  job?: EngineSpawnJob,
  /** Cloud home only: the Docker client the SERVER itself runs against the owner's own
   * server (vps-computer.ts). It is not an engine turn, holds the home's ssh key and
   * must not go through the turn launcher. The mcp route is reserved for
   * CliMountRelay after dispatcher admission of every server-owned child. */
  mode?: { serverTool: "docker" | "mcp" },
  /** NOLIMITS 1.0.18 (Astra acct5 r1 H2, GrokBuild r1 G1): the thread an engine turn spawns for. The PATH the child gets is
   *  noted for it (noteEnginePath), and the shell scan looks that thread's bare program names up on it. */
  engineTurn?: EngineTurnSpawn,
): ChildProcessByStdio<Writable, Readable, Readable> {
  opts = { ...opts, cwd: programFolderOrThrow({ cwd: opts.cwd }) };
  // NOLIMITS 1.0.18 (GrokBuild #16 close): the env every engine is spawned with is noted here, whichever driver built it and
  // whether or not it went through cloudTurnEnvironment (the owner's captured map handedEngineEnv hands, a driver's own map).
  // Only a code-loading value turns the relief off (engineEnvLoadsCode); the Cloud docker server tool is not an engine.
  if (mode?.serverTool !== "docker") noteEngineEnv(opts.env ?? process.env);
  if (engineTurn !== undefined && mode?.serverTool !== "docker") noteEnginePath(engineTurn.threadId, enginePathFromEnv(opts.env ?? process.env));
  let resolved = resolveCli(cli, args, envSearchPath(opts.env));
  assertSafeCliArgv(resolved);
  // S1: admitted mounts belong to the server, outside the isolated engine uid.
  // Only the relay passes mcp, after validating the entire dispatcher admission.
  const serverMcp = mode?.serverTool === "mcp" && !opts.env?.MURAGE_CLOUD_TURN_ENGINE;
  const proxyIpc = serverMcp && Boolean(opts.env?.MURAGE_RELEASE_INSTANCE);
  const launch = serverMcp || mode?.serverTool === "docker" && cli === "docker" ? null : cloudTurnLaunch(resolved.command, resolved.args, opts.env, opts.cwd);
  if (opts.env?.MURAGE_RELEASE_INSTANCE && (launch || process.platform === "win32" && (!proxyIpc || !job?.name) || job?.hostPower && process.platform !== "win32" && !proxyIpc
    || !Array.isArray(opts.stdio) || !opts.stdio.includes("ipc"))) throw new Error("MEMORY_CONTEXT_REVOKED");
  // A local wrapped engine must exist before even planning/probing the wrapper. Cloud commands
  // belong to the remote host and are resolved there, never against this computer's PATH.
  if (job?.hostPower === true && !launch && mode?.serverTool !== "docker") {
    const pinned = resolveEngineExecutable(cli, opts.env, String(opts.cwd));
    if (!pinned) return unstartedLaunch(resolved.command, resolved.args,
      Object.assign(new Error(`spawn ${cli} ENOENT`), { code: "ENOENT", syscall: "spawn" }));
    resolved = { command: pinned.command, args: [...pinned.args, ...args] };
  }
  const command = launch?.command ?? resolved.command, launchArgs = launch?.args ?? resolved.args;
  // Windows, a job (PIP or engine): the job exists before anything does, the launcher is started and put in the job while it is
  // blocked on its stdin, and only then (the frame) does it start the CLI inside the job (U24 design R2). A launch that cannot
  // be contained is refused (R3): PIP throws PipJobRefusedError (job creation) or returns the ended launcher with
  // cliJobRefused; an engine gets a child whose `error` carries ECONTAIN. Nothing ever runs outside its job.
  // S4 power (design section 2): the block applies to a spawn that carries `hostPower: true`, has no cloud launch and is not the
  // docker server tool. Windows: the launch is refused (EPOWER, before any job) unless the shutdown privileges were removed from the
  // server's token. Mac and Linux: the engine runs under sandbox-exec or bwrap, or a launch that cannot be wrapped is refused.
  const hostPower = job?.hostPower === true && !launch && mode?.serverTool !== "docker";
  if (hostPower && process.platform === "win32" && dropServerShutdownPrivileges().ok !== true) {
    console.warn(`[procs] engine launch refused for ${cli}: the shutdown privileges are still on this server's token`);
    return unstartedLaunch(command, launchArgs, hostPowerError(hostPowerMessage()));
  }
  const planned = hostPower && process.platform !== "win32" && hostPowerPlatform() !== null && !hostPowerTestUnwrapped()
    ? planHostPower(command, launchArgs, proxyIpc && hostPowerPlatform() === "linux" ? { ...opts.env, NODE_CHANNEL_FD: String(BWRAP_IPC_FD), NODE_CHANNEL_SERIALIZATION_MODE: "json" } : opts.env, typeof opts.cwd === "string" ? opts.cwd : opts.cwd?.toString(), job?.noLimitsSession, job?.powerSession)
    : null;
  // An environment gap (host-power.ts hostPowerGap: root, or a verified bwrap this computer refuses a user namespace): the engine
  // runs as an ordinary spawn under the access level, the never-list and the command reader. The cause was logged once.
  // A custom server behind an IPC proxy has no engine command reader to enforce the fallback.
  if (proxyIpc && planned?.kind === "unwrapped") return unstartedLaunch(command, launchArgs, hostPowerError());
  const posixPower = planned?.kind === "unwrapped" ? null : planned;
  if (posixPower?.kind === "refuse") {
    console.warn(`[procs] engine launch refused for ${cli}: ${posixPower.reason}`);
    return unstartedLaunch(command, launchArgs, hostPowerError(hostPowerStubMessage() ?? undefined));
  }
  // Linux: the filter is opened once and hashed through that fd; the same fd is what bwrap reads (no second open by path).
  const powerFilterFd = posixPower?.kind === "bwrap" ? openPowerFilter(posixPower.bpf, posixPower.bpfSha256) : null;
  if (posixPower?.kind === "bwrap" && powerFilterFd === null) {
    console.warn(`[procs] engine launch refused for ${cli}: ${posixPower.bpf} is not the pinned power filter`);
    return unstartedLaunch(command, launchArgs, hostPowerError());
  }
  const contained = process.platform === "win32" && job?.name !== undefined && !launch;
  const forEngine = contained && job!.name!.startsWith("Local\\murage-pip-eng-");
  let pipJob: NativeHandle | undefined;
  let launcher: string | null = null;
  if (contained) {
    launcher = launcherPath();
    if (launcher === null) {
      if (forEngine) { console.warn(`[procs] engine launch refused for ${cli}: no job launcher file in this build (${SPAWNED_PROXIES.jobLauncher})`); return unstartedLaunch(command, launchArgs, "launcher file missing"); }
      throw new PipJobRefusedError("launcher");
    }
    try { pipJob = createPipJob(job!.name!); }
    catch (error) {
      if (!forEngine) throw error;
      // (1b): the exact cause reaches server.log (and so Export diagnostics): the addon load error or the job create error.
      console.warn(`[procs] engine launch refused for ${cli}: the job could not be created: ${(error as PipJobRefusedError).reason ?? "job"} (${error instanceof Error ? error.message : String(error)})`);
      return unstartedLaunch(command, launchArgs, "job create: " + ((error as PipJobRefusedError).reason ?? "job"));
    }
  }
  const { stdio, closeStdin } = launchStdio(opts.stdio);
  const rest: SpawnOptions = { ...opts };
  delete rest.detached;
  delete rest.windowsHide;
  const start = () => spawn(command, [...launchArgs], withHideInherit({
    ...rest,
    stdio,
    // Cloud home: the launcher itself gets a fixed PATH and cwd and four pipes;
    // the turn's env (handed pins included) rides the request on fd 3, and
    // stdin stays a pipe as Rule 74c requires.
    ...(launch ? { env: { PATH: "/usr/bin:/bin" }, cwd: "/", stdio: ["pipe", "pipe", "pipe", "pipe"] as SpawnOptions["stdio"] } : {}),
    // posix: a new session (setsid), so neither the CLI nor any descendant has
    // a controlling terminal (Rule 74c), and its own process group, so
    // kill(-pid) reaps child MCP servers. win32: a hidden console of its own
    // (CREATE_NO_WINDOW, every stdio piped), never DETACHED_PROCESS: a console
    // descendant of a console-less process would get a new visible console.
    // PIP and engine turns on Windows use a named job through the launcher; other Windows CLIs use taskkill /T.
    ...(process.platform === "win32" ? { windowsHide: true } : { detached: true }),
  })) as ChildProcessByStdio<Writable, Readable, Readable>;
  // The launcher: the server's own Node (process.execPath run as Node) with a fixed environment, the CLI's argv after "--",
  // the turn's cwd and stdio, and a fourth pipe for its one-line report. It executes nothing of the turn's before the frame.
  const startLauncher = () => spawn(process.execPath, [launcher!, "--", command, ...launchArgs], withHideInherit({
    cwd: opts.cwd,
    env: launcherEnvironment(),
    stdio: [...(stdio as Array<unknown>).slice(0, 3), "pipe", ...(proxyIpc ? ["ipc"] : [])] as StdioOptions,
    windowsHide: true,
  })) as ChildProcessByStdio<Writable, Readable, Readable>;
  // Linux: the shipped bwrap, its own fixed environment (PATH only), the turn's three pipes, the filter's fd, the --args pipe and
  // the status pipe (fd 5, --json-status-fd),
  // nothing else of the caller's options (design section 4). Every bwrap option, the turn environment's --setenv pairs among them,
  // is written to the --args pipe and never put on bwrap's argv: /proc/<pid>/cmdline is world-readable for the life of the turn.
  // bwrap reads the pipe to its end and closes it before it starts the engine. macOS: sandbox-exec with the spawn's own stdio, cwd
  // and environment (section 5).
  const startWrapped = (): ChildProcessByStdio<Writable, Readable, Readable> => {
    if (posixPower?.kind === "seatbelt") return spawn(posixPower.command, [...posixPower.args], withHideInherit({ ...rest, stdio, detached: true })) as ChildProcessByStdio<Writable, Readable, Readable>;
    const plan = posixPower as Extract<NonNullable<typeof posixPower>, { kind: "bwrap" }>;
    const fd = powerFilterFd!;
    try {
      const pipes = (stdio as Array<unknown>).slice(0, 3);
      const wrappedStdio = [...pipes, ...Array(Math.max(0, BWRAP_SECCOMP_FD - pipes.length)).fill("ignore"), fd, ...Array(Math.max(0, BWRAP_ARGS_FD - BWRAP_SECCOMP_FD - 1)).fill("ignore"), "pipe", ...Array(Math.max(0, BWRAP_STATUS_FD - BWRAP_ARGS_FD - 1)).fill("ignore"), "pipe",
        // Murage's wrapper around the owner's own server talks to this server on Node's channel: bwrap hands the fd on, and the name of it goes with the turn's environment
        ...(proxyIpc ? ["ipc"] : [])] as StdioOptions;
      const wrapped = spawn(plan.command, [...plan.args], withHideInherit({ env: plan.env, cwd: opts.cwd, stdio: wrappedStdio, detached: true })) as ChildProcessByStdio<Writable, Readable, Readable>;
      const argsPipe = wrapped.stdio[BWRAP_ARGS_FD] as Writable | null;
      if (argsPipe) {
        // A bwrap that exits before reading it ends the pipe (EPIPE): that exit is the refusal read at close, not an error here.
        argsPipe.on("error", () => {});
        argsPipe.end(plan.argsData, () => argsPipe.destroy());
      }
      return wrapped;
    } finally { closePowerFilter(fd); }
  };
  // The turn's closing debt is booked before the engine can run, so a crash in between leaves one too many, never one too few.
  let startThrew: (() => void) | undefined;
  try { startThrew = engineTurn?.processStarting?.(); }
  catch (error) {
    if (powerFilterFd !== null) closePowerFilter(powerFilterFd);
    if (pipJob) closePipJob(pipJob);
    throw error;
  }
  let child: ChildProcessByStdio<Writable, Readable, Readable>;
  try { child = heldStep(serverMcp ? "spawn.mount" : mode?.serverTool === "docker" ? "spawn.docker" : "spawn.engine",
    pipJob ? startLauncher : posixPower ? startWrapped : start); }
  catch (error) { startThrew?.(); throw error; }
  logPipeErrors(cli, [child.stdout, child.stderr, pipJob ? (child.stdio as Array<unknown> | undefined)?.[3] : null]); // 3: the launcher's report
  // The assignment is the next synchronous call after spawn() and completes before spawnCli returns. The launcher is blocked on
  // its stdin until the frame, so a refused assignment (the addon could not open or assign it; it has then ended it with
  // PIP_JOB_REFUSAL where it could) ends a process that started nothing: it is ended here too through Node's own handle, its
  // stdin destroyed unwritten, and the launch is refused (cliJobRefused; an engine's child also reports ECONTAIN). A start that
  // failed outright (no pid) is refused the same way: its `error` reports it.
  let jobRefused = false;
  if (pipJob && (child.pid === undefined || !assignPipJob(pipJob, child.pid))) {
    const started = child.pid !== undefined;
    closePipJob(pipJob);
    pipJob = undefined;
    jobRefused = true;
    if (started) {
      try { child.kill(); } catch { /* the addon's terminate, or already gone */ }
      try { child.stdin?.destroy(); } catch { /* nothing is written to a refused launcher */ }
    }
    if (forEngine) emitLaunchError(child, engineContainmentError(started ? "job assign failed" : "launcher did not start"));
    console.warn(`[procs] ${forEngine ? "engine" : "PIP"} launch refused for ${cli}: ${started ? `the launcher (pid ${child.pid}) could not be put in its job (jobAssign failed)` : "the launcher did not start (no pid)"}`);
  }
  if (pipJob) {
    // In the job: the frame releases the launcher, which starts the CLI as a job member. The driver's prompt follows in the same
    // pipe, in order; the launcher reads exactly the frame and the CLI inherits the rest.
    child.stdin?.write(launcherFrame(opts.env, typeof opts.cwd === "string" ? opts.cwd : opts.cwd?.toString(), proxyIpc));
    const report = Array.isArray(child.stdio) ? (child.stdio as Array<unknown>)[3] as Readable | null | undefined : undefined;
    if (report) {
      let line = "";
      let done = false;
      report.on("error", () => {});
      report.on("data", (chunk: Buffer) => {
        if (done) return;
        line += chunk.toString("utf8");
        const end = line.indexOf("\n");
        if (end < 0) { if (line.length > 4096) done = true; return; }
        done = true;
        try {
          const parsed = JSON.parse(line.slice(0, end)) as { pid?: unknown; error?: { code?: unknown; syscall?: unknown; path?: unknown } };
          if (typeof parsed.pid === "number") { const owned = cliOwnership.get(child); if (owned) owned.cliPid = parsed.pid; }
          else if (parsed.error) {
            const code = typeof parsed.error.code === "string" ? parsed.error.code : "ESPAWN";
            const path = typeof parsed.error.path === "string" ? parsed.error.path : command;
            const error = Object.assign(new Error(`spawn ${path} ${code}`), { code, syscall: "spawn", path, spawnargs: launchArgs }) as NodeJS.ErrnoException;
            if (child.listenerCount("error") > 0) child.emit("error", error); else console.warn(`[procs] ${error.message}`);
          }
        } catch { /* a report that is not the launcher's: ignored */ }
      });
    }
  }
  if (closeStdin && !jobRefused) child.stdin?.end();

  if (launch) {
    registerCloudTurnUnit(child.pid, launch.unit); // so the Cloud process hooks find the turn's scope without /proc
    const requestPipe = child.stdio[3] as Writable;
    requestPipe.on("error", () => {});
    requestPipe.end(launch.request);
  }

  // A write to a dying child's stdin fails differently per platform, and one
  // of the ways is fatal. On POSIX the kill is synchronous, the stream is
  // already destroyed by the time anything writes, and the write throws into
  // the caller's try/catch. On Windows killCliTree goes through taskkill — a
  // subprocess — so there is a window where the child is dead but its pipe is
  // not, and a write during it errors *asynchronously* on the stream. No
  // driver listens for that, an unlistened stream error is an uncaught
  // exception, and the whole harness exits over one dead CLI. The error
  // carries no information the drivers don't already get from `close`, which
  // is where every one of them settles the turn — so it is swallowed, not
  // logged.
  child.stdin?.on("error", () => {});
  // The job name stays with a refused launch too (its refusal and its confirmation read it: a refused launcher was never a
  // member, so its own exit is what confirms it).
  const jobName = job?.name;
  const ownership: CliOwnership = { pid: child.pid, platform: process.platform, jobName, jobHandle: pipJob, closed: false, stopped: false, observations: [], observers: new Set(), ...(jobRefused ? { jobRefused } : {}) };
  if (posixPower?.kind === "bwrap") ownership.bwrap = { root: child.pid ? hostProcessIdentity(child.pid) : undefined };
  cliOwnership.set(child, ownership);
  // Linux: the bwrap stage is judged by a positive sign, never by its stderr. bwrap writes `{ "exit-code": N }` to its status fd
  // only when the engine's execvp succeeded; a wrapped run that closes without that record never started the engine, whatever it
  // printed. That covers bwrap's own refusals ("bwrap: ..."), a dynamic loader that could not start bwrap at all
  // ("<path>/bwrap: ... GLIBC_2.38 not found"), an exec failure of bwrap itself and a failed execvp of the engine: each is the
  // EPOWER refusal, and nothing ever runs the engine outside the cage. A run Murage itself stopped is a stop, not a refusal.
  // macOS: sandbox-exec names itself on stderr, which the engine has not written to yet. The driver reads hostPowerRefused() when
  // the child closes (design sections 2 and 8). Both listeners are the first on `close`: the last bytes can follow the exit.
  if (posixPower?.kind === "bwrap") {
    const status = (child.stdio as Array<unknown>)[BWRAP_STATUS_FD] as Readable | null | undefined;
    let record = "";
    const take = (chunk: Buffer | string) => {
      if (record.length < 64 * 1024) record += chunk.toString();
      const cage = ownership.bwrap!;
      if (cage.childPid === undefined) {
        for (const line of record.split("\n")) {
          try {
            const pid: unknown = JSON.parse(line)?.["child-pid"];
            if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) { cage.childPid = pid; break; }
          } catch { /* incomplete status record; the next chunk retries it */ }
        }
      }
      pinBwrapInit(ownership);
    };
    status?.on("error", () => {});
    status?.on("data", take);
    let firstErr = "";
    const takeErr = (chunk: Buffer | string) => { firstErr += chunk.toString(); if (firstErr.length >= 200) child.stderr?.off("data", takeErr); };
    child.stderr?.on("data", takeErr);
    child.once("close", (code, signal) => {
      status?.off("data", take);
      child.stderr?.off("data", takeErr);
      if (bwrapEngineStarted(record)) return;
      if (ownership.stopRequested || ownership.stopped) return;
      ownership.hostPowerRefused = true;
      console.warn(`[procs] engine launch refused for ${cli}: ${bwrapEarlyExitMessage(signal ?? `exit ${String(code)}`, firstErr, posixPower.command)}`);
      // bwrap said it was refused a user namespace (perhaps before the start-up probe answered). That stderr alone decides
      // nothing: it asks for the same independent probe, and only the probe can record the gap so the next turn runs.
      if (usernsDenied(firstErr)) void reprobeHostPowerEnvironment();
    });
  } else if (posixPower && child.stderr) {
    let prefix = "";
    const take = (chunk: Buffer | string) => {
      prefix = (prefix + chunk.toString()).slice(0, 1024);
      if (prefix.length >= 1024) child.stderr.off("data", take);
    };
    child.stderr.on("data", take);
    const refusalKey = seatbeltLaunchKey(cli, args);
    child.once("close", (code) => {
      child.stderr.off("data", take);
      if (code === 0) seatbeltRefusalLogged.delete(refusalKey);
      if (code !== 0 && wrapperEngineMissingText(prefix)) {
        ownership.engineMissing = true;
        noteEngineMissing(cli, opts.env, String(opts.cwd));
      } else if (code !== 0 && wrapperRefusalText(prefix)) {
        ownership.hostPowerRefused = true;
        // The stderr text proves nothing about sandbox-exec once the engine runs (the engine and its tools write to it too), so
        // it only asks for a re-probe of this exact profile; see recordSeatbeltLaunchRefusal.
        if (posixPower.kind === "seatbelt") recordSeatbeltLaunchRefusal(posixPower.args[1]!, job?.powerSession ?? job?.noLimitsSession, `launch exit ${String(code)}: ${prefix}`);
        if (!seatbeltRefusalLogged.has(refusalKey)) {
          seatbeltRefusalLogged.add(refusalKey);
          const detail = redactSecretsInText(prefix).replace(/[\r\n\x00-\x1f]+/g, " ").trim();
          console.warn(`[procs] engine launch refused for ${cli}: sandbox-exec could not apply the power block: ${detail}`);
        }
      }
    });
  }
  recordProcessHandle(child, [command, ...launchArgs].join(" "), opts.env,
    proxyIpc && cli === process.execPath && localMcpProxies.has(args[0] ?? ""));
  if (!mode && !launch) noteEngineStarted(child); // the server's own docker client and the owner's tool servers are no engines
  // As the 1.0.2 supervisor did when its CLI exited: closing the last handle ends every process the CLI left in the job. On the
  // root's `exit`, not `close`: a descendant that inherited stdout or stderr keeps the streams (and so `close`) open until the job
  // ends it, and waiting for `close` would wait for that descendant forever.
  child.once("exit", () => {
    ownership.exited = true;
    // :25508. A detached helper can hold the pipes long after the reap, and the group's number can be reused once its members are
    // gone. At reap: retire the number on a reused pid or ESRCH (as rootGroup does); otherwise it is still ours, so record its
    // members, and every later Stop signals it only while one of them lives (rootGroup, delayedRetry). Nothing is signalled or
    // reported here: the driver's own stop stays the one owner-visible attempt.
    const pid = ownership.pid;
    if (ownership.platform === "linux" && pid !== undefined && !ownership.treeGone && (child.exitCode !== null || child.signalCode !== null)) {
      if (!hostProcessExited(pid)) ownership.treeGone = true;
      else try { process.kill(-pid, 0); (ownership.groupsLeft ??= new Map()).set(pid, groupMembers(pid)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") ownership.treeGone = true; }
    }
    if (pipJob) closePipJob(pipJob);
  });
  child.once("close", () => {
    ownership.closed = true;
    if (pipJob) closePipJob(pipJob);
    // Root close keeps ownership of POSIX group members and Windows job
    // members until the corresponding tree confirmation finishes.
    if (ownership.platform !== "win32" || ownership.jobName) void awaitCliTreeStopped(child);
    // A wrapper can close before a namespace finishes exiting. Keep the late
    // confirmation observable even if the ordinary stop budget expires first.
    if (ownership.bwrap && !bwrapNamespaceGone(ownership) && !ownership.lateConfirmationTimer) {
      const deadline = Date.now() + CLI_LATE_CONFIRM_MS;
      let delay = 100;
      const poll = () => {
        ownership.lateConfirmationTimer = undefined;
        if (ownership.stopped) return;
        if (Date.now() >= deadline) {
          observeCliStop(ownership, { route: "already_exited", result: "failed", errno: "ETIMEDOUT" });
          console.warn(`[procs] namespace stop for pid ${ownership.pid} remains unconfirmed after ${CLI_LATE_CONFIRM_MS} ms; ownership retained`);
          return;
        }
        if (bwrapNamespaceGone(ownership)) void awaitCliTreeStopped(child);
        delay = Math.min(delay * 2, 2_000);
        ownership.lateConfirmationTimer = setTimeout(poll, Math.min(delay, deadline - Date.now()));
        ownership.lateConfirmationTimer.unref?.();
      };
      ownership.lateConfirmationTimer = setTimeout(poll, delay);
      ownership.lateConfirmationTimer.unref?.();
    }
  });
  return child;
}

/** S4 power: true when this wrapped launch was not started because the block could not be applied: the pid-less EPOWER child, or
 *  a bwrap whose run ended with no sign the engine was exec'd (its status fd), or a sandbox-exec that exited with its own refusal. Read it at `exit`/`close`; the driver
 *  shows HOST_POWER_MESSAGE and withdraws the prompt's delivery (turn-attribution notWritten). */
export function hostPowerRefused(child: ChildProcess): boolean {
  return cliOwnership.get(child)?.hostPowerRefused === true;
}
export { HOST_POWER_CODE, HOST_POWER_MESSAGE };
/** The owner-facing refusal: Windows component block, long TMPDIR, or the generic section 8 sentence. */
export const hostPowerMessage = (): string => process.platform === "win32" && exclusionAddonBlockedByWindows()
  ? HOST_POWER_MESSAGE_WINDOWS_BLOCKED : hostPowerStubMessage() ?? HOST_POWER_MESSAGE;

/** Windows PIP: true when spawnCli could not put this CLI in its job, ended it and refused the run (the caller reads it as the
 *  PIP_JOB_REFUSAL path, whatever exit code the ended CLI reports). */
export function cliJobRefused(child: ChildProcess): boolean {
  return cliOwnership.get(child)?.jobRefused === true;
}

/** One event-loop turn (ALL.eld250 B9): a status probe's spawn (`--version`, the container runtime's status) runs in its own macrotask
 * instead of the task that asked for it, so the start-up engine snapshot scan no longer spawns inside the pre-listen task. The awaiter waits
 * one turn more; nothing is reordered against stored state (the probes write nothing). */
export function nextTask(): Promise<void> { return new Promise(resolve => setImmediate(resolve)); }

/** A probe's time limit is about the program's silence, and a timer runs before the pipes are read: after a blocked event loop or a sleeping
 * computer it fires with the answer already waiting. So the pipes are read first (a few turns: output, its end, the exit), then `stop` decides. */
function atProbeDeadline(ms: number, stop: () => void): ReturnType<typeof setTimeout> {
  const read = (turns: number): void => { if (turns === 0) stop(); else setImmediate(read, turns - 1); };
  return setTimeout(read, ms, 5);
}

export function execCli(
  cli: string,
  args: string[],
  opts: ExecFileOptions & { absoluteExecutable?: boolean },
  cb: (err: Error | null, stdout: string, stderr?: string) => void,
): void {
  opts = { ...opts, cwd: opts.cwd ?? probeFolder() };
  // NOLIMITS 1.0.18 (GrokBuild r1 G7): a probe run with a caller's env is noted like an engine spawn (only a code-loading
  // value turns the relief off)
  noteEngineEnv(opts.env ?? process.env);
  // Environment probes pass an already pinned executable. Never let CLI
  // resolution select a PATH shadow or a PATHEXT/shim substitute for it.
  if (opts.absoluteExecutable && !(process.platform === "win32" ? windowsPath.isAbsolute(cli) : isAbsolute(cli))) {
    queueMicrotask(() => cb(Object.assign(new Error("Probe executable is not absolute"), { code: "EUNPINNEDPROBE" }), "", ""));
    return;
  }
  if (process.env.MURAGE_CLOUD_ROLE === "home") {
    let child: ReturnType<typeof spawnCli>;
    try { child = spawnCli(cli, args, { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { queueMicrotask(() => cb(error instanceof Error ? error : new Error(String(error)), "", "")); return; }
    let stdout = "", stderr = "", done = false;
    const finish = (error: Error | null) => { if (done) return; done = true; clearTimeout(timer); cb(error, stdout, stderr); };
    const timer = atProbeDeadline(opts.timeout || 8000, () => { if (done) return; killCliTree(child); finish(Object.assign(new Error("Cloud CLI probe timed out"), { killed: true })); });
    const receive = (stream: "out" | "err", data: Buffer) => {
      if (stream === "out") stdout += data.toString(); else stderr += data.toString();
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > (opts.maxBuffer ?? 1024 * 1024)) {
        killCliTree(child); finish(new Error("Cloud CLI probe output limit exceeded"));
      }
    };
    child.stdout.on("data", data => receive("out", data));
    child.stderr.on("data", data => receive("err", data));
    child.once("error", finish);
    child.once("close", code => finish(code === 0 ? null : new Error("Cloud CLI probe failed")));
    child.stdin.end();
    return;
  }
  // Version probes resolve on the handed PATH (isolation-cache.ts engineLaunchFile).
  // Environment probes instead run their already pinned absolute file verbatim.
  const resolved = opts.absoluteExecutable ? { command: cli, args } : resolveCli(cli, args, envSearchPath(opts.env));
  try {
    assertSafeCliArgv(resolved);
  } catch (error) {
    queueMicrotask(() => cb(error instanceof Error ? error : new Error(String(error)), "", ""));
    return;
  }
  // execFile cannot start a new session (it drops `detached`), so this is
  // execFile's contract on spawn: all three stdio piped, stdin closed at once
  // (no caller writes to it), output bounded by maxBuffer, the run bounded by
  // timeout. posix: a new session, so the probe and every descendant have no
  // controlling terminal, and a timeout or overflow stops the whole group;
  // win32: a hidden console, never detached (Rule 74c, as spawnCli).
  const win32 = process.platform === "win32";
  const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
  const killSignal = opts.killSignal ?? "SIGTERM";
  let child: ChildProcess;
  try {
    child = spawn(resolved.command, [...resolved.args], withHideInherit({
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(win32 ? {} : { detached: true }),
    }));
  } catch (error) {
    queueMicrotask(() => cb(error instanceof Error ? error : new Error(String(error)), "", ""));
    return;
  }
  child.stdin?.on("error", () => {});
  logPipeErrors(cli, [child.stdout, child.stderr]);
  child.stdin?.end();
  const out: Buffer[] = [], err: Buffer[] = [];
  // `killed` records our timeout/overflow stop only, never an outside signal.
  let bytes = 0, killed = false, overflow = false, stderrTruncated = false, settled = false;
  let cleanup: ChildProcess | undefined;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (killed || settled) return;
    killed = true;
    // The stop settles at once and destroys both pipes (1.0.8), so stderr that
    // had not ended is cut here, even when stdout spent the budget: the
    // redactor then treats its tail as incomplete.
    if (child.stderr && !child.stderr.readableEnded) stderrTruncated = true;
    const failure = Object.assign(new Error(overflow ? "Probe output limit exceeded" : "Probe timed out"), { killed: true, ...(overflow ? { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" } : {}) });
    const complete = () => {
      if (cleanupTimer) clearTimeout(cleanupTimer);
      if (win32) { try { child.kill(killSignal); } catch { /* root already ended */ } }
      child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy();
      finish(failure);
    };
    const pid = child.pid;
    if (win32 && pid) {
      // Resolve from the server's Windows directory, never from the handed PATH.
      const root = process.env.SystemRoot || process.env.WINDIR;
      if (!root || !windowsPath.isAbsolute(root)) { try { child.kill(); } catch {} complete(); return; }
      try {
        cleanup = spawn(windowsPath.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore" });
        cleanupTimer = setTimeout(() => { try { cleanup?.kill(); } catch {} complete(); }, 1_000);
        cleanup.once("error", complete);
        cleanup.once("exit", complete);
      } catch { complete(); }
      return;
    }
    if (pid) { try { process.kill(-pid, killSignal); } catch { try { child.kill(killSignal); } catch {} } }
    complete();
  };
  const take = (into: Buffer[]) => (chunk: Buffer) => {
    if (killed || settled) {
      if (overflow && into === err) stderrTruncated = true;
      return;
    }
    bytes += chunk.length;
    if (bytes > maxBuffer) {
      overflow = true;
      if (into === err) stderrTruncated = true;
      stop();
      return;
    }
    into.push(chunk);
  };
  child.stdout?.on("data", take(out));
  child.stderr?.on("data", take(err));
  const timer = opts.timeout && opts.timeout > 0 ? atProbeDeadline(opts.timeout, stop) : undefined;
  const finish = (error: Error | null) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    // The budget covers both streams. Only discarded stderr chunks make its capture incomplete.
    if (error) Object.assign(error, { stderrTruncated });
    cb(error, Buffer.concat(out).toString("utf8"), Buffer.concat(err).toString("utf8"));
  };
  child.once("error", (error) => { if (!killed) finish(error); });
  child.once("close", (code, signal) => {
    if (killed) return;
    if (code === 0 && !killed) return finish(null);
    const error = Object.assign(
      new Error(overflow ? "stdout or stderr maxBuffer length exceeded" : `Command failed: ${[resolved.command, ...resolved.args].join(" ")}`),
      { code: overflow ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" : code, killed, signal, cmd: [resolved.command, ...resolved.args].join(" ") },
    );
    finish(error);
  });
}

/** The synchronous form of execCli for an already pinned absolute executable: a session of its own on posix (no controlling
 *  terminal), a hidden console on win32 (never detached), all three stdio piped with stdin closed at once, output bounded by
 *  maxBuffer, the run bounded by timeout. A relative path is refused unrun. */
export function execCliSync(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv | Readonly<Record<string, string>>; timeout: number; maxBuffer: number },
): SpawnSyncReturns<Buffer> {
  // NOLIMITS 1.0.18 (GrokBuild r1 G7): the env this probe really gets (a copy of opts.env, empty without one) is noted
  noteEngineEnv({ ...opts.env });
  if (!(process.platform === "win32" ? windowsPath.isAbsolute(command) : isAbsolute(command))) {
    const error = Object.assign(new Error("Probe executable is not absolute"), { code: "EUNPINNEDPROBE" });
    return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: null, signal: null, error };
  }
  return spawnSync(command, [...args], withHideInherit({
    cwd: opts.cwd ?? probeFolder(), env: { ...opts.env }, timeout: opts.timeout, maxBuffer: opts.maxBuffer, input: "", stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true, ...(process.platform === "win32" ? {} : { detached: true }),
  }));
}

// S4 power (1.0.9 environment gap): the probe's one bwrap run goes through the shared launcher. host-power.ts imports no process
// launcher; its seam is filled here, at load, before any spawnCli or startup probe can run. A launch error, a timeout or an
// overflow is a failed probe (judgeProbe), never a refused turn.
hostPowerProbeDeps.run = (command: string, args: string[]): Promise<ProbeResult> => new Promise((resolve) => {
  execCli(command, args, { ...HOST_POWER_PROBE_RUN, env: { ...HOST_POWER_PROBE_RUN.env }, absoluteExecutable: true }, (error, _stdout, stderr) => {
    const failure = error as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null;
    const code = failure ? (typeof failure.code === "number" ? failure.code : null) : 0;
    resolve({ code, stderr: String(stderr ?? ""), ...(failure?.killed ? { timedOut: true } : {}) });
  });
});
hostPowerProbeDeps.runSync = (command: string, args: string[]): ProbeResult => {
  const result = execCliSync(command, args, HOST_POWER_PROBE_RUN);
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { code: result.error ? null : result.status, stderr: String(result.stderr ?? ""), ...(timedOut ? { timedOut: true } : {}) };
};

export function cliVersionUnanswered(err: Error | null, stdout: string): boolean {
  if (!err) return !stdout?.trim();
  const failure = err as NodeJS.ErrnoException & { killed?: boolean };
  return failure.code === "ETIMEDOUT" || (failure.killed === true && typeof failure.code !== "string");
}

/** Concurrent probes on a busy machine can outlast the timeout, so a CLI that
 * answered before keeps its last version instead of reading as "not installed".
 * A timeout is a killed run with no string error code (a CLI that traps SIGTERM
 * exits with a number; a missing CLI is ENOENT; an overflow is
 * ERR_CHILD_PROCESS_STDIO_MAXBUFFER). Ported from OpenMausBot upstream PR #3433
 * (2da9ee214) and its follow-up 1a6f071b8, Apache-2.0. */
export function cliVersionReader(cli: string): (err: Error | null, stdout: string) => { version: string } | { reason: string; setupAction?: "repair" } {
  let last: string | null = null;
  return (err, stdout) => {
    const version = err ? "" : String(stdout ?? "").trim();
    if (version) return { version: (last = version) };
    const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
    const timedOut = err && cliVersionUnanswered(err, stdout);
    if (timedOut && last) return { version: last };
    if (err && !timedOut && failure?.code !== "ENOENT" && failure?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { reason: `\`${cli}\` did not start when Murage checked its version; check the engine installation`, setupAction: "repair" };
    }
    return { reason: timedOut ? `\`${cli}\` took longer than 8 seconds to answer --version. The machine may be busy; check again.` : `\`${cli}\` CLI not found` };
  };
}

/** The stdio an engine process gets (Rule 74c): stdin is always a pipe, never
 * inherited (a caller that asked to ignore it gets a pipe closed at once);
 * stdout and stderr are pipes unless the caller ignores them. Extra entries
 * (fds past 2) are kept as given. */
function launchStdio(stdio: SpawnOptions["stdio"]): { stdio: StdioOptions; closeStdin: boolean } {
  const given = Array.isArray(stdio) ? stdio : [stdio, stdio, stdio];
  const out = (value: unknown) => (value === "ignore" ? "ignore" : "pipe");
  return {
    stdio: ["pipe", out(given[1]), out(given[2]), ...given.slice(3)] as StdioOptions,
    closeStdin: given[0] === "ignore",
  };
}

/** Human wording for a failed CLI spawn.
 *
 * Node reports these as bare errno strings — "spawn grok ENOENT" — which
 * reads as a crash. On a CLI spawn the common codes mean exactly one thing
 * each, and both are setup problems the user can fix, so say which. The
 * `setup` flag lets the UI offer "Install" instead of a "Retry" that is
 * guaranteed to fail the same way. */
type SpawnFailure = { message: string; setup: boolean };

export function describeSpawnFailure(err: NodeJS.ErrnoException, cli: string): SpawnFailure {
  if (err.code === HOST_POWER_CODE) return { message: err.message || HOST_POWER_MESSAGE, setup: false };
  // the bare sentence: its reason in brackets ("job assign failed") is for the app log, and a prefix would push the remedy past the cut
  if (err.code === ENGINE_CONTAINMENT_CODE) return { message: ENGINE_CONTAINMENT_MESSAGE, setup: false };
  if (err.code === "ENOENT")
    return { message: `\`${cli}\` isn't installed, or isn't on this app's PATH`, setup: true };
  if (err.code === "EACCES" || err.code === "EPERM")
    return { message: `\`${cli}\` isn't executable: check its file permissions`, setup: true };
  if (err.code === "ENAMETOOLONG")
    return {
      message: `\`${cli}\` received too much launch data for Windows; update this provider or pass its prompt through stdin/a file`,
      setup: false,
    };
  return { message: `spawn failed: ${err.message}`, setup: false };
}

/** Which termination route killCliTree chose and what it observed (R1-T8).
 * `requested`/`fallback` mark the route choice; `succeeded`/`failed` its
 * outcome. A succeeded taskkill or delivered SIGTERM is command success, not
 * an observed child exit — only the child's `close` proves that. */
export type StopRoute =
  | "windows_job"
  | "windows_taskkill"
  | "windows_child_kill"
  | "posix_group_sigterm"
  | "posix_child_sigterm"
  | "posix_engine_sigterm"
  | "already_exited";
export type StopRouteResult = "requested" | "succeeded" | "failed" | "fallback";
export interface StopRouteObservation {
  route: StopRoute;
  result: StopRouteResult;
  /** errno code only (e.g. ESRCH); never a message, command path or output. */
  errno?: string;
}
export type StopRouteObserver = (observation: StopRouteObservation) => void;

export interface KillCliTreeDeps {
  platform: NodeJS.Platform;
  execFile: (
    command: string,
    args: string[],
    options: { windowsHide: boolean; timeout?: number; killSignal?: NodeJS.Signals },
    callback: (error: Error | null) => void,
  ) => void;
  killProcess: (pid: number, signal: NodeJS.Signals) => void;
}

const REAL_KILL_DEPS: KillCliTreeDeps = {
  get platform() { return process.platform; },
  execFile: (command, args, options, callback) => { execFile(command, [...args], withHideInherit(options), (error) => callback(error)); },
  killProcess: (pid, signal) => { process.kill(pid, signal); },
};

/** Stop a CLI and every process it spawned (MCP proxies included). The
 * optional observer reports the route; it can never change or break it. */
export function killCliTree(child: ChildProcess, observer?: StopRouteObserver): void {
  const ownership = cliOwnership.get(child);
  if (ownership && (ownership.platform !== "win32" || ownership.jobName)) {
    void stopOwnedCli(child, ownership, observer);
    return;
  }
  if (process.platform !== "win32" && !ownership) {
    // Unknown handles cannot authorize a negative-PID group signal. Keep
    // the exact-child best-effort fallback for existing auxiliary callers.
    try { child.kill("SIGTERM"); } catch { /* no group ownership */ }
    return;
  }
  // U24 design R4: one taskkill per root, ever. A repeat while it is in flight joins it (the first route's delivery time is
  // kept); a repeat after it was delivered, with the root still alive, sends the root kill only.
  if (ownership?.delivering) return;
  if (ownership?.taskkillSent) {
    if (child.exitCode === null && child.signalCode === null) {
      let ok = false;
      try { ok = child.kill(); } catch { /* already gone */ }
      try { observer?.({ route: "windows_child_kill", result: ok ? "succeeded" : "failed" }); } catch { /* diagnostics never affect stop */ }
    }
    return;
  }
  if (ownership) { ownership.taskkillSent = true; deliverTracked(ownership, (done) => killCliTreeWith(child, observer, REAL_KILL_DEPS, done), rootKillWatchdog(child, observer)); }
  else killCliTreeWith(child, observer, REAL_KILL_DEPS);
}

/** U24 design R6: the route watchdog. taskkill is a subprocess; Node kills it at WINDOWS_TASKKILL_CAP_MS, but its callback still
 *  rides later lifecycle events. If the route has not settled delivery WINDOWS_ROUTE_WATCHDOG_MS after the cap, the watchdog
 *  sends the root kill itself and settles delivery, so a Stop is never stuck behind a silent taskkill. */
function rootKillWatchdog(child: Pick<ChildProcess, "exitCode" | "signalCode" | "kill">, observer?: StopRouteObserver): { afterMs: number; fallback: () => void } {
  return {
    afterMs: WINDOWS_TASKKILL_CAP_MS + WINDOWS_ROUTE_WATCHDOG_MS,
    fallback: () => {
      try { observer?.({ route: "windows_child_kill", result: "fallback" }); } catch { /* diagnostics never affect stop */ }
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { const ok = child.kill(); observer?.({ route: "windows_child_kill", result: ok ? "succeeded" : "failed" }); }
      catch { try { observer?.({ route: "windows_child_kill", result: "failed" }); } catch { /* diagnostics */ } }
    },
  };
}

/** Run one termination route and record it as in flight until `done`; with a watchdog, settle it by `afterMs` regardless. */
function deliverTracked(owned: Pick<CliOwnership, "delivering" | "deliveredAt" | "taskkillSent">, start: (done: () => void) => void, watchdog?: { afterMs: number; fallback: () => void }): void {
  let finish!: () => void;
  const delivery = new Promise<void>((resolve) => { finish = resolve; });
  owned.delivering = delivery;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    if (owned.delivering === delivery) { owned.delivering = undefined; owned.deliveredAt = Date.now(); }
    finish();
  };
  if (watchdog) {
    timer = setTimeout(() => { if (finished) return; try { watchdog.fallback(); } finally { done(); } }, watchdog.afterMs);
    timer.unref?.();
  }
  try { start(done); } catch (error) { done(); throw error; }
}

/** Windows, no job (U24 design R6/R7): taskkill is killed at its cap; the watchdog settles delivery a second later at the
 *  latest; the root then has WINDOWS_ROOT_CLOSE_MS from delivery to close; the route's absolute cap is the sum. */
export const WINDOWS_TASKKILL_CAP_MS = 4_000;
export const WINDOWS_ROUTE_WATCHDOG_MS = 1_000;
export const WINDOWS_ROOT_CLOSE_MS = 5_000;
export const WINDOWS_STOP_ROUTE_CAP_MS = WINDOWS_TASKKILL_CAP_MS + WINDOWS_ROUTE_WATCHDOG_MS + WINDOWS_ROOT_CLOSE_MS;
/** Windows job route: how long any caller waits for the job's own answer before reading "not stopped" (the attempt itself
 *  continues: a late empty-job answer still marks the tree stopped and releases every teardown waiter, U24 design R5). */
export const JOB_STOP_CAP_MS = 4_500;

/** Windows without a job: root `close` (every stdio pipe of the root at EOF, so no descendant that inherited them is still
 *  holding them) is what confirms. The close budget counts from delivered termination: taskkill /T is a subprocess and can
 *  take seconds to answer (5 s to refuse with "Access denied" in a session without WMI access), and until it answers, and on
 *  failure the fallback kill went out, nothing has been terminated. A route already in flight (killCliTree's) is joined, not
 *  raced by a second taskkill. Fail-closed: a root that has not closed by then, or a route that never answers by the cap,
 *  reads "not stopped". Exported for tests (the kill route is injected there). */
export function confirmWindowsRootClose(
  child: Pick<ChildProcess, "once" | "off" | "exitCode" | "signalCode" | "kill">,
  owned: { closed: boolean; delivering?: Promise<void>; deliveredAt?: number; taskkillSent?: boolean },
  startRoute: (done: () => void) => void,
  closeMs = WINDOWS_ROOT_CLOSE_MS,
  capMs = WINDOWS_STOP_ROUTE_CAP_MS,
): Promise<boolean> {
  if (owned.closed) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (value: boolean) => { if (settled) return; settled = true; clearTimeout(cap); if (closeTimer) clearTimeout(closeTimer); child.off("close", closed); resolve(value); };
    const closed = () => finish(true);
    const cap = setTimeout(() => finish(false), Math.max(capMs, closeMs));
    // U24: a route that answers after the close landed or the cap fired arms nothing (no stray timer).
    const armClose = () => { if (!settled && !closeTimer) closeTimer = setTimeout(() => finish(false), closeMs); };
    child.once("close", closed);
    const inFlight = owned.delivering;
    if (inFlight) void inFlight.then(armClose);
    // U24 design R6: a route whose callback never comes is settled by the watchdog, which sends the root kill (and says so)
    // before delivery completes and the close budget starts.
    else {
      const watchdog = rootKillWatchdog(child);
      deliverTracked(owned, (done) => startRoute(() => { done(); armClose(); }), { afterMs: watchdog.afterMs, fallback: () => { watchdog.fallback(); armClose(); } });
    }
  });
}

/** What a close deadline must allow for: a termination route of this CLI still in flight (`pending`), or when the last one
 *  finished (`settledAt`). A close budget counts from delivery, not from the request: on Windows the request is a taskkill
 *  subprocess, and a deadline that starts before it returns reads a slow taskkill as a child that would not close. */
export interface StopDelivery { pending: Promise<void> | null; settledAt: number | null }
export function cliStopDelivery(child: ChildProcess): StopDelivery {
  const owned = cliOwnership.get(child);
  return { pending: owned?.delivering ?? null, settledAt: owned?.deliveredAt ?? null };
}

/** Request termination and confirm the owned lifecycle. POSIX requires root
 * close and group disappearance; Windows PIP requires named job confirmation.
 * Other Windows callers retain their root-close and taskkill contract. */
export function awaitCliTreeStopped(child: ChildProcess, termGraceMs = CLI_TERM_GRACE_MS, deadlineMs?: number): Promise<boolean> {
  const ownership = cliOwnership.get(child);
  if (!ownership) return Promise.resolve(false);
  return stopOwnedCli(child, ownership, undefined, termGraceMs, false, deadlineMs);
}

/** CLOSE-STOP-1014: the root's own `close`, once the tree is confirmed stopped. On the Windows job route an empty job confirms the
 *  tree gone before the root's `close` lands (stopOwnedCli waits for nothing after it), and the drivers end a stopped turn on that
 *  close. A caller about to clear its listeners (dispose: quit, restart, reload) waits for it here first, so the turn's end reaches
 *  them. Bounded by WINDOWS_ROOT_CLOSE_MS (every job member is gone, so nothing holds the pipes); true when the close landed.
 *  POSIX confirmation already includes the root close, so it answers at once there. */
export function awaitCliRootClose(child: ChildProcess, closeMs = WINDOWS_ROOT_CLOSE_MS): Promise<boolean> {
  const owned = cliOwnership.get(child);
  if (!owned) return Promise.resolve(false);
  if (owned.closed) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    // registered after the driver's own close handler, so that handler has run (and settled the turn) when this resolves
    const finish = (landed: boolean) => { clearTimeout(timer); child.off("close", onClose); resolve(landed); };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(owned.closed), closeMs);
    timer.unref?.();
    child.once("close", onClose);
  });
}

/** Like awaitCliTreeStopped, but with no SIGTERM grace: a stop already in
 * flight (the child's own close started one) is escalated at once, so the
 * whole tree is killed now instead of when that stop's grace runs out. */
export function forceCliTreeStopped(child: ChildProcess, deadlineMs = CLI_CONFIRM_CAP_MS): Promise<boolean> {
  const ownership = cliOwnership.get(child);
  if (!ownership) return Promise.resolve(false);
  return stopOwnedCli(child, ownership, undefined, 0, true, deadlineMs);
}

function markStopped(owned: CliOwnership): void {
  clearTimeout(owned.lateConfirmationTimer);
  owned.lateConfirmationTimer = undefined;
  owned.stopped = true;
  owned.resolveStopped?.(true);
}

function observeCliStop(owned: CliOwnership, observation: StopRouteObservation): void {
  owned.observations.push(observation);
  for (const listener of owned.observers) {
    try { listener(observation); } catch { /* diagnostics never affect stop */ }
  }
}

function stopOwnedCli(child: ChildProcess, owned: CliOwnership, observer?: StopRouteObserver, termGraceMs = CLI_TERM_GRACE_MS, force = false, deadlineMs?: number): Promise<boolean> {
  if (observer && !owned.observers.has(observer)) {
    owned.observers.add(observer);
    for (const observation of owned.observations) {
      try { observer(observation); } catch { /* diagnostics never affect stop */ }
    }
  }
  // U24 design R5: on the Windows job route every caller, the first and every one that joins, reads the answer by
  // JOB_STOP_CAP_MS while the attempt itself continues (a late empty-job answer still marks the tree stopped).
  const jobCap = owned.platform === "win32" && owned.jobName && !owned.jobRefused ? JOB_STOP_CAP_MS : undefined;
  const view = jobCap === undefined ? deadlineMs : Math.min(deadlineMs ?? jobCap, jobCap);
  if (owned.stopping) {
    if (force) { try { owned.escalate?.(); } catch { /* confirmation still decides */ } }
    // Joined, not restarted: this caller still gets its own deadline.
    return callerView(owned.stopping, view);
  }
  if (owned.stopped) return Promise.resolve(true);
  const pid = owned.pid;
  if (pid === undefined) return Promise.resolve(true); // failed spawn
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || child.pid !== pid) return Promise.resolve(false);
  owned.stopRequested = true;
  owned.observations = [];
  const observe: StopRouteObserver = (observation) => observeCliStop(owned, observation);
  const run = async () => {
    if (owned.platform === "win32") {
      if (owned.jobName) {
        const jobName = owned.jobName;
        const rootGone = () => owned.exited === true || owned.closed || child.exitCode !== null || child.signalCode !== null;
        if (owned.jobRefused) {
          // A refused launcher was never a job member and started nothing (no frame): its own exit is what confirms it. It was
          // ended by the addon and through Node's handle at refusal; this only observes.
          observe({ route: "windows_child_kill", result: "requested" });
          if (rootGone()) return true;
          return new Promise<boolean>(resolve => {
            // T9b: a refused launcher still running after CLI_FORCE_WAIT_MS is said in the app log, by pid.
            const overdue = setTimeout(() => { if (!rootGone()) console.warn(`[procs] a refused launcher (pid ${pid}) is still running ${CLI_FORCE_WAIT_MS} ms after it was ended; its exit is still awaited`); }, CLI_FORCE_WAIT_MS);
            overdue.unref?.();
            const onExit = () => { clearTimeout(timer); clearTimeout(overdue); child.off("exit", onExit); child.off("close", onExit); resolve(true); };
            const timer = setTimeout(() => { clearTimeout(overdue); child.off("exit", onExit); child.off("close", onExit); resolve(rootGone()); }, termGraceMs + CLI_FORCE_WAIT_MS);
            child.once("exit", onExit);
            child.once("close", onExit);
            try { child.kill(); } catch { /* already gone */ }
          });
        }
        owned.escalate = () => { void stopWindowsJob(jobName, CLI_FORCE_WAIT_MS); };
        // U24 design R5: terminate the job and confirm on its own count. Every member, the launcher and the CLI included, is in
        // the job before its first instruction (R2), so an empty job is the whole tree gone: nothing is waited for after it.
        // The root's exit and close arrive on their own; a root still reported alive after the empty answer gets the root kill
        // (its handle closes the job then, the same way the supervisor's exit did).
        observe({ route: "windows_job", result: "requested" });
        const emptied = await stopWindowsJob(jobName, termGraceMs + CLI_FORCE_WAIT_MS);
        observe({ route: "windows_job", result: emptied ? "succeeded" : "failed" });
        if (emptied && !rootGone()) { observe({ route: "windows_child_kill", result: "fallback" }); try { child.kill(); } catch { /* already gone */ } }
        return emptied;
      }
      // Windows without a job keeps EXACTLY the 1.0.1 stop semantics: one
      // `taskkill /PID <pid> /T /F` while the root is known alive, root close
      // is what confirms, and a closed root is never re-targeted by its retained
      // PID (the number may belong to an unrelated process by then). Proving
      // that every Windows descendant has stopped needs owned job handles; that
      // arrives with the native Job Object lane, not here.
      if (owned.closed) return true;
      // U24 design R4: a root whose one taskkill already went out gets the root kill only, never a second taskkill.
      return confirmWindowsRootClose(child, owned, (done) => {
        if (owned.taskkillSent) { rootKillWatchdog(child, observe).fallback(); done(); return; }
        owned.taskkillSent = true;
        killCliTreeWith(child, observe, REAL_KILL_DEPS, done);
      });
    }
    bwrapProcesses(owned);
    const reaped = () => child.exitCode !== null || child.signalCode !== null;
    // :24055. Never start following a session after reap, even if a helper still holds the pipes.
    let session = !reaped();
    const delayedRetry = owned.platform === "linux" && reaped() && !!owned.groupsLeft;
    const groupsLeft = owned.groupsLeft ??= new Map<number, HostProcessIdentity[]>();
    const checkGroups = (value: NodeJS.Signals | 0 = 0) => {
      if (owned.platform !== "linux") return true;
      if (!reaped() || session) session = trackCliGroups(pid, reaped(), session, groupsLeft);
      for (const [pgid, members] of groupsLeft) {
        if (pgid === pid) continue; // rootGroup handles this number, including the first ESRCH
        try {
          // A lost identity permits only a disappearance probe, never a signal or a successful Stop.
          process.kill(-pgid, value && hostGroupOwned(pgid, members) ? value : 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") groupsLeft.delete(pgid);
        }
      }
      return groupsLeft.size === (groupsLeft.has(pid) ? 1 : 0);
    };
    // ACCEPTED RESIDUAL (MAIN-RULING :25284 on :25267, :25309): every signal to the engine's own group number goes through
    // rootGroup, which is checked directly before it. The number is not signalled again after the first ESRCH on it (from any
    // signal, the probe included), nor once Node reaped the engine and its pid names a live process again (a group of ours keeps
    // its number from being handed out). So a foreign group is reached only if its last member exits, pids wrap to it and the new
    // process leads a group, all between two looks. Linux does not hand out a number still in use as a group.
    const rootGroup = (value: NodeJS.Signals | 0) => {
      if (!owned.treeGone && reaped() && !hostProcessExited(pid)) owned.treeGone = true;
      if (owned.treeGone) throw Object.assign(new Error("the engine's group number is not ours any more"), { code: "ESRCH" });
      // A retry after a failed wait has no continuous group probes. Require a surviving member.
      if (value && delayedRetry && !hostGroupOwned(pid, groupsLeft.get(pid) ?? [])) throw new Error("unconfirmed engine group");
      try { process.kill(-pid, value); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") owned.treeGone = true; // permanent: the number may be reused
        throw error;
      }
    };
    const settled = () => {
      if ((owned.exited || owned.closed) && !owned.treeGone) {
        try { rootGroup(0); } catch { /* only ESRCH retires the group */ }
      }
      const workersGone = checkGroups();
      return owned.closed && owned.treeGone === true && workersGone && bwrapNamespaceGone(owned);
    };
    const signal = (value: NodeJS.Signals) => {
      checkGroups(value);
      try { rootGroup(value); }
      catch { if (!reaped() && !owned.closed) { try { child.kill(value); } catch { /* retain uncertainty */ } } }
    };
    owned.escalate = () => { if (!settled()) signal("SIGKILL"); };
    const wait = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (!settled()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await new Promise<void>((resolve) => {
          // Root close is an immediate observation even when a fixture has
          // replaced/restored global timers around a provider RPC deadline.
          const wake = () => { clearTimeout(timer); child.off("close", wake); resolve(); };
          const timer = setTimeout(wake, Math.min(25, remaining));
          child.once("close", wake);
        });
      }
      return true;
    };
    if (settled()) {
      observe({ route: "already_exited", result: "succeeded" });
      return true;
    }
    // --new-session separates the engine from bwrap's group. Keep bwrap alive
    // during engine cleanup: killing it first triggers --die-with-parent.
    const engine = !force && termGraceMs > 0 ? bwrapProcesses(owned).engine : undefined;
    let engineTermSent = false;
    if (engine) {
      observe({ route: "posix_engine_sigterm", result: "requested" });
      try {
        if (owned.bwrap?.init && hostProcessIsChild(engine, owned.bwrap.init)) {
          process.kill(engine.pid, "SIGTERM");
          engineTermSent = true;
          observe({ route: "posix_engine_sigterm", result: "succeeded" });
        } else observe({ route: "posix_engine_sigterm", result: "failed" });
      } catch { observe({ route: "posix_engine_sigterm", result: "failed" }); }
    }
    if (engineTermSent && await wait(termGraceMs)) return true;
    // Preserve existing diagnostic route/fallback observations, including
    // after root close (the retained group is still ours).
    if (!owned.treeGone) killCliTreeWith({ pid, exitCode: null, signalCode: null, kill: (value) => reaped() || owned.closed ? false : child.kill(value) }, observe, { ...REAL_KILL_DEPS, killProcess: (target, value) => { if (target === -pid) rootGroup(value); else REAL_KILL_DEPS.killProcess(target, value); } });
    checkGroups("SIGTERM");
    if (!engineTermSent && await wait(termGraceMs)) return true;
    signal("SIGKILL");
    return wait(CLI_FORCE_WAIT_MS);
  };
  // A platform hook (Murage Cloud) can only veto: its answer is ANDed with ours.
  const raw = run().then(async (stopped) => stopped && await platformConfirmStopped(child)).catch(() => false);
  // ONE in-flight confirmation per tree. Every caller (reset, dispatch, close,
  // Stop) joins it instead of starting another stop. Callers without a deadline
  // get the confirmation exactly as 1.0.1 timed it; a reset or dispatch caller
  // passes an explicit deadline (callerView) and reads "not stopped" at it without
  // ending the confirmation. The cache is bounded only so a hung platform hook
  // cannot stay THE pending stop forever: past it a retry starts a fresh attempt,
  // and a success that arrives later is still honoured (stoppedSignal).
  const attempt = raw;
  owned.stopping = attempt;
  const capTimer = setTimeout(() => { if (owned.stopping === attempt) owned.stopping = undefined; }, termGraceMs + CLI_LIFECYCLE_CAP_MS);
  capTimer.unref?.();
  void attempt.then((stopped) => {
    clearTimeout(capTimer);
    if (owned.stopping === attempt) owned.stopping = undefined;
    if (stopped) markStopped(owned);
  });
  return callerView(attempt, view);
}

/** One caller's view of the shared confirmation: with a deadline it reads "not
 * stopped" at that deadline without ending or restarting the confirmation. */
function callerView(shared: Promise<boolean>, deadlineMs: number | undefined): Promise<boolean> {
  if (deadlineMs === undefined) return shared;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), deadlineMs);
    timer.unref?.();
    void shared.then((value) => { clearTimeout(timer); resolve(value); });
  });
}

/** Has this tree's stop ever been confirmed (however late)? */
export function cliTreeConfirmedStopped(child: ChildProcess): boolean {
  return cliOwnership.get(child)?.stopped === true;
}

/** Resolves true whenever this tree's stop is finally confirmed, however late
 * (after any caller deadline or the cache bound); never resolves otherwise and
 * holds no timer, so a session can register to be released by it. */
export function cliTreeStoppedSignal(child: ChildProcess): Promise<true> {
  const owned = cliOwnership.get(child);
  if (!owned) return new Promise<true>(() => {});
  if (owned.stopped) return Promise.resolve(true);
  return owned.stoppedSignal ??= new Promise<true>((resolve) => { owned.resolveStopped = resolve; });
}

/** killCliTree with injectable OS seams, so route selection and fallback
 * ordering are unit-testable. Mocked routes do not establish Windows runtime
 * behavior. */
export function killCliTreeWith(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  observer: StopRouteObserver | undefined,
  deps: KillCliTreeDeps,
  /** Called once the route has finished: the signal sent, or taskkill answered and, on failure, the fallback kill sent. */
  done?: () => void,
): void {
  try { killCliTreeRoute(child, observer, deps, done); }
  catch (error) { done?.(); throw error; }
}

function killCliTreeRoute(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  observer: StopRouteObserver | undefined,
  deps: KillCliTreeDeps,
  done: (() => void) | undefined,
): void {
  const observe = (route: StopRoute, result: StopRouteResult, error?: unknown) => {
    if (!observer) return;
    try {
      const errno = (error as NodeJS.ErrnoException | undefined)?.code;
      observer(typeof errno === "string" ? { route, result, errno } : { route, result });
    } catch {
      /* diagnostics never affect termination */
    }
  };
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    observe("already_exited", "succeeded");
    done?.();
    return;
  }

  if (deps.platform === "win32") {
    observe("windows_taskkill", "requested");
    // U24 design R6: taskkill itself is capped. Node ends it at the cap and the callback reports the error, so the root kill
    // fallback goes out and delivery settles; the watchdog in deliverTracked covers a callback that never comes.
    deps.execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: WINDOWS_TASKKILL_CAP_MS, killSignal: "SIGKILL" }, (err) => {
      if (!err) {
        observe("windows_taskkill", "succeeded");
        done?.();
        return;
      }
      observe("windows_taskkill", "failed", err);
      observe("windows_child_kill", "fallback");
      try {
        // taskkill is unavailable or the tree lookup failed. At least stop
        // the process we own instead of leaving the entire turn running.
        observe("windows_child_kill", child.kill() ? "succeeded" : "failed");
      } catch (error) {
        /* already gone */
        observe("windows_child_kill", "failed", error);
      }
      done?.();
    });
    return;
  }
  observe("posix_group_sigterm", "requested");
  try {
    deps.killProcess(-pid, "SIGTERM");
    observe("posix_group_sigterm", "succeeded");
  } catch (groupError) {
    observe("posix_group_sigterm", "failed", groupError);
    observe("posix_child_sigterm", "fallback");
    try {
      observe("posix_child_sigterm", child.kill("SIGTERM") ? "succeeded" : "failed");
    } catch (error) {
      /* already gone */
      observe("posix_child_sigterm", "failed", error);
    }
  }
  done?.();
}

/** Per-turn broker channel: unix socket on POSIX, named pipe on Windows
 * (Node can't listen on a filesystem socket path there — EACCES). */
export function brokerSocketPath(dataDir: string, tag: string): string {
  if (process.platform === "win32") return (
    // Named pipes share a global namespace; DATA_DIR cannot isolate two
    // concurrent app instances the way a POSIX socket directory does.
    `\\\\.\\pipe\\murage-perm-${process.pid}-${tag}`
  );
  const preferred = join(dataDir, `perm-${tag}.sock`);
  // Count bytes, not characters: canonical macOS paths gain /private and
  // multibyte usernames can cross sun_path's limit with few visible letters.
  if (Buffer.byteLength(preferred) < 104) return preferred;
  const scope = createHash("sha256").update(`${dataDir}\0${process.pid}\0${tag}`).digest("hex").slice(0, 24);
  const filename = `murage-perm-${scope}.sock`;
  const temporary = join(tmpdir(), filename);
  // TMPDIR may itself be too deep. The broker chmods its socket to0600; the
  // hash includes installation, process and tag to avoid cross-root aliases.
  return Buffer.byteLength(temporary) < 104 ? temporary : join("/tmp", filename);
}
