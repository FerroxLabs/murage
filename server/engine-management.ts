import { statSync } from "node:fs";
import { CLAUDE_NOT_STARTABLE } from "./claude-update.ts";
import { clearOldNative, prepareNativeSwitch } from "./engine-install-store.ts";
import { probeFolder } from "./probe-folder.ts";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { comparable } from "./data-roots.ts";
import { grokRunsBots } from "./drivers/acp/grok.ts";
import { claudeNativeTarget, clearDownloads, codexNativeTarget, engineInstallFailure, grokNativeTarget, installClaudeNative, nativeInstallEnv, stageCodexNative, stageGrokNative, versionFrom, type NativeInstallProgress, type NativeRun } from "./engine-native-install.ts";
import { FUIGO_TARGETS, QUALIFIED_FUIGO_VERSION, fuigoVersionNewer, latestFuigoVersion, managedFuigoReceipt, nativeFuigoTarget, offeredFuigoVersion, probeNativeFuigo, qualifiedFuigoVersion, stageNativeFuigo, supportedFuigoVersion, verifyManagedFuigo, type FuigoProbe } from "./fuigo-native-update.ts";
import { findCliCandidates, isAppImageFuigo } from "./env-path.ts";
import { installNpmEngine, managedNpm, ownerUpdate, type NpmEngine } from "./engine-install-node.ts";
import { awaitCliTreeStopped, resolveCli, spawnCli } from "./procs.ts";

export { versionFrom };
/** The installed Fuigo's version for Health (HEALTH-DOCTOR-FUIGO-VERSION): the managed install's receipt first, else the
 * version the engine reports ("fuigo 1.0.39" reads as "1.0.39"). Never a pinned or qualified number. */
export async function installedFuigoVersion(root: string, instance: { instanceId: string; cli?: string; snapshot: { version?: string | null } }): Promise<string | null> {
  return (await managedFuigoReceipt(root, instance.instanceId, instance.cli))?.version ?? versionFrom(instance.snapshot.version);
}

/** The config key that keeps the saved Fuigo path a managed follow replaced, written once (FUIGOREPOINT-1020). */
export const FUIGO_CLI_BACKUP_KEY = "cliBeforeManagedFollow";
/** The config key naming a managed Fuigo the owner went back to with Use previous managed version: a follow leaves it. */
export const FUIGO_ROLLBACK_HOLD_KEY = "managedRollbackHold";
/** The version of the Fuigo this Murage ships: the bundled pin is the qualified cap (a test keeps them equal). */
export const BUNDLED_FUIGO_VERSION = QUALIFIED_FUIGO_VERSION;
/** True when `cli` lies inside the managed Fuigo store under `root`. */
export function insideManagedFuigo(root: string, cli: string | undefined): boolean {
  if (!cli || !isAbsolute(cli)) return false;
  const inside = relative(comparable(resolve(root, "fuigo")), comparable(resolve(cli)));
  return !!inside && !inside.startsWith("..") && !isAbsolute(inside);
}
async function fileSha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}
/** The executable target from the first bytes of a file, or null. */
async function headTarget(path: string): Promise<string | null> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return nativeFuigoTarget(head.subarray(0, bytesRead));
  } finally { await handle.close(); }
}
/**
 * FUIGOREPOINT-1020: a saved Fuigo path inside the managed store follows the managed current version. A managed install saves
 * a versioned folder (fuigo/<id>/<version>-<uuid>/fuigo), and nothing moved that saved path on, so an install from an older
 * Murage kept running its old Fuigo after Murage shipped a newer one. The current version is the newest verified managed
 * install on disk (receipt checked, executable unchanged), or the bundled Fuigo when the newest managed one is older than it
 * or there is none. Returns the path to save, or null to keep the saved one: a path outside the store, a managed version the
 * owner went back to (`hold`), or nothing verified to follow.
 */
export async function managedFuigoFollow(root: string, id: string, cli: string | undefined, options: { bundledCli?: string; target: string; hold?: string }): Promise<string | null> {
  // A managed install saves its path under the store's real folder, so a store reached through a link still counts.
  const realRoot = await realpath(root).catch(() => resolve(root));
  if (!cli || cli === options.hold || !(insideManagedFuigo(root, cli) || insideManagedFuigo(realRoot, cli))) return null;
  const parent = await realpath(join(resolve(root), "fuigo", id)).catch(() => null);
  const executable = options.target.startsWith("win32-") ? "fuigo.exe" : "fuigo";
  const folders = parent ? await readdir(parent).catch(() => [] as string[]) : [];
  const found: { cli: string; version: string }[] = [];
  for (const folder of folders) {
    const candidate = join(parent!, folder, executable);
    const receipt = await managedFuigoReceipt(root, id, candidate);
    if (receipt && receipt.target === options.target) found.push({ cli: candidate, version: receipt.version });
  }
  found.sort((a, b) => fuigoVersionNewer(a.version, b.version) ? -1 : fuigoVersionNewer(b.version, a.version) ? 1 : a.cli === cli ? -1 : b.cli === cli ? 1 : 0);
  let best: { cli: string; version: string } | undefined;
  for (const entry of found) {
    try {
      const receipt = await managedFuigoReceipt(root, id, entry.cli);
      if (receipt && await headTarget(entry.cli) === options.target && await fileSha256(entry.cli) === receipt.binarySha256) { best = entry; break; }
    } catch { /* an install that cannot be read is never followed */ }
  }
  const bundled = options.bundledCli ? await headTarget(options.bundledCli).then(target => target === options.target).catch(() => false) : false;
  const next = best && (!bundled || !fuigoVersionNewer(BUNDLED_FUIGO_VERSION, best.version)) ? best.cli : bundled ? options.bundledCli! : null;
  return next && next !== cli ? next : null;
}
type FollowEntry = { driver: string; config?: unknown };
/** Every Fuigo instance's saved managed path, followed (managedFuigoFollow). The replaced path is kept once under
 * FUIGO_CLI_BACKUP_KEY. Returns the changed instances only, or null when nothing changed, so running it again is a no-op. */
export async function followManagedFuigoInstances<T extends FollowEntry>(instances: Record<string, T>, root: string, options: { bundledCli?: string; target: string }): Promise<Record<string, T> | null> {
  const changed: Record<string, T> = {};
  for (const [id, entry] of Object.entries(instances)) {
    const config = entry.config;
    if (entry.driver !== "fuigoAgent" || !config || typeof config !== "object" || Array.isArray(config)) continue;
    const saved = config as Record<string, unknown>;
    if (typeof saved.cli !== "string") continue;
    const hold = typeof saved[FUIGO_ROLLBACK_HOLD_KEY] === "string" ? saved[FUIGO_ROLLBACK_HOLD_KEY] as string : undefined;
    if (isAppImageFuigo(saved.cli, options.bundledCli)) {
      const { cli, ...rest } = saved;
      changed[id] = { ...entry, config: { ...rest, bundledFuigo: true } };
      continue;
    }
    const next = await managedFuigoFollow(root, id, saved.cli, { ...options, hold });
    if (!next) continue;
    changed[id] = { ...entry, config: { ...saved, cli: next, [FUIGO_CLI_BACKUP_KEY]: typeof saved[FUIGO_CLI_BACKUP_KEY] === "string" ? saved[FUIGO_CLI_BACKUP_KEY] : saved.cli } };
  }
  return Object.keys(changed).length ? changed : null;
}

export interface ManagedEngineInstance {
  instanceId: string; driverKind: string; cli?: string;
  npm?: NpmEngine;
  bundledCli?: string;
  defaultSource?: "path" | "bundled";
  snapshot: { state: string; version?: string | null };
}
export interface EngineManagementStatus {
  installing?: boolean; npmUpdate?: boolean;
  replacement?: string;
  supported: boolean; installedVersion: string | null; latestVersion?: string;
  updateAvailable: boolean; message: string; busy: boolean;
  source?: "managed" | "bundled" | "path" | "custom" | "unknown";
  releaseSupported?: boolean; rollbackAvailable?: boolean; bundledAvailable?: boolean;
  /** Fuigo: the version Murage ships, and whether a Fuigo the owner chose outside the managed store is older than it. */
  bundledVersion?: string; olderThanBundled?: boolean;
  /** Set while a native install is running on this engine. */
  progress?: NativeInstallProgress;
}
interface Dependencies {
  root: string;
  getInstance: (id: string) => Promise<ManagedEngineInstance | undefined>;
  isBusy: () => boolean;
  /** Persist the verified path and reload providers. Must atomically refuse active turns. `hold` marks a managed version the
   * owner went back to, which a managed follow then leaves; any other activation clears the mark. */
  activate: (id: string, cli: string, expectedCli?: string | null, hold?: boolean) => Promise<void>;
  platform?: NodeJS.Platform;
  arch?: string;
  envPath?: string;
  fetch?: typeof fetch;
  run?: NativeRun;
  /** The engine path every other instance is configured with. A managed package one of them uses is never removed. */
  otherClis?: (id?: string) => readonly string[] | null;
  /** Forget what was found on PATH, so the next probe sees an engine that just arrived. */
  resetProbes?: (id?: string) => void | Promise<void>;
  codexProbe?: Parameters<typeof stageCodexNative>[0]["codexProbe"];
  fuigoProbe?: FuigoProbe;
  /** Clock for the release cache (tests). */
  now?: () => number;
}
/** How long a looked-up latest release is served before it is refreshed. */
export const LATEST_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const versionPattern = /^\d+\.\d+\.\d+$/;
// No output deadline. A registry can stay silent until an entire package has arrived.
function runInstaller(signal: AbortSignal): NativeRun {
  return (command, args, cwd, env) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnCli(command, args, { cwd, env: env ?? {}, stdio: "pipe" });
    const abort = () => {
      void awaitCliTreeStopped(child, 500, 3000).then(() => reject(signal.reason), reject);
    };
    signal.addEventListener("abort", abort, { once: true });
    child.stdin.end();
    let output = "", tail = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-16384); });
    child.stderr.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-16384); });
    child.once("error", reject);
    child.once("close", status => {
      signal.removeEventListener("abort", abort);
      if (status === 0) return resolve(output);
      const code = /^npm (?:error|ERR!) code ([A-Z0-9_]+)\b/im.exec(tail)?.[1];
      reject(Object.assign(new Error(), { code }));
    });
  });
}
function insideNativeStore(root: string, cli: string) {
  return /^claude-[a-zA-Z0-9]{6}$/.test(relative(root, cli).split(sep)[0]!);
}
function newer(a: string, b: string): boolean {
  const aa = a.split(".").map(Number), bb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) { if (aa[i] !== bb[i]) return aa[i]! > bb[i]!; }
  return false;
}
/** Present in any state, even one too old to run: a version was read from it. */
const present = (instance: ManagedEngineInstance) => instance.snapshot.state === "available" || versionFrom(instance.snapshot.version) !== null;
/** Fixed vendor identity; renderer supplies only instance ID and action.
 * Existing CLI and user config are untouched until --version succeeds and the
 * caller's idle gate permits activation.
 */
export class EngineManager {
  private running = false;
  private closing = false;
  private nativeJob?: { id: string; controller: AbortController };
  private replacements = new Map<string, { cli: string; candidate: string; expected: string; version: string }>();
  private npmJobs = new Map<string, { cli?: string; controller: AbortController; done: Promise<EngineManagementStatus> }>();

  async stop(id: string) {
    if (this.nativeJob?.id === id) {
      this.nativeJob.controller.abort();
      return { stopped: true };
    }
    const job = this.npmJobs.get(id);
    job?.controller.abort();
    await job?.done.catch(() => {});
    return { stopped: !!job };
  }
  shutdown() {
    this.closing = true;
    this.nativeJob?.controller.abort();
    for (const job of this.npmJobs.values()) job.controller.abort();
  }
  /** The native install under way. Status reads it without probing the engine, so a progress poll costs nothing. */
  private installing: { id: string; progress: NativeInstallProgress } | null = null;
  private versions = new Map<string, string>();
  /** When each driver's latest release was last looked up, and the lookup in flight. */
  private checkedAt = new Map<string, number>();
  private refreshing = new Map<string, Promise<void>>();
  private deps: Dependencies;
  constructor(deps: Dependencies) { this.deps = deps; }
  private async instance(id: string) {
    const instance = await this.deps.getInstance(id);
    if (!instance) throw new Error("Engine not found. Refresh Settings and try again.");
    return instance;
  }
  private supported(instance: ManagedEngineInstance) {
    const platform=this.deps.platform??process.platform;
    if (instance.driverKind === "claudeAgent") return !present(instance) && process.env.MURAGE_CLOUD_ROLE !== "home" && claudeNativeTarget(platform, this.deps.arch ?? process.arch) !== null;
    if (instance.driverKind === "fuigo") return (platform === "darwin" || (["linux", "win32"].includes(platform) && (this.deps.arch ?? process.arch) === "x64")) && (FUIGO_TARGETS as readonly string[]).includes(`${platform}-${this.deps.arch ?? process.arch}`);
    // Only a Grok that is missing, too old to run bots, or put here by Murage: any other the owner installed updates itself. Theirs stays on the computer.
    if (instance.driverKind === "grokAgent") return process.env.MURAGE_CLOUD_ROLE !== "home" && (!present(instance) || !grokRunsBots(instance.snapshot.version) || /^grok-\d/.test(relative(this.deps.root, instance.cli ?? "").split(sep)[0]!))
      && grokNativeTarget(platform, this.deps.arch ?? process.arch) !== null;
    return instance.driverKind === "codex" && codexNativeTarget(platform, this.deps.arch ?? process.arch) !== null;
  }
  async status(id: string): Promise<EngineManagementStatus> {
    if (this.npmJobs.has(id)) return { supported: false, installedVersion: null, updateAvailable: false, message: "", busy: true, installing: true };
    return this.describe(id);
  }
  private async describe(id: string): Promise<EngineManagementStatus> {
    if (this.installing?.id === id) return { supported: true, installedVersion: null, updateAvailable: false, message: "", busy: true, installing: true, progress: this.installing.progress };
    const instance = await this.instance(id);
    const installedVersion = versionFrom(instance.snapshot.version);
    const latestVersion = this.versions.get(instance.driverKind);
    const file = instance.npm && (instance.cli && instance.cli !== instance.npm.cli ? instance.cli : findCliCandidates(instance.npm.cli)[0]);
    const npmUpdate = !!(instance.npm && file && managedNpm(instance.npm, file) && (!instance.cli || instance.cli === instance.npm.cli));
    if (instance.driverKind === "fuigo") {
      const receipt = await managedFuigoReceipt(this.deps.root, id, instance.cli);
      const source = receipt ? "managed" : instance.cli && instance.cli !== "fuigo"
        ? instance.cli === instance.bundledCli ? "bundled" : "custom" : instance.defaultSource ?? "unknown";
      const supported = this.supported(instance), releaseSupported = latestVersion ? supportedFuigoVersion(latestVersion) : undefined;
      // A Fuigo the owner chose outside the managed store stays theirs, and Settings says plainly when it is older than the built-in one.
      const olderThanBundled = !!(instance.bundledCli && installedVersion && (source === "custom" || source === "path" || source === "unknown")
        && !insideManagedFuigo(this.deps.root, instance.cli) && fuigoVersionNewer(BUNDLED_FUIGO_VERSION, installedVersion));
      return { supported, installedVersion, latestVersion, source, ...(npmUpdate && !instance.bundledCli ? { npmUpdate } : {}), releaseSupported, busy: this.running, bundledVersion: BUNDLED_FUIGO_VERSION, olderThanBundled,
        updateAvailable: !!(latestVersion && installedVersion && newer(latestVersion, installedVersion)),
        rollbackAvailable: !!(receipt?.previousManagedCli && await managedFuigoReceipt(this.deps.root, id, receipt.previousManagedCli)),
        bundledAvailable: !!instance.bundledCli,
        message: olderThanBundled ? `This Fuigo is version ${installedVersion}, older than the built-in Fuigo ${BUNDLED_FUIGO_VERSION}. With it, Murage can't confirm your approval settings.`
          : !supported ? "Native Fuigo update isolation is not qualified on this platform. The selected engine is unchanged."
          : latestVersion && installedVersion && newer(installedVersion, latestVersion) ? `You have Fuigo ${installedVersion}, which is newer than this Murage version offers. It stays as it is.`
          : releaseSupported === false ? "The latest Fuigo release is outside this Murage version’s compatibility range. Keep the current engine."
          : source === "custom" || source === "path" || source === "unknown" ? "Your existing Fuigo selection is preserved. Choose Use managed Fuigo to opt in to verified native updates; no Node.js or npm is required."
          : "Fuigo updates independently of Murage. Native downloads are checksum, architecture and ACP-compatibility checked before use; no Node.js or npm is required." };
    }
    if (instance.npm) return { supported: false, installedVersion, updateAvailable: false, npmUpdate, busy: this.running, message: file && !npmUpdate ? ownerUpdate(instance.npm, file) : "" };
    if (instance.driverKind === "claudeAgent") return { supported: this.supported(instance), installedVersion, updateAvailable: false, busy: this.running,
      message: this.supported(instance) ? "Murage downloads Claude Code from Anthropic and checks it before it runs. No Node.js needed."
        : "Use the engine’s setup guide to install or update on this platform." };
    return { supported: this.supported(instance), installedVersion, latestVersion,
      updateAvailable: !!(latestVersion && installedVersion && newer(latestVersion, installedVersion)),
      busy: this.running,
      message: this.supported(instance) && instance.driverKind === "grokAgent" && !present(instance) ? "Murage downloads Grok from xAI and checks it before it runs."
        : this.supported(instance) ? "Murage keeps your current engine until the new version is verified. No Node.js needed."
        : "Use the engine’s setup guide to install or update on this platform." };
  }
  /** The latest release, as last seen. Settings asks on every visit: the
   *  answer it already has comes back at once, and a lookup older than the TTL
   *  is refreshed in the background for the next visit. Only the first visit,
   *  or an install (`fresh`), waits on the registry. */
  async check(id: string, options: { fresh?: boolean } = {}): Promise<EngineManagementStatus> {
    const instance = await this.instance(id);
    // Claude Code updates itself: there is no release of ours to look up.
    if (instance.driverKind === "claudeAgent" || (instance.driverKind !== "fuigo" && !this.supported(instance))) return this.status(id);
    const kind = instance.driverKind, now = (this.deps.now ?? Date.now)();
    if (!options.fresh && this.versions.has(kind)) {
      if (now - (this.checkedAt.get(kind) ?? 0) >= LATEST_VERSION_TTL_MS) this.refreshInBackground(kind);
      return this.status(id);
    }
    await this.lookUp(kind);
    return this.status(id);
  }
  /** One lookup per driver at a time; a second caller joins it. */
  private lookUp(kind: string): Promise<void> {
    let pending = this.refreshing.get(kind);
    if (!pending) {
      pending = this.fetchLatest(kind).then(version => {
        this.versions.set(kind, version);
        this.checkedAt.set(kind, (this.deps.now ?? Date.now)());
      }).finally(() => { this.refreshing.delete(kind); });
      this.refreshing.set(kind, pending);
    }
    return pending;
  }
  private refreshInBackground(kind: string): void {
    // The release already shown stays until a newer lookup succeeds.
    this.lookUp(kind).catch(() => { /* kept: the last known release */ });
  }
  private async fetchLatest(kind: string): Promise<string> {
    // Capped at the release this Murage version is qualified for: a newer
    // registry latest is offered as the cap, so an owner on it sees up to date.
    if (kind === "fuigo") return offeredFuigoVersion(await latestFuigoVersion(this.deps.fetch));
    const packageName = kind === "grokAgent" ? "@xai-official%2Fgrok" : "@openai%2Fcodex";
    const response = await (this.deps.fetch ?? fetch)(`https://registry.npmjs.org/${packageName}/latest`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!response.ok) throw new Error("Could not check for engine updates. Try again.");
    const metadata = await response.json() as { version?: unknown };
    if (typeof metadata.version !== "string" || !versionPattern.test(metadata.version)) throw new Error("The update service returned an unsupported version. Try again later.");
    return metadata.version;
  }
  async updateClaude(id: string, selected: string | undefined) {
    if (process.env.MURAGE_CLOUD_ROLE === "home") throw new Error("Cloud engine updates are managed with the home image");
    if (selected && selected !== "claude" && !insideNativeStore(this.deps.root, selected)) {
      if (isAbsolute(selected) && !statSync(selected, { throwIfNoEntry: false })) {
        throw Object.assign(new Error("Open Settings, Engines and install Claude Code there, then try again."), { murageCode: CLAUDE_NOT_STARTABLE });
      }
      throw new Error(`Your chosen Claude Code runs through ${resolveCli(selected).command}. Use its original installer, then check again.`);
    }
    const result = await this.install(id, { claudeUpdate: true });
    if (!result.installedVersion) throw new Error("Check the selected Claude Code in Settings.");
    return { version: result.installedVersion, native: true };
  }

  private async switchNative(id: string, instance: ManagedEngineInstance, staged: { cli: string; candidate: string }) {
    const signal = this.nativeJob!.controller.signal;
    if (this.deps.isBusy()) throw new Error("active tasks");
    await prepareNativeSwitch(this.deps.root, staged.candidate, instance.cli, signal);
    signal.throwIfAborted();
    if (this.deps.isBusy()) throw new Error("active tasks");
    // Activation atomically saves the new executable. An ambiguous write must leave both copies intact.
    this.nativeJob = undefined;
    await this.deps.activate(id, staged.cli, instance.cli ?? null);
    this.replacements.delete(id);
    const others = this.deps.otherClis?.(id);
    if (others) await clearOldNative(this.deps.root, [staged.cli, ...others, ...Array.from(this.replacements.values(), item => item.cli)]).catch(() => {});
  }

  private async npmInstall(id: string, update: boolean, signal: AbortSignal) {
    const instance = await this.instance(id);
    const { npm, cli } = instance;
    if (!npm || instance.bundledCli) throw new Error("Keep the selected engine and use its setup guide to update it.");
    if (cli && cli !== npm.cli) throw new Error(`Keep your selected engine. ${ownerUpdate(npm, cli)}`);
    if (Array.from(this.npmJobs.values()).some(job => job.cli === npm.cli)) throw new Error("This engine is already installing.");
    this.npmJobs.get(id)!.cli = npm.cli;
    await installNpmEngine(npm, update, this.deps.run ?? runInstaller(signal), this.deps.root, signal, async () => {
      const current = await this.instance(id);
      if (this.deps.isBusy() || current.cli !== cli || current.npm?.pkg !== npm.pkg || current.bundledCli) throw new Error("Selection changed.");
      return this.deps.otherClis ? this.deps.otherClis(id) : [];
    });
    await this.deps.resetProbes?.(id);
    const found = await this.describe(id);
    if (!found.installedVersion && instance.driverKind !== "minimax") throw new Error(`Murage could not find ${npm.name}. Check its setup guide, then try again.`);
    return found;
  }
  async install(id: string, options: { allowCustom?: boolean; claudeUpdate?: boolean; npm?: "install-npm" | "update-npm" } = {}): Promise<EngineManagementStatus> {
    if (this.closing || this.running || this.npmJobs.has(id) || this.deps.isBusy()) throw new Error("Finish or stop running tasks before updating an engine.");
    if (options.npm) {
      const controller = new AbortController();
      const done = this.npmInstall(id, options.npm === "update-npm", controller.signal).finally(() => this.npmJobs.delete(id));
      this.npmJobs.set(id, { controller, done });
      return done;
    }
    this.running = true;
    this.nativeJob = { id, controller: new AbortController() };
    try {
      const instance = await this.instance(id);
      this.nativeJob.controller.signal.throwIfAborted();
      if (instance.driverKind === "fuigo") {
        const expectedCli = instance.cli ?? null;
        if (!this.supported(instance)) throw new Error("Native Fuigo installation is not supported on this platform.");
        const status = await this.status(id);
        if (!options.allowCustom && status.source !== "managed" && status.source !== "bundled") throw new Error("Choose Use managed Fuigo explicitly to replace the current custom or PATH selection.");
        await this.check(id, { fresh: true });
        const version = this.versions.get("fuigo")!;
        if (!qualifiedFuigoVersion(version)) throw new Error("This Fuigo release is not supported by this Murage version.");
        // An owner already on a newer Fuigo keeps it: never a downgrade. A
        // managed install's receipt names its version when the probe did not.
        const current = status.installedVersion ?? (await managedFuigoReceipt(this.deps.root, id, instance.cli))?.version ?? null;
        if (current && fuigoVersionNewer(current, version)) { this.running = false; return this.status(id); }
        let cli: string;
        try {
          cli = await stageNativeFuigo({ root: this.deps.root, id, version, target: `${this.deps.platform ?? process.platform}-${this.deps.arch ?? process.arch}`, fetcher: this.deps.fetch, probe: this.deps.fuigoProbe,
            ...(status.source === "managed" && instance.cli ? { previousManagedCli: instance.cli } : {}) });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "FUIGO_INCOMPATIBLE") throw error;
          throw new Error(engineInstallFailure("Fuigo", error, "Native Fuigo download or compatibility verification failed. The selected engine is unchanged. No Node.js/npm setup is needed.", "The selected engine is unchanged."), { cause: error });
        }
        await this.activateFuigo(id, cli, expectedCli);
        this.running = false;
        return this.status(id);
      }
      if (instance.driverKind === "claudeAgent") {
        if (present(instance) && !options.claudeUpdate) { this.running = false; return this.status(id); }
        const missing = instance.cli && isAbsolute(instance.cli) && !statSync(instance.cli, { throwIfNoEntry: false }) ? instance.cli : undefined;
        if (options.allowCustom) {
          const pending = this.replacements.get(id);
          if (!pending || !missing || pending.expected !== missing || await this.claudeVersion(pending.cli) !== pending.version)
            throw new Error("The Claude Code selection changed. Check again.");
          await this.switchNative(id, instance, pending);
        } else {
          if (!options.claudeUpdate && !this.supported(instance)) throw new Error("Managed installation is not supported for this engine on this platform. Use its setup guide.");
          const staged = await this.installClaude(id, options.claudeUpdate);
          if (options.claudeUpdate) {
            const current = versionFrom(instance.snapshot.version);
            if (!current || !newer(staged.version, current)) {
              await rm(staged.candidate, { recursive: true, force: true }).catch(() => {});
              throw new Error("Murage couldn’t verify a newer Claude Code. Your current version is unchanged.");
            }
          }
          if (missing) {
            this.replacements.set(id, { ...staged, expected: missing });
            return { supported: false, installedVersion: null, replacement: staged.version, updateAvailable: false, busy: false,
              message: "Your selected Claude Code is missing. Murage verified a new copy in its own folder." };
          }
          await this.switchNative(id, instance, staged);
        }
        this.installing = null; this.running = false;
        await this.deps.resetProbes?.();
        const found = await this.status(id);
        if (!found.installedVersion) throw new Error("Claude Code is installed, and Murage can't see it yet. Choose Check again, or restart Murage.");
        return found;
      }
      if (!this.supported(instance)) throw new Error("Managed installation is not supported for this engine on this platform. Use its setup guide.");
      await this.check(id, { fresh: true });
      const version = this.versions.get(instance.driverKind)!;
      const grok = instance.driverKind === "grokAgent";
      // An owner already on a newer Codex keeps it: never a downgrade, as with Fuigo.
      const current = versionFrom(instance.snapshot.version);
      if (current && newer(current, version)) { this.running = false; return this.status(id); }
      await clearDownloads(this.deps.root, this.deps.otherClis?.());
      this.installing = { id, progress: { phase: "download", received: 0, total: 0 } };
      let activationAttempted = false, staged: { cli: string; candidate: string } | undefined;
      try {
        staged = grok ? await stageGrokNative({ ...this.nativeOptions(id), version })
          : await stageCodexNative({ ...this.nativeOptions(id), version, codexProbe: this.deps.codexProbe });
        if (this.deps.isBusy()) throw new Error("active tasks");
        activationAttempted = true;
        await this.switchNative(id, instance, staged);
      } catch (error) {
        if (staged && !activationAttempted) await rm(staged.candidate, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }).catch(() => {});
        // Never forward vendor output or environment paths.
        throw new Error(activationAttempted
          ? "Engine activation did not complete. Check the selected engine in Settings before retrying."
          : grok && !current ? engineInstallFailure("Grok", error, "Grok could not be installed. Finish running tasks, check your connection, then try again.")
          : engineInstallFailure(grok ? "Grok" : "Codex", error, "Engine installation could not be verified or activated. Your previous engine is unchanged. Finish running tasks, check your connection, then retry.", "Your previous engine is unchanged."), { cause: error });
      }
      this.installing = null; this.running = false;
      return this.status(id);
    } finally { this.nativeJob = undefined; this.installing = null; this.running = false; }
  }
  private nativeOptions(id: string) {
    const signal = this.nativeJob!.controller.signal;
    const fetcher: typeof fetch = (url, init) => (this.deps.fetch ?? fetch)(url, { ...init,
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    return { root: this.deps.root, platform: this.deps.platform ?? process.platform, arch: this.deps.arch ?? process.arch, fetcher,
      run: this.deps.run ?? runInstaller(signal), envPath: this.deps.envPath ?? process.env.PATH,
      onProgress: (progress: NativeInstallProgress) => { this.installing = { id, progress }; } };
  }
  private async claudeVersion(cli: string) {
    const folder = probeFolder();
    return versionFrom(await (this.deps.run ?? runInstaller(this.nativeJob!.controller.signal))(cli, ["--version"], folder,
      nativeInstallEnv({ path: this.deps.envPath, temp: folder })));
  }
  private async installClaude(id: string, update = false) {
    const root = this.deps.root;
    await clearDownloads(root, this.deps.otherClis?.());
    this.installing = { id, progress: { phase: "download", received: 0, total: 0 } };
    await mkdir(root, { recursive: true, mode: 0o700 });
    const candidate = await mkdtemp(join(root, "claude-"));
    try {
      await installClaudeNative({ ...this.nativeOptions(id), candidate, update });
      const cli = join(candidate, ".local", "bin", (this.deps.platform ?? process.platform) === "win32" ? "claude.exe" : "claude");
      const target = relative(await realpath(candidate), await realpath(cli));
      if (isAbsolute(target) || target.startsWith(".." + sep)) throw new Error("Unexpected launcher");
      const version = await this.claudeVersion(cli);
      if (!version) throw new Error("Version missing");
      return { cli, candidate, version };
    } catch (error) {
      await rm(candidate, { recursive: true, force: true }).catch(() => {});
      throw new Error(engineInstallFailure("Claude Code", error, "Claude Code could not be installed. Check your connection and try again."));
    }
  }

  private async activateFuigo(id: string, cli: string, expectedCli: string | null, hold = false): Promise<void> {
    const current = await this.instance(id);
    if ((current.cli ?? null) !== expectedCli) throw new Error("The selected Fuigo engine changed while verification ran. Refresh Settings before changing it again.");
    if (this.deps.isBusy()) throw new Error("Tasks started while verifying Fuigo. Finish them before activating the update; the selected engine is unchanged.");
    try { await (hold ? this.deps.activate(id, cli, expectedCli, true) : this.deps.activate(id, cli, expectedCli)); }
    catch { throw new Error("Fuigo activation did not complete. Check the selected engine in Settings before retrying; no task was retried automatically."); }
  }
  async rollback(id: string): Promise<EngineManagementStatus> {
    if (this.running || this.deps.isBusy()) throw new Error("Finish or stop running tasks before changing Fuigo.");
    this.running = true;
    try {
      const instance = await this.instance(id);
      if (!this.supported(instance)) throw new Error("Native Fuigo update isolation is not qualified on this platform. Keep the selected engine.");
      const expectedCli = instance.cli ?? null;
      const current = instance.driverKind === "fuigo" ? await managedFuigoReceipt(this.deps.root, id, instance.cli) : null;
      if (!current?.previousManagedCli) throw new Error("No previous verified managed Fuigo version is available.");
      await verifyManagedFuigo(this.deps.root, id, current.previousManagedCli, `${this.deps.platform ?? process.platform}-${this.deps.arch ?? process.arch}`, this.deps.fuigoProbe);
      await this.activateFuigo(id, current.previousManagedCli, expectedCli, true); this.running = false; return this.status(id);
    } finally { this.running = false; }
  }
  async useBundled(id: string): Promise<EngineManagementStatus> {
    if (this.running || this.deps.isBusy()) throw new Error("Finish or stop running tasks before changing Fuigo.");
    this.running = true;
    try {
      const instance = await this.instance(id);
      if (instance.driverKind !== "fuigo" || !instance.bundledCli) throw new Error("This installation has no declared bundled Fuigo fallback.");
      if (!this.supported(instance)) throw new Error("Native Fuigo update isolation is not qualified on this platform. Keep the selected engine.");
      const expectedCli = instance.cli ?? null;
      const stat = await lstat(instance.bundledCli);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024 * 1024 || nativeFuigoTarget(await readFile(instance.bundledCli)) !== `${this.deps.platform ?? process.platform}-${this.deps.arch ?? process.arch}`) throw new Error("The bundled Fuigo executable could not be verified.");
      await mkdir(this.deps.root, { recursive: true, mode: 0o700 });
      const scratch = await mkdtemp(join(this.deps.root, "fuigo-bundle-probe-")); let cleanupSafe = true;
      try {
        const proof = await (this.deps.fuigoProbe ?? probeNativeFuigo)(instance.bundledCli, undefined, scratch);
        if (proof.protocolVersion !== 1 || !proof.loadSession || !proof.sessionCreated) throw new Error("The bundled Fuigo protocol could not be verified.");
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "FUIGO_PROBE_CLEANUP") cleanupSafe = false; throw error; }
      finally { if (cleanupSafe) await rm(scratch, { recursive: true, force: true }); }
      await this.activateFuigo(id, instance.bundledCli, expectedCli); this.running = false; return this.status(id);
    } finally { this.running = false; }
  }
}
