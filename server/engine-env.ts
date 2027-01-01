import { pinEngineAccount } from "./engine-account-env.ts";
import { probeFolder } from "./probe-folder.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F12, the environment an engine process is HANDED
// (lanes/release103/APP-GRANT-DESIGN-FINAL.AGREED-r10.md Rule 74). Built in one
// order and no other: (1) the owner's toolchain environment, captured the way
// the owner's terminal gets it (server/env-path.ts captureOwnerEnv), with
// PATH followed by the install directories it does not already name; (2) the
// engine's own documented strips; (3) the pins of ENV_PINS written LAST, every
// value pin set (the ssh transport resolved by resolvePins, its only caller)
// and every absence pin deleted and recorded as trusted absence.
// The finished map is passed as the explicit `env` of the spawn; no engine
// inherits Murage's own environment by omission.

import { createHash, randomBytes } from "node:crypto";
import { noteEngineEnv } from "./outside-scan.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { readTomlFuigoLimits } from "./engine-setup-readers/toml.ts";
import { delimiter, join, resolve, win32 } from "node:path";
import { ABSENT_PINS, ENV_PINS, isPowerShellProgram, resolvePins, valuePins, type PinRun, type SshResolution } from "../shared/arg-vocabulary.ts";
import type { PromptFacts } from "../shared/prompt-capable.ts";
import { CHECK_BYTES, CHECK_MS, CHECK_RETRY_MS, CHECK_WINDOWS_MS, CHECK_WINDOWS_RETRY_MS } from "../shared/scan-limits.ts";
import type { EnvCapture, ExecEnv } from "../shared/mount-identity.ts";
import { captureOwnerEnv, environmentProbeProgram, envGeneration, installPathTail, invalidateEnvCapture, onEnvInvalidate, ownerEnvOnce, ownerEnvUnread, type OwnerEnv } from "./env-path.ts";
import { ownerTimeZone } from "./owner-time-zone.ts";
import { execCli } from "./procs.ts";
import { gitBashPath } from "./tool-discovery.ts";
import { askTouchesStartup, ownerStartupOf, rememberHand } from "./startup-files.ts";

export interface HandedEnv {
  env: Record<string, string>;
  absent: string[];
  capture: EnvCapture;
  /** The owner's HOME, ZDOTDIR, BASH_ENV, ENV, PSQLRC and CLAUDE_ENV_FILE as captured, BEFORE the pins replaced or
   *  removed them: where the owner's startup files are (server/startup-files.ts, Rule 74d). */
  ownerStartup: Readonly<Record<string, string>>;
  /** The one resolved pin map of this hand (Rule 74c, delta 2): every value pin with the value written into `env`, the ssh
   *  transport pins resolved. Codex's shell policy, Claude's wrapper file and T106 read it; nothing recomputes it. */
  pins: ReadonlyMap<string, string>;
  /** What the hand did with the owner's ssh setting (delta 5): the per-repository row reads `source` and `kept`. */
  ssh?: SshResolution;
}

/** The environment a child spawned with `env` receives. On win32 names ignore case, and Node's spawn keeps, of the names that
 *  differ only in case, the FIRST in sorted (UTF-16 code unit) order with its value and drops the others
 *  (lib/child_process.js normalizeSpawnArguments; seen on the 1.0.8 gate box: "Path" and "PATH" handed, the child saw
 *  PATH). Every other platform: the map unchanged. */
export function envAsSpawned(env: Readonly<Record<string, string>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "win32") return { ...env };
  // null prototype: a variable named __proto__ is an ordinary name here, not the object's prototype
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const seen = new Set<string>();
  for (const name of Object.keys(env).sort()) {
    const key = name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out[name] = env[name]!;
  }
  return out;
}
/** win32: the value of `name` in any spelling, as the child would receive it. */
export function envValueOf(env: Readonly<NodeJS.ProcessEnv>, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  const hit = Object.keys(env).sort().find(key => key.toUpperCase() === upper);
  return hit === undefined ? undefined : env[hit];
}
/** Read the owner's settings before a private turn home replaces them. A routed model has no native pick. */
export function fuigoMcpOutputBytes(
  { model, contextWindow, cwd }: { model?: string | null; contextWindow?: number; cwd?: string },
  shell: NodeJS.ProcessEnv = {},
  instance: NodeJS.ProcessEnv = {},
): string {
  const owner = (name: string) => envValueOf(instance, name) ?? envValueOf(shell, name) ?? envValueOf(process.env, name);
  // Only compare inherited copies when this engine has no valid limit of its own.
  for (const sources of [[instance], [process.env, shell]]) {
    for (const name of ["FUIGO_MAX_MCP_OUTPUT_BYTES", "MAX_MCP_OUTPUT_BYTES"]) {
      let bytes = 0n;
      for (const env of sources) {
        const raw = envValueOf(env, name)?.trim();
        if (!raw || !/^\+?\d+$/.test(raw)) continue;
        const value = BigInt(raw);
        if (value > bytes && value <= 0xffffffffffffffffn) bytes = value;
      }
      if (bytes) return String(bytes);
    }
  }
  if (process.env.MURAGE_CLOUD_ROLE !== "home") {
    const home = owner("HOME") || owner("USERPROFILE") || homedir();
    const dir = owner("FUIGO_HOME") || join(home, ".fuigo");
    try {
      const limits = readTomlFuigoLimits(readFileSync(resolve(cwd ?? process.cwd(), dir, "config.toml"), "utf8"),
        model === undefined ? owner("FUIGO_DEFAULT_MODEL") : model);
      if (limits.bytes) return String(limits.bytes);
      if (limits.window) contextWindow = Math.min(contextWindow ?? Infinity, limits.window);
    } catch { /* Missing or unreadable settings leave the known model and environment in charge. */ }
    const debug = owner("FUIGO_DEBUG_CONTEXT_WINDOW");
    if (debug && /^\+?\d+$/.test(debug) && Number.isSafeInteger(Number(debug)) && Number(debug) > 0) contextWindow = Number(debug);
  }
  // Reserve 16K tokens for the prompt, schemas and reply. Split the rest across two results at three bytes/token.
  const budget = contextWindow ? Math.floor((contextWindow - 16_384) * 3 / 2) : 131_072;
  return String(Math.max(20_000, Math.min(131_072, budget)));
}

/** Writes one name; on win32 every other spelling of it is removed first. */
function setEnvNameOn(env: Record<string, string>, name: string, value: string, platform: NodeJS.Platform): void {
  if (platform === "win32") deleteEnvNameOn(env, name, platform);
  env[name] = value;
}
function deleteEnvNameOn(env: Record<string, string>, name: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") { delete env[name]; return; }
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) if (key.toUpperCase() === upper) delete env[key];
}

/** Bounded auxiliary runs through the shared launcher. */
const execPinRun: PinRun = (file, args, opts) =>
  new Promise((resolve) => {
    execCli(file, args, { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: !error, stdout: stdout ?? "", stderr: stderr ?? "" }));
  });

let lastSsh: SshResolution | undefined;

/** What the prompt-capable git rows read for ONE ask (Rule 68f): the folder the command runs in, and from the requesting
 *  engine's own F12 record the HOME it was handed and what its hand did with the owner's ssh setting. Never another
 *  session's hand: a record without a usable HOME (none, or U20) gives no facts, and only the git rows hold. */
export function promptFactsOf(execEnv: ExecEnv | undefined, cwd: string | undefined): PromptFacts | undefined {
  const home = execEnv && !execEnv.unread && !execEnv.unchecked ? execEnv.env.HOME : undefined;
  if (!cwd || !home) return undefined;
  return { cwd, home, ...(execEnv?.ssh ? { ssh: { source: execEnv.ssh.source, kept: execEnv.ssh.kept } } : {}) };
}

/** The requesting engine's handed pin map (Rule 74c), read from its F12 record: every value or resolved pin with the value
 *  its env carries. A pin the check removed is missing, so a command setting it is U19. With no usable record the fixed
 *  value pins of this platform stand in. */
export function handedPinsOf(execEnv: ExecEnv | undefined, platform: NodeJS.Platform = process.platform): ReadonlyMap<string, string> {
  if (!execEnv || execEnv.unread) return valuePins(platform);
  const pins = new Map<string, string>();
  for (const pin of ENV_PINS) {
    if ("absent" in pin) continue;
    const value = execEnv.env[pin.name];
    if (value !== undefined) pins.set(pin.name, value);
  }
  return pins;
}

/** The requesting engine's handed PATH and PATHEXT (WIN-PWSH-1018 H1), any spelling; none from a missing or unchecked record. */
export function handedShellPathOf(execEnv: ExecEnv | undefined): { path?: string; pathExt?: string; gitBash?: string } | undefined {
  if (!execEnv || execEnv.unread || execEnv.unchecked) return undefined;
  return { path: envValueOf(execEnv.env, "PATH", "win32"), pathExt: envValueOf(execEnv.env, "PATHEXT", "win32"), ...(execEnv.gitBash ? { gitBash: execEnv.gitBash } : {}) };
}

/** The Engines panel's ssh lines from the latest hand (delta 5): an owner setting engines do not use, or no OpenSSH found. */
export function sshPinNotes(): string[] {
  return [...(lastSsh?.notes ?? [])];
}

/** (1)..(3) over an owner map. `strip` is the engine's documented strip
 * (Codex removes names holding KEY, SECRET or TOKEN before its shell sees
 * them); `extra` is the driver's own names (its loopback URLs, its per-turn
 * file paths), applied before the pins so no driver name can undo a pin.
 * `cwd` is the session folder `git config --get core.sshCommand` runs in;
 * `run` replaces the launcher in tests. */
export async function handEnv(
  owner: OwnerEnv,
  options: {
    platform?: NodeJS.Platform;
    strip?: (env: Record<string, string>) => Record<string, string>;
    extra?: Record<string, string>;
    cwd?: string;
    run?: PinRun;
    /** Cloud home: PATH stays the Cloud turn PATH (no install-directory tail). */
    keepPath?: boolean;
  } = {},
): Promise<HandedEnv> {
  const platform = options.platform ?? process.platform;
  const ownerStartup = ownerStartupOf(owner.env);
  // win32: the owner map is folded to the one spelling a Windows child receives (the Windows capture spreads
  // process.env, which spells it "Path", and adds "PATH"), and every later write replaces a name in any spelling
  const set = (map: Record<string, string>, name: string, value: string) => setEnvNameOn(map, name, value, platform);
  const drop = (map: Record<string, string>, name: string) => deleteEnvNameOn(map, name, platform);
  let env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(platform === "win32" ? envAsSpawned(owner.env, platform) : owner.env)) env[name] = value;
  const ownerPath = platform === "win32" ? envValueOf(env, "PATH", platform) : env.PATH;
  const tail = options.keepPath ? [] : installPathTail(ownerPath ?? "");
  if (tail.length) set(env, "PATH", [ownerPath, ...tail].filter(Boolean).join(delimiter));
  if (options.strip) env = { ...options.strip(env) };
  for (const [name, value] of Object.entries(options.extra ?? {})) set(env, name, value);
  pinEngineAccount(env, process.env, platform);
  // the probes run with the handed env as it stands with the fixed pins; the source is read from the PRE-pin owner map
  const probeEnv: Record<string, string> = { ...env };
  for (const [name, value] of valuePins(platform)) set(probeEnv, name, value);
  for (const name of ABSENT_PINS) drop(probeEnv, name);
  const { pins, ssh } = await resolvePins(owner.env, platform, { run: options.run ?? execPinRun, cwd: options.cwd ?? probeFolder(), env: probeEnv });
  for (const [name, value] of pins) set(env, name, value);
  for (const name of ABSENT_PINS) drop(env, name);
  const handed: HandedEnv = { env: envAsSpawned(env, platform), absent: [...ABSENT_PINS], capture: owner.capture, ownerStartup, pins, ssh };
  lastSsh = ssh;
  rememberHand(handed);
  // NOLIMITS 1.0.18 (GrokBuild #16 close): the finished map an engine is handed (the owner's captured toolchain env, not
  // cloudTurnEnvironment's) is noted too; spawnCli notes it again at the spawn
  noteEngineEnv(handed.env);
  return handed;
}

/** Cloud home: no probe runs from the server (the launcher runs only manifest engines), so the ssh
 *  transport pins are the plain `'ssh' '-o' 'BatchMode=yes'` form, the same value the launcher pins. */
const cloudNoRun: PinRun = async () => ({ ok: false, stdout: "", stderr: "" });

/** The owner map captured for this session (awaited before the first spawn)
 * and handed with the pins. On a Cloud home (MURAGE_CLOUD_ROLE=home) the base
 * is the driver's cloudTurnEnvironment map instead, never the server account's
 * captured environment: the pins are written on top of it, and its turn
 * markers (MURAGE_CLOUD_TURN_*) ride through to the launcher. A Cloud home
 * hand without that map is refused. */
export async function handedEngineEnv(options: Parameters<typeof handEnv>[1] = {}, cloudBase?: Readonly<NodeJS.ProcessEnv>): Promise<HandedEnv> {
  if (process.env.MURAGE_CLOUD_ROLE === "home") {
    if (!cloudBase) throw new Error("A Cloud home engine is handed only its Cloud turn environment");
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(cloudBase)) if (typeof value === "string") env[name] = value;
    return handEnv({ env, capture: "session" }, { ...options, run: options.run ?? cloudNoRun, keepPath: true });
  }
  return handEnv(await captureOwnerEnv(), withOwnerTimeZone(options));
}

/** Where a chat's account lives: the driver's own environment merged with the login shell exactly as a turn's launch merges it
 * (`strip` and `extra` are the ones that launch passes to handedEngineEnv). `root` is the folder the driver
 * settles before that merge, because it builds the turn's private home from it. One the owner or the instance named is handed
 * on as it is. One nobody named is named here when the engine itself would look elsewhere: another HOME after the merge, or
 * on Windows a HOME, which chat reads and the engines' own sign-in does not. Status, the model list and sign-in read this and nothing else, so
 * none of them can speak for an account that chat does not use. Windows and a Cloud home merge no shell. */
export interface AccountRoot { name: string; of(env: Record<string, string | undefined>): string | undefined }
export interface ChatAccount { env: Record<string, string | undefined>; unread: boolean }
export async function chatAccountEnv(env: Record<string, string | undefined>, hand: Pick<NonNullable<Parameters<typeof handEnv>[1]>, "strip" | "extra">, root?: AccountRoot): Promise<ChatAccount> {
  const owner = process.env.MURAGE_CLOUD_ROLE === "home" || process.platform === "win32" ? undefined : await ownerEnvOnce();
  const account: Record<string, string | undefined> = { ...(owner ? { ...hand.strip?.({ ...owner.env }), ...hand.extra, PATH: env.PATH } : env) };
  if (root) {
    const folder = root.of(env);
    delete account[root.name];
    if (folder === env[root.name] || folder !== root.of(process.platform === "win32" ? { ...account, HOME: undefined } : account)) account[root.name] = folder;
  }
  for (const [name, value] of Object.entries(account)) if (value === undefined) delete account[name];
  if (owner) pinEngineAccount(account);
  return { env: account, unread: !!owner && ownerEnvUnread(owner) };
}

/** 1.0.8 owner zone: the owner's zone (owner-time-zone.ts, the zone this server's own clock follows) is handed to
 *  the engine as TZ. The captured owner map is kept for the session and was taken before the owner chose (or changed)
 *  a zone, and the drivers hand only the names they set differently from this process, so without this an engine's
 *  `date` and its tools read the old zone while the clock line names the new one. It goes in first among the extras,
 *  so a driver that sets TZ itself still wins; and it is part of the handed map, which the process reuse checks
 *  digest (Codex, ACP) or key on (Claude), so a change starts a fresh engine process. On Windows the owner map is
 *  this process's own environment read live on every hand, TZ included, so it already follows. */
export function withOwnerTimeZone<T extends { platform?: NodeJS.Platform; extra?: Record<string, string> }>(options: T): T & { extra?: Record<string, string> } {
  if ((options.platform ?? process.platform) === "win32") return options;
  return { ...options, extra: { TZ: ownerTimeZone(), ...options.extra } };
}

const PER_PROCESS = new Set(["_", "SHLVL", "OLDPWD", "PWD"]);

/** E1: only identified launch failures or our own timeout may retain the hand for an owner waiver. */
export type WaivableEnvReason = "launch-failed" | "timeout";
type HeldEnvReason = "did-not-finish" | "overflow" | "exit-or-stderr" | "changed-while-checked" | "unpinned-shell-path" | "cwd-disagreement" | "case-alias" | "invalid-envelope" | "nonce-version" | "cloud-home" | "no-shell-form" | "unpinned-shell-form";
type EnvCheckReason = WaivableEnvReason | HeldEnvReason;
const WAIVABLE: ReadonlySet<EnvCheckReason> = new Set<WaivableEnvReason>(["launch-failed", "timeout"]);
function waivable(reason: EnvCheckReason): reason is WaivableEnvReason { return WAIVABLE.has(reason); }
function failedCheck(reason: EnvCheckReason, why = "the shell environment check could not be read"): CheckResult {
  return { ok: false, reason, why };
}

export type CheckResult =
  | { ok: true; env: Record<string, string>; absent: string[]; cwdKnown: boolean; unknown: string[]; bashHomeMatchesProfile?: true }
  | { ok: false; reason: EnvCheckReason; why: string };

/** The shell's `pwd` names the folder it runs in: the same folder as `cwd`
 * when the text is equal or both resolve to one real folder (macOS's /var
 * and /tmp are links to /private/...; a shell that is not handed PWD prints
 * the real path; Windows may spell one folder by its short 8.3 name). A
 * folder that does not resolve compares by text only. */
function sameFolder(printed: string, cwd: string): boolean {
  if (printed === cwd) return true;
  try { return realpathSync.native(printed) === realpathSync.native(cwd); } catch { return false; }
}

/** Rule 74d's comparison, given what the pinned form printed. Names whose
 * printed value differs, that are missing, or that are new (past the
 * per-process names) are removed from `env`; a name of `absent` the print
 * holds is removed from `absent`. The check only ever removes. */
export function compareCheck(handed: HandedEnv, cwd: string, printed: string, platform: NodeJS.Platform = "linux"): CheckResult {
  const at = printed.lastIndexOf("\0\0");
  if (at < 0) return failedCheck("invalid-envelope");
  const block = printed.slice(0, at + 1);
  let dir = printed.slice(at + 2);
  if (dir.endsWith("\n")) dir = dir.slice(0, dir.endsWith("\r\n") ? -2 : -1);
  const map: Record<string, string> = Object.create(null);
  for (const pair of block.slice(0, -1).split("\0")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) return failedCheck("invalid-envelope");
    const name = pair.slice(0, eq), value = pair.slice(eq + 1);
    if (Object.hasOwn(map, name) && map[name] !== value) return failedCheck("case-alias");
    map[name] = value;
  }
  if (platform === "win32") {
    const printedDir = dir.replace(/^\/([a-zA-Z])\//, "$1:/");
    // One folder may be spelled two ways (a short 8.3 name such as RUNNER~1
    // and its long name): one real folder is the same folder.
    const windowsDir = sameFolder(printedDir, cwd) ? cwd : printedDir;
    const result = comparePowerShellCheck(handed, cwd, JSON.stringify({ version: 1, nonce: "posix", provider: "FileSystem", env: Object.entries(map), cwd: windowsDir, processCwd: windowsDir }), "posix", platform);
    // Git Bash prints C:\folder as /c/folder. Keep HOME unknown to general shell expansion.
    const profile = result.ok && result.env.USERPROFILE;
    if (result.ok && profile && /^[a-z]:\\/i.test(profile) && (handed.env.HOME ?? profile) === profile
      && map.HOME === "/" + profile[0]!.toLowerCase() + profile.slice(2).replaceAll("\\", "/")) result.bashHomeMatchesProfile = true;
    return result;
  }
  if (!sameFolder(dir, cwd)) return failedCheck("cwd-disagreement", "the shell environment check changed folders");
  const env = { ...handed.env };
  const unknown: string[] = [];
  for (const name of new Set([...Object.keys(handed.env), ...Object.keys(map)])) {
    if (PER_PROCESS.has(name)) continue;
    if (handed.env[name] !== map[name]) {
      if (name in env) delete env[name];
      unknown.push(name);
    }
  }
  const absent = handed.absent.filter((name) => {
    if (name in map) { unknown.push(name); return false; }
    return true;
  });
  // a name the print holds that the hand never had and that is not an absence pin is new: Unknown
  // sameFolder above already refused a print that names another folder; one
  // real folder spelled two ways (macOS /var and /private/var) is known.
  return { ok: true, env, absent, cwdKnown: true, unknown: [...new Set(unknown)] };
}

/** Fixed PowerShell probe. Only a server-generated hexadecimal nonce is inserted. It runs no cmdlet: Get-Location and ConvertTo-Json live
 * in modules, so each start had PowerShell search every module folder of the environment it checks and load what it found there. With many
 * modules that ran past both time limits and the card waited for it; it also ran whatever module of the user's had a command of that name. */
export function powerShellEnvProbe(nonce: string): string {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error("Invalid environment probe nonce");
  return `$ErrorActionPreference='Stop'; $nonce='${nonce}'; $q={ param([string]$s) $s=$s.Replace('\\','\\\\').Replace('"','\\"'); for($i=0;$i -lt 32;$i++){ $c=[string][char]$i; if($s.Contains($c)){ $s=$s.Replace($c,'\\u'+$i.ToString('x4')) } }; '"'+$s+'"' }; $pairs=@(foreach($p in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()){ '['+(&$q $p.Key)+','+(&$q $p.Value)+']' }); $loc=$ExecutionContext.SessionState.Path.CurrentLocation; $json='{"version":1,"nonce":'+(&$q $nonce)+',"env":['+[string]::Join(',',[string[]]$pairs)+'],"provider":'+(&$q $loc.Provider.Name)+',"cwd":'+(&$q $loc.ProviderPath)+',"processCwd":'+(&$q ([Environment]::CurrentDirectory))+'}'; $bytes=[Text.Encoding]::UTF8.GetBytes($json); $out=[Console]::OpenStandardOutput(); $out.Write($bytes,0,$bytes.Length); $out.Flush()`;
}

export function comparePowerShellCheck(handed: HandedEnv, cwd: string, printed: string, nonce: string, platform: NodeJS.Platform = process.platform): CheckResult {
  const failed = failedCheck("invalid-envelope");
  try {
    const value = JSON.parse(printed);
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).sort().join(",") !== "cwd,env,nonce,processCwd,provider,version") return failed;
    if (value.version !== 1 || value.nonce !== nonce) return failedCheck("nonce-version");
    if (value.provider !== "FileSystem" || !Array.isArray(value.env)) return failed;
    const path = (v: unknown) => typeof v === "string" && win32.isAbsolute(v) && !v.includes("::") ? win32.normalize(v).replace(/[\\/]+$/, "").toLowerCase() : undefined;
    const expected = path(cwd);
    if (!expected || path(value.cwd) !== expected || path(value.processCwd) !== expected) return failedCheck("cwd-disagreement", "the shell environment check changed folders");
    let alias = false;
    const fold = (pairs: unknown[]): Map<string, string> | undefined => {
      const map = new Map<string, string>();
      for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length !== 2 || pair.some(v => typeof v !== "string") || !pair[0] || /[=\0]/.test(pair[0]) || pair[1].includes("\0")) return;
        const key = pair[0].toUpperCase();
        if (map.has(key) && map.get(key) !== pair[1]) { alias = true; return; }
        map.set(key, pair[1]);
      }
      return map;
    };
    // The HANDED side is the map the probe was spawned with: on win32 the child received one spelling per name (envAsSpawned),
    // so two spellings in the hand are not an alias the shell made; the case-alias check stays on what the shell printed.
    // Both sides are folded before either is judged, as before 1.0.8: off win32 a doubled hand reads case-alias even when
    // the print is also malformed.
    const sent = platform === "win32" ? envAsSpawned(handed.env, platform) : handed.env;
    const observed = fold(value.env), original = fold(Object.entries(sent));
    if (!observed || !original) return alias ? failedCheck("case-alias") : failed;
    const env: Record<string, string> = Object.create(null), unknown: string[] = [];
    for (const [name, val] of Object.entries(sent)) {
      const seen = observed.get(name.toUpperCase());
      // PowerShell itself puts .CPL behind PATHEXT when it starts. Commands run with that list, so that list is recorded.
      if (seen !== undefined && (seen === val || name.toUpperCase() === "PATHEXT" && val !== "" && seen === `${val.replace(/;$/, "")};.CPL`)) env[name] = seen;
      else unknown.push(name);
    }
    for (const name of observed.keys()) if (!original.has(name)) unknown.push(name);
    const absent = handed.absent.filter(name => !observed.has(name.toUpperCase()));
    return { ok: true, env, absent, cwdKnown: true, unknown: [...new Set(unknown)] };
  } catch { return failed; }
}

const checks = new Map<string, Promise<CheckResult>>();
const failures = new Map<string, { until: number; repeated: boolean; reason: EnvCheckReason }>();
let botOf: (session: string) => string | undefined = () => undefined;
export function setExecEnvBotReader(read: typeof botOf): void { botOf = read; }
function checkKey(at: number, session: string, shell: readonly string[], handed: HandedEnv, cwd: string): string {
  const digest = createHash("sha256").update(JSON.stringify([shell, cwd, Object.entries(handed.env).sort(), handed.absent])).digest("hex");
  return `${at}\u0000${session}\u0000${originOf(session)}\u0000${digest}`;
}
function rememberFailure(key: string, session: string, reason: EnvCheckReason): void {
  const previous = failures.get(key);
  if (previous && Date.now() < previous.until) return;
  failures.set(key, { until: Date.now() + (previous ? 120_000 : 30_000), repeated: previous !== undefined, reason });
  const bot = botOf(session);
  if (waivable(reason) && bot) console.info(`approvals: environment unchecked bot=${/^[\w-]+$/.test(bot) ? bot : "unknown"} reason=${reason}`);
}
function operationalReason(error: unknown, executable: string | undefined, cwd: string): EnvCheckReason {
  if (!(error instanceof Error)) return "did-not-finish";
  const detail = error as Error & { code?: string | number; killed?: boolean };
  if (detail.code === "EUNPINNEDPROBE") return "unpinned-shell-path";
  if (detail.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "overflow";
  if (typeof detail.code === "number") return "exit-or-stderr";
  if (detail.killed === true) return "timeout";
  if (detail.code === "ENOENT" || detail.code === "EACCES") {
    // spawn's ENOENT also names a missing cwd supplied by the tool call.
    if (executable && existsSync(executable) && !existsSync(cwd)) return "cwd-disagreement";
    return "launch-failed";
  }
  return "did-not-finish";
}
function operationalFailure(error: unknown, executable: string | undefined, cwd: string): CheckResult {
  const reason = operationalReason(error, executable, cwd);
  return failedCheck(reason, reason === "cwd-disagreement"
    ? "the shell environment check could not use the requested folder" : "the shell environment check did not finish");
}
// Server-derived origin, read when the command asks, never from tool arguments.
let originOf: (session: string) => string = () => "other";
export function setExecEnvOriginReader(read: (session: string) => string): void { originOf = read; }
onEnvInvalidate(() => { checks.clear(); failures.clear(); });

function checkExecEnv(at: number, session: string, shell: readonly string[], handed: HandedEnv, cwd: string): Promise<CheckResult> {
  const key = checkKey(at, session, shell, handed, cwd);
  const known = checks.get(key);
  if (known) return known;
  const previous = failures.get(key);
  if (previous && Date.now() < previous.until) return Promise.resolve(failedCheck(previous.reason, "Murage will retry the shell check on a later command. You can review this command now."));
  const executable = environmentProbeProgram(shell[0] ?? "");
  const attempt = (budget: number) => new Promise<CheckResult>((resolve) => {
    const [program, ...args] = shell;
    if (!program) return resolve(failedCheck("no-shell-form", "no shell form"));
    if (process.env.MURAGE_CLOUD_ROLE === "home") return resolve(failedCheck("cloud-home", "a Cloud home's launcher sets the engine's environment"));
    const powershell = isPowerShellProgram(program);
    const flags = args.map(arg => arg.toLowerCase());
    if (powershell && !(flags.at(-1) === "-command" && flags.includes("-noprofile") && flags.slice(0, -1).every(flag => ["-noprofile", "-noninteractive", "-nologo"].includes(flag)))) return resolve(failedCheck("unpinned-shell-form", "the shell form cannot be checked"));
    if (!powershell && !(args.length === 1 && args[0] === "-c")) return resolve(failedCheck("unpinned-shell-form", "the shell form cannot be checked"));
    if (!executable) return resolve(failedCheck("unpinned-shell-path", "the shell executable is not pinned to an absolute path"));
    const nonce = randomBytes(16).toString("hex");
    // Only fixed system paths may print the environment; the remaining commands
    // are shell builtins. A missing or failed trusted helper keeps the check at U20.
    // Git Bash prints its folder through its own mounts (/tmp is the user's
    // TEMP), so on Windows it names the folder as Windows does (`pwd -W`).
    const script = powershell ? powerShellEnvProbe(nonce) : `if [ -f /usr/bin/env ]; then /usr/bin/env -0; elif [ -f /bin/env ]; then /bin/env -0; else exit 1; fi && printf '\\0' && ${process.platform === "win32" ? "pwd -W" : "pwd"}`;
    execCli(executable, [...args, script], { absoluteExecutable: true, env: handed.env, cwd, timeout: budget, maxBuffer: CHECK_BYTES }, (error, stdout, stderr) => {
      // An envelope, even partial/malformed, is evidence to check before an
      // operational error. Never hide integrity findings behind stderr/exit.
      const result = stdout.length > 0
        ? powershell ? comparePowerShellCheck(handed, cwd, stdout, nonce) : compareCheck(handed, cwd, stdout, process.platform)
        : undefined;
      if (result && !result.ok) return resolve(result);
      if (result?.ok && !result.cwdKnown) return resolve(failedCheck("cwd-disagreement", "the shell environment check changed folders"));
      if (stderr?.length) return resolve(failedCheck("exit-or-stderr", "the shell environment check wrote to stderr"));
      // Any comparison evidence forbids restoring the original handed pins.
      if (error) return resolve(result ? failedCheck("did-not-finish", "the shell environment check did not finish") : operationalFailure(error, executable, cwd));
      resolve(result ?? failedCheck("invalid-envelope"));
    });
  }).catch((error): CheckResult => operationalFailure(error, executable, cwd));
  // A slow shell (a cold PowerShell, a busy machine) gets one more try with a longer budget before the command is held.
  const windows = process.platform === "win32";
  const run: Promise<CheckResult> = attempt(windows ? CHECK_WINDOWS_MS : CHECK_MS).then(result => !result.ok && result.reason === "timeout" ? attempt(windows ? CHECK_WINDOWS_RETRY_MS : CHECK_RETRY_MS) : result).then(result => {
    if (checks.get(key) === run) {
      if (result.ok) failures.delete(key);
      else { checks.delete(key); rememberFailure(key, session, result.reason); }
    }
    return result;
  });
  checks.set(key, run);
  return run;
}

/** The F12 record from a check (none: the handed map as handed). */
function execEnvOf(handed: HandedEnv, cwd: string, shell: readonly string[], check?: CheckResult): ExecEnv {
  // this hand's own ssh resolution travels with its record, so a verdict never reads another session's
  const ssh = handed.ssh ? { ssh: { source: handed.ssh.source, kept: handed.ssh.kept } } : {};
  if (check && !check.ok && waivable(check.reason)) return {
    env: handed.env, absent: handed.absent, cwd, shell, capture: handed.capture, unchecked: { reason: check.reason }, ...ssh,
  };
  if (check && !check.ok) return { env: {}, absent: [], cwd, shell, capture: handed.capture, unread: { code: "U20", cause: check.why }, ...ssh };
  return { ...(check?.ok && check.bashHomeMatchesProfile ? { bashHomeMatchesProfile: true } : {}), env: check?.ok ? check.env : handed.env, absent: check?.ok ? check.absent : handed.absent, cwd, shell, capture: handed.capture, ...ssh };
}

/** Bounded reruns before holding an unstable environment as U20. */
const CHECK_RERUNS = 3;
const CHANGED_WHILE_CHECKED = "the environment changed while it was being checked";

/** WIN-PWSH-1018 H1 (M1): Windows only, the record gains the Git Bash the Claude driver's discovery finds from the env the record
 *  carries; a failure leaves it out (the gate holds). "changed" when the generation moved during the discovery. */
export async function attachGitBash(
  record: ExecEnv, at: number, platform: NodeJS.Platform = process.platform,
  discover: (env: Readonly<Record<string, string>>, generation: number) => Promise<string | null> = gitBashPath,
): Promise<ExecEnv | "changed"> {
  if (platform !== "win32" || record.unread || record.unchecked) return record;
  const gitBash = await discover(record.env, at).catch(() => null);
  if (envGeneration() !== at) return "changed";
  return gitBash ? { ...record, gitBash } : record;
}

/** The F12 record a driver reports on a command ask, computed when the card opens (Rule 74d): the check of the current
 *  generation, read again once it answers; a check the generation moved under is never reported, it runs again (at most
 *  three times, then U20 with reason changed-while-checked). */
export async function execEnvNow(session: string, shell: readonly string[], handed: HandedEnv, cwd: string, deps: { platform?: NodeJS.Platform; discover?: Parameters<typeof attachGitBash>[3] } = {}): Promise<ExecEnv> {
  for (let run = 0; run <= CHECK_RERUNS; run++) {
    const at = envGeneration();
    let check: CheckResult;
    try {
      check = await checkExecEnv(at, session, shell, handed, cwd);
    } catch {
      check = failedCheck("did-not-finish", "the check did not finish");
      rememberFailure(checkKey(at, session, shell, handed, cwd), session, "did-not-finish");
    }
    if (envGeneration() === at) {
      const done = await attachGitBash(execEnvOf(handed, cwd, shell, check), at, deps.platform, deps.discover);
      // the generation moved while Git Bash was being found: the record is stale, run again (the bounded retry below)
      if (done !== "changed") return done;
    }
  }
  rememberFailure(checkKey(envGeneration(), session, shell, handed, cwd), session, "changed-while-checked");
  return execEnvOf(handed, cwd, shell, failedCheck("changed-while-checked", CHANGED_WHILE_CHECKED));
}

/** The F12 record of an ask that runs no command: the handed map, unchecked. A Claude PowerShell command on the inherit path
 *  (WIN-NOBASH-DESIGN-r2 3.5) opens with this too, carrying `provenance`: informational, read by no verdict, so its prompts
 *  are those of a Bash command whose check passed with nothing removed (never U20). */
export function execEnvHanded(handed: HandedEnv, cwd: string, shell: readonly string[], info: Pick<ExecEnv, "provenance" | "managedEnv"> = {}): ExecEnv {
  return { ...execEnvOf(handed, cwd, shell), ...(info.provenance ? { provenance: info.provenance } : {}), ...(info.managedEnv?.length ? { managedEnv: info.managedEnv } : {}) };
}

/** The names a driver's own sanitizing decides for a turn (its routing, credential and account names) belong to the turn,
 * never to the owner's shell. A driver's `strip` removes them from the CAPTURED map, which can hold names Murage's own
 * process never had (a Finder launch: ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN exported only in the shell), and
 * these are the turn's own values of those names, written back as the driver's names (Astra 1.0.3 pre-audit). */
export function ownedTurnNames(turnEnv: Readonly<Record<string, string | undefined>>, strip: (map: Record<string, string | undefined>) => void): Record<string, string> {
  const owned: Record<string, string> = {};
  for (const [name, value] of Object.entries(turnEnv)) {
    if (typeof value !== "string" || name === "PATH") continue;
    const probe: Record<string, string | undefined> = { [name]: value };
    strip(probe);
    if (probe[name] === undefined) owned[name] = value;
  }
  return owned;
}

// ---- Rule 74a: an approved write to a startup file -------------------------------------------------------------------------
// The owner edited their shell startup (a Rule 74d file by resolved identity, or cmd's AutoRun; server/startup-files.ts):
// invalidateEnvCapture moves the generation, so the next spawn re-captures the environment and every cached command check is
// dropped. A RUNNING engine keeps the map it was handed, and F12 reports that map.

const startupAsks = new Map<string, number>();
const STARTUP_ASKS_MAX = 256;

/** Read every runtime event: a permission ask that touches a startup file is remembered, and when it is answered allow the
 *  environment is re-captured before the next spawn. Returns true when this event asked for the re-capture. */
export function noteStartupFileEvent(event: { type?: unknown; threadId?: unknown; requestId?: unknown; behavior?: unknown; requestType?: unknown }): boolean {
  if (typeof event.threadId !== "string" || typeof event.requestId !== "string") return false;
  const key = `${event.threadId}:${event.requestId}`;
  if (event.type === "request.opened") {
    if (event.requestType !== "permission" || !askTouchesStartup(event as Record<string, unknown>)) return false;
    startupAsks.set(key, Date.now());
    while (startupAsks.size > STARTUP_ASKS_MAX) startupAsks.delete(startupAsks.keys().next().value!);
    return false;
  }
  if (event.type !== "request.resolved" || !startupAsks.delete(key) || event.behavior !== "allow") return false;
  invalidateEnvCapture("an approved write to a shell startup file");
  return true;
}
