// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, symlinkSync } from "node:fs";
import { join, win32 } from "node:path";
import { waitForExit } from "./cleanup.ts";

/** Expected inventory spelling for a fixture under an absolute local directory. */
export function expectedInventoryRoot(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  const slashes = path.replaceAll("\\", "/");
  return /^[a-z]:/i.test(slashes) ? slashes.charAt(0).toUpperCase() + slashes.slice(1).toLowerCase() : slashes;
}

/** OS plumbing for a fixture child, without inheriting credentials or engine discovery. */
export function fixturePlatformEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keys = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "MURAGE_ENGINE_EXCLUSION_PATH"]);
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => keys.has(key.toUpperCase()) && value !== undefined));
}


// Only metadata is inspected through these links. Commands naming them are never executed.
export const systemFolder = process.platform === "win32" ? process.env.SystemRoot ?? "C:\\Windows" : "/etc";
export const systemBin = process.platform === "win32" ? join(systemFolder, "System32") : "/usr/bin";
export const systemEtc = process.platform === "win32" ? join(systemBin, "drivers", "etc") : "/etc";
export const systemHosts = join(systemEtc, "hosts");

/** Directory junctions exercise Windows reparse-point escapes without elevation.
 * File links require Developer Mode (the Windows gate checks that prerequisite).
 */
export function fixtureLink(target: string, path: string, kind: "dir" | "file", platform: NodeJS.Platform = process.platform): void {
  symlinkSync(target, path, platform === "win32" && kind === "dir" ? "junction" : kind);
}

/** Deny this fixture's reader, returning the exact undo operation before cleanup.
 * A Windows deny ACE wins over inherited allow entries, just as mode 000 does for a POSIX user.
 */
export function denyFixtureRead(path: string, platform: NodeJS.Platform = process.platform): () => void {
  if (platform !== "win32") {
    chmodSync(path, 0o000);
    return () => chmodSync(path, 0o600);
  }
  // by full path: with Git for Windows' own folder first on PATH, plain "whoami.exe" is a Unix one that knows no /user
  const system = (name: string) => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
  const sid = execFileSync(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true, encoding: "utf8" }).match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw new Error("The fixture could not resolve its Windows user SID");
  execFileSync(system("icacls.exe"), [path, "/deny", `*${sid}:(R)`], { windowsHide: true, stdio: "pipe" });
  return () => { execFileSync(system("icacls.exe"), [path, "/remove:d", `*${sid}`], { windowsHide: true, stdio: "pipe" }); };
}


/** Match the desktop's shutdown request: Windows kill() bypasses the server's
 * cleanup and flush handlers, so fixture servers need a private IPC channel.
 */
export async function stopFixtureServer(child: ChildProcess | undefined, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32") {
    // A server that was just killed loses its channel a moment before its exit is reported. One that is still there without a channel is the failure.
    const exited = async () => {
      for (const until = Date.now() + 2_000; child.exitCode === null && child.signalCode === null && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
      return child.exitCode !== null || child.signalCode !== null;
    };
    if (!child.connected) {
      if (await exited()) return;
      throw new Error("Windows fixture server needs an IPC channel for graceful shutdown");
    }
    // A server that was just killed can still read as connected: the message then meets a closed pipe (EPIPE), which without a callback is an
    // error nobody caught. A server that is still there and did not get the message is a real failure and is thrown.
    let unsent: Error | null = null;
    child.send({ type: "murage:close" }, error => { unsent = error; });
    await new Promise<void>(resolve => setImmediate(resolve));
    if (unsent) {
      if (await exited()) return;
      throw unsent;
    }
    await waitForExit(child, { graceMs: 8_000 });
  } else {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 8_000 });
  }
}

// Windows reports a self-SIGKILL as exit 1. Require a synchronous receipt from
// the actual kill call so an exception, failed spawn or watchdog cannot pass.
const receipt = "[fixture self SIGKILL]";
export const selfKillSource = process.platform !== "win32" ? "" : `
{
  const { writeSync } = await import("node:fs");
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (pid === process.pid && signal === "SIGKILL") writeSync(2, ${JSON.stringify(receipt + "\n")});
    return kill(pid, signal);
  };
}
`;
export const selfKillArgs = selfKillSource ? ["--import", "data:text/javascript," + encodeURIComponent(selfKillSource)] : [];

export function wasSelfKilled(child: {
  status: number | null; signal: NodeJS.Signals | null; stderr: string; error?: Error;
}, platform: NodeJS.Platform = process.platform): boolean {
  if (child.error) return false;
  return platform === "win32"
    ? child.status === 1 && child.signal === null && child.stderr.includes(receipt)
    : child.status === null && child.signal === "SIGKILL";
}
