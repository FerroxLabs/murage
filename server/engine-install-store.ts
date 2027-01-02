// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { syncDirectory, writeFileAtomic } from "./atomic.ts";
import { managedBins, resetPathCache, resolveCliSpawn } from "./env-path.ts";
import { SafeWipeRefused, wipeManagedEngine } from "./safe-wipe.mjs";

const buildName = /^build-[a-zA-Z0-9]{6}$/;
const bin = (folder: string) => process.platform === "win32" ? folder : join(folder, "bin");
const index = (dir: string) => join(dir, "current.json");

function selection(dir: string): { current?: string; previous?: string } {
  if (!existsSync(index(dir))) return {};
  const data = JSON.parse(readFileSync(index(dir), "utf8"));
  if (typeof data?.current !== "string" || !buildName.test(data.current) ||
    (data.previous !== undefined && (typeof data.previous !== "string" || !buildName.test(data.previous)))) throw new Error("Unreadable engine selection.");
  return data;
}

function plainDirectory(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink();
}

export async function syncPackage(dir: string, signal?: AbortSignal): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await syncPackage(path, signal);
    else if (entry.isFile()) {
      const file = await open(path, process.platform === "win32" ? "r+" : "r");
      try { await file.sync(); } finally { await file.close(); }
    }
  }
  syncDirectory(dir, process.platform, true);
}

/** A folder that may not or cannot be removed stays. The install it belongs to goes on. */
async function removeFolder(path: string) {
  try { await wipeManagedEngine(path); }
  catch (error) { if (error instanceof SafeWipeRefused) console.warn(`An old engine folder was kept: ${basename(path)} (${error.reason})`); }
}

async function clearUnused(dir: string, pinned: readonly string[]) {
  const { current, previous } = selection(dir);
  for (const name of await readdir(dir)) {
    if (name === current || name === previous) continue;
    if (/^current\.json\.\d+\.[\da-f-]+\.tmp$/.test(name)) await rm(join(dir, name), { force: true }).catch(() => {});
    if (!buildName.test(name) || pinned.some(cli => relative(dir, cli).split(sep)[0] === name)) continue;
    await removeFolder(join(dir, name));
  }
}

export async function restoreNpmEngines(root: string, pinned: readonly string[], readOnly: boolean) {
  const store = join(root, "npm");
  if (!plainDirectory(root) || !plainDirectory(store)) return;
  for (const cli of await readdir(store)) {
    const dir = join(store, cli);
    if (!/^[\w-]+$/.test(cli) || !plainDirectory(dir)) continue;
    try {
      const { current, previous } = selection(dir);
      for (const name of [current, previous]) {
        if (!name || !plainDirectory(join(dir, name))) continue;
        const folder = bin(join(dir, name));
        if (existsSync(join(folder, cli + (process.platform === "win32" ? ".cmd" : "")))) {
          managedBins.set(cli, folder);
          break;
        }
      }
      if (!readOnly) await clearUnused(dir, pinned);
    } catch { /* Leave an unreadable selection and all its copies alone. */ }
  }
  resetPathCache();
}

export async function newNpmFolder(root: string, cli: string) {
  const dir = join(root, "npm", cli);
  for (const folder of [root, dirname(dir), dir]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!plainDirectory(folder)) throw new Error("Invalid engine folder.");
  }
  const { previous } = selection(dir);
  const folder = await mkdtemp(join(dir, "build-"));
  const launcher = join(bin(folder), cli + (process.platform === "win32" ? ".cmd" : ""));
  let publishing = false;
  return {
    folder, launcher,
    publish(pinned: readonly string[] | null, update: boolean) {
      const active = managedBins.get(cli);
      const selected = active && basename(process.platform === "win32" ? active : dirname(active));
      // A repair reached publication because the selected launcher was missing or failed its probe.
      publishing = true;
      writeFileAtomic(index(dir), JSON.stringify({ current: basename(folder), previous: update ? selected : previous ?? selected }),
        { mode: 0o600, syncDir: true });
      managedBins.set(cli, bin(folder));
      resetPathCache();
      if (pinned) return clearUnused(dir, pinned).catch(() => {});
    },
    async discard() {
      // A directory sync may have failed after the atomic rename succeeded.
      if (!publishing) await removeFolder(folder);
    },
  };
}

const nativeFolder = /^(?:(?:codex|grok)-\d+\.\d+\.\d+|claude)-[a-zA-Z0-9]{6}$/;

export async function prepareNativeSwitch(root: string, candidate: string, previous: string | undefined, signal: AbortSignal) {
  const name = previous && relative(root, resolveCliSpawn(previous, []).command).split(sep)[0];
  if (name && nativeFolder.test(name)) writeFileAtomic(join(candidate, ".previous"), name, { mode: 0o600 });
  await syncPackage(candidate, signal);
  syncDirectory(root, process.platform, true);
}

export async function clearOldNative(root: string, selected: readonly string[]) {
  if (!plainDirectory(root)) return;
  const keep = new Set<string>();
  for (const cli of selected) {
    const name = relative(root, cli).split(sep)[0]!;
    if (!nativeFolder.test(name)) continue;
    keep.add(name);
    const previous = join(root, name, ".previous");
    if (existsSync(previous)) keep.add(readFileSync(previous, "utf8"));
  }
  for (const name of await readdir(root)) {
    if (nativeFolder.test(name) && !keep.has(name)) await removeFolder(join(root, name));
  }
}
