// SPDX-License-Identifier: AGPL-3.0-or-later
// Only the owner removes a safety copy, including copies left by older upgrades.
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT } from "./schema.ts";

// (a function, not a module-level array: schema.ts -> database.ts -> this file is a cycle, and reading schema.ts bindings while this
// module first evaluates throws a TDZ ReferenceError when installation-restore.ts is a fresh process's entry; Astra/Opus 95dac87ccb H3)
export function upgradeCopyNames(): readonly string[] { return [MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT]; }
export const UPGRADE_COPY_NOTE = "memory-upgrade-copies.json";
const statOf = (path: string) => { try { const s = statSync(path); return s.isFile() ? s : null; } catch { return null; } };

/** Retain the old refusal for an invalid upgrade path without deleting any of its siblings. */
export function checkUpgradeCopies(dataDir: string): void {
  for (const name of upgradeCopyNames()) {
    for (const suffix of ["-wal", "-shm", "-journal", ""]) {
      const file = lstatSync(join(dataDir, name + suffix), { throwIfNoEntry: false });
      if (file && !file.isFile()) throw Object.assign(new Error("MEMORY_UPGRADE_COPY_UNREMOVABLE"), { status: 409 });
    }
  }
}

/** What Storage shows: the bytes the upgrade copies still hold. */
export function upgradeCopiesUsage(dataDir: string): { bytes: number; count: number } {
  let bytes = 0, count = 0;
  for (const name of upgradeCopyNames()) {
    const stat = statOf(join(dataDir, name));
    if (stat) { bytes += stat.size; count += 1; }
  }
  return { bytes, count };
}
