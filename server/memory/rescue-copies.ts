// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PROJECT_PRUNE_COPY_NAME, PROJECT_PRUNE_PARTIAL_NAME } from "../data-dir-inventory.ts";
import { copyPlaceAbsent, projectUpdateCopyPlaces } from "../project-update-copy.ts";
import { indexQuarantineNames } from "./index-quarantine.ts";

type SafetyCopy = { place: string; date?: string };
export type Rescue = { pending: string[]; rescueCopies: SafetyCopy[] };

// A marker can name only the latest folder. Never open a copy to decide whether it contains the words.
export function rescueReport(dataDir: string, includeProject = true): Rescue | undefined {
  const rescueCopies: SafetyCopy[] = [];
  let unreadable = false;
  const parent = dirname(dataDir), prefix = basename(dataDir) + "-rescue-";
  // Windows folder names have no letter case and dataDir is held in lower case there, so a copy is matched in any case.
  const named = (name: string) => (process.platform === "win32" ? name.toLowerCase().startsWith(prefix.toLowerCase()) : name.startsWith(prefix));
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!named(entry.name) || !entry.isDirectory()) continue;
      const place = join(parent, entry.name);
      const date = /^\d{4}-\d{2}-\d{2}/.exec(entry.name.slice(prefix.length))?.[0] ?? lstatSync(place).mtime.toISOString().slice(0, 10);
      rescueCopies.push({ place, date });
    }
  } catch { unreadable = true; }
  try {
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.startsWith("memcore.db.corrupt-") || /^messages\.pre-memory-v[234]\.db(?:-wal|-shm|-journal)?$/.test(entry.name)
        || PROJECT_PRUNE_COPY_NAME.test(entry.name) || PROJECT_PRUNE_PARTIAL_NAME.test(entry.name)))
        rescueCopies.push({ place: join(dataDir, entry.name) });
    }
    for (const name of indexQuarantineNames(join(dataDir, "memory-index.db"))) rescueCopies.push({ place: join(dataDir, name) });
    // P04b (MAIN-RULING :41623 (3)): the 1.0.26 project update's copy, while a Forget could not remove it (project-update-copy.ts)
    // read with lstat, never existsSync: a place that cannot be read is listed too (ASTRA r3 pass 2, fail closed)
    if (includeProject) for (const place of projectUpdateCopyPlaces(dataDir)) try { lstatSync(place); rescueCopies.push({ place }); } catch (error) { if (!copyPlaceAbsent(error)) rescueCopies.push({ place }); }
  } catch { unreadable = true; }
  return unreadable || rescueCopies.length ? { pending: ["rescue-copy"], rescueCopies } : undefined;
}
