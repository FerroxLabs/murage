// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { versionInRange } from "../shared/announcements.ts";
import { cachedCliVersion } from "./cli-version-cache.ts";
import type { EngineInstall } from "./contracts.ts";
import { execCli } from "./procs.ts";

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
