// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { augmentedPath, captureOwnerEnv, findCliCandidates, managedBins, resetPathCache } from "./env-path.ts";
import { newNpmFolder, syncPackage } from "./engine-install-store.ts";
import { verifyNpmCodex, versionFrom, engineInstallFailure, nativeInstallEnv, type NativeRun } from "./engine-native-install.ts";
import { probeFolder } from "./probe-folder.ts";
import { versionInRange } from "../shared/announcements.ts";
import { cachedCliVersion } from "./cli-version-cache.ts";
import type { EngineInstall } from "./contracts.ts";
import { execCli, resolveEngineExecutable } from "./procs.ts";

type Runtime = NonNullable<EngineInstall["nodeRuntime"]>;
type Versions = Pick<Runtime, "nodeVersion" | "npmVersion">;

const runInstallProbe: typeof execCli = (name, args, options, done) =>
  execCli(name, args, { ...options, killSignal: "SIGKILL", maxBuffer: 4096 }, (error, stdout, stderr) => {
    const version = /^v?(\d{1,4}\.\d{1,4}\.\d{1,6})$/.exec(stdout.trim())?.[1] ?? "";
    done(error, version, stderr);
  });
const PROBE_TIMEOUT = 2000;

export async function probeNodeInstallVersions(env: NodeJS.ProcessEnv, reuse = false): Promise<Versions> {
  const cleanEnv = { ...env };
  delete cleanEnv.NODE_OPTIONS;
  const readVersion = async (name: "node" | "npm") => {
    const { error, stdout } = reuse
      ? await cachedCliVersion(name, cleanEnv, runInstallProbe, PROBE_TIMEOUT)
      : await new Promise<{ error: Error | null; stdout: string }>(resolve => {
        runInstallProbe(name, ["--version"], { env: cleanEnv, timeout: PROBE_TIMEOUT }, (error, stdout) => resolve({ error, stdout }));
      });
    return error ? null : stdout || null;
  };
  const [nodeVersion, npmVersion] = await Promise.all([readVersion("node"), readVersion("npm")]);
  return { nodeVersion, npmVersion };
}

export function nodeInstallRuntime(install: EngineInstall, versions: Versions): Runtime {
  const { nodeVersion } = versions;
  const [major, minor = "0", patch = "0"] = install.nodeMinimum?.split(".") ?? [];
  const nodeProblem = !nodeVersion ? "missing"
    : !versionInRange(nodeVersion, `>=${major}.${minor}.${patch}`) ? "too-old"
    : install.nodeRange && !versionInRange(nodeVersion, install.nodeRange) ? "unsupported"
    : null;
  return { ...versions, nodeProblem };
}

export interface NpmEngine {
  name: string; cli: string; install: EngineInstall; args: string[]; pkg: string;
}

export function managedNpm(engine: NpmEngine, file = findCliCandidates(engine.cli)[0]) {
  const dir = managedBins.get(engine.cli);
  return !!(file && dir && !relative(dir, dirname(file)));
}

export function ownerUpdate(engine: NpmEngine, file: string) {
  return `Your existing ${engine.name} is at ${file.replace(/[\r\n]/g, " ")}. Use its original installer or, for npm, run npm ${engine.args.join(" ")} there, then check again.`;
}

export async function installNpmEngine(engine: NpmEngine, update: boolean, run: NativeRun, root: string, signal: AbortSignal,
  beforePublish: () => Promise<readonly string[] | null>): Promise<void> {
  const { cli, install, name, args, pkg } = engine;
  const owner = await captureOwnerEnv({ deadline: Date.now() + 30_000 });
  signal.throwIfAborted();
  const current = findCliCandidates(cli)[0];
  if (current && !update) {
    const managed = managedNpm(engine, current);
    if (!managed && cli !== "mmx") return;
    if (versionFrom(await run(current, ["--version"], probeFolder(), nativeInstallEnv({ path: augmentedPath(), temp: probeFolder() })).catch(() => ""))) return;
    if (!managed) throw new Error(ownerUpdate(engine, current));
  }
  if (update && !managedNpm(engine, current)) throw new Error(current ? ownerUpdate(engine, current) : `Install ${name} first, then check again.`);
  if (owner.capture === "fallback") throw new Error("Murage couldn’t read your npm settings. Try again.");
  const folder = probeFolder();
  const env = nativeInstallEnv({ path: augmentedPath(), temp: folder });
  // Keep the owner's npm policy and network settings without forwarding unrelated secrets to install hooks.
  for (const [key, value] of Object.entries(owner.env)) {
    if (/^(?:https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|npm_config_(?:prefix|ignore_scripts|allow_scripts|strict_allow_scripts|userconfig|globalconfig|registry|proxy|https_proxy|noproxy|cafile|strict_ssl|offline|engine_strict|before|min_release_age))$/i.test(key)) env[key] = value;
  }
  const runtime = nodeInstallRuntime(install, await probeNodeInstallVersions(env));
  const nodeLine = runtime.nodeProblem === "unsupported"
    ? `This version of Node.js cannot run ${name}. Get a supported version from the setup guide, then try again.`
    : `Install Node.js ${install.nodeMinimum} or newer with npm, then try again.`;
  if (runtime.nodeProblem || !runtime.npmVersion) throw new Error(nodeLine);
  const launcher = resolveEngineExecutable("npm", env, folder, true);
  if (!launcher) throw new Error(nodeLine);
  const invoke = async (args: string[]) => {
    signal.throwIfAborted();
    return run(launcher.command, [...launcher.args, ...args], folder, env);
  };
  let candidate: Awaited<ReturnType<typeof newNpmFolder>> | undefined;
  try {
    const prefix = (await invoke(["prefix", "-g"])).trim();
    // --prefix otherwise changes which etc/npmrc npm reads, including its registry and script policy.
    const globalConfig = (await invoke(["config", "get", "globalconfig"])).trim();
    if (![prefix, globalConfig].every(path => isAbsolute(path) && !/[\r\n\0]/.test(path))) throw new Error();
    if (!current && existsSync(join(prefix, process.platform === "win32" ? "" : "lib", "node_modules", pkg))) {
      throw Object.assign(new Error(), { code: "EXISTING" });
    }
    candidate = await newNpmFolder(root, cli);
    await invoke([...args, "--prefix", candidate.folder, "--globalconfig", globalConfig]);
    signal.throwIfAborted();
    if (cli === "codex") await verifyNpmCodex(candidate.launcher, candidate.folder, run, augmentedPath());
    else {
      const version = await run(candidate.launcher, ["--version"], folder, nativeInstallEnv({ path: augmentedPath(), temp: folder })).catch(() => "");
      if (!versionFrom(version)) throw Object.assign(new Error(), { code: "NO_VERSION" });
    }
    await syncPackage(candidate.folder, signal);
    const pinned = await beforePublish();
    resetPathCache();
    signal.throwIfAborted();
    if (findCliCandidates(cli)[0] !== current) throw Object.assign(new Error(), { code: "EXISTING" });
    await candidate.publish(pinned, update);
  } catch (error) {
    if (signal.aborted) throw new Error("Installation stopped. Your previous engine is unchanged.");
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "NO_VERSION") throw new Error(`Murage could not find a working ${name}. Check its setup guide, then try again.`);
    if (code === "EBADENGINE" || code === "ENOENT") throw new Error(nodeLine);
    if (code === "EXISTING" || code === "EEXIST") throw new Error(`Another copy of ${name} is already here. Select it in Settings, Engines, then check again.`);
    const network = /^(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|FETCH_ERROR|ERR_SOCKET_TIMEOUT)$/.test(code ?? "");
    const next = network ? "Check your internet connection and try again." : "Check the engine’s setup guide, then try again.";
    throw new Error(engineInstallFailure(name, error, `${name} could not be installed. ${next}`));
  } finally { await candidate?.discard(); }
}
