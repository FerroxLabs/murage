// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A Node child that carries nothing of the Windows hide preload (shared/win-hide-child-process.cjs). On Windows every child_process launch
// of a test process repairs NODE_OPTIONS with the shipped preload, so a fixture that installs its own copy (a mutant, a guard ordered
// among other preloads) found the shipped one already installed and never ran. This launch goes to the native binding those wrappers call,
// the same way on every platform: the child starts with exactly `env` minus NODE_OPTIONS and `nodeOptions` as its only preloads.
/** @returns {{ status: number | null, signal: string | null, error: number | undefined, stdout: string, stderr: string }} */
export function spawnNodeFreshRealm(args, { env = process.env, nodeOptions = "", timeout = 30_000 } = {}) {
  const envPairs = Object.entries(env).filter(([key, value]) => value !== undefined && !/^NODE_OPTIONS$/i.test(key)).map(([key, value]) => `${key}=${value}`);
  if (nodeOptions) envPairs.push(`NODE_OPTIONS=${nodeOptions}`);
  const result = process.binding("spawn_sync").spawn({
    file: process.execPath, args: [process.execPath, ...args], envPairs, windowsHide: true, timeout, killSignal: 15,
    stdio: [{ type: "pipe", readable: true, writable: false }, { type: "pipe", readable: false, writable: true }, { type: "pipe", readable: false, writable: true }],
  });
  return { status: result.status, signal: result.signal, error: result.error, stdout: String(result.output?.[1] ?? ""), stderr: String(result.output?.[2] ?? "") };
}
