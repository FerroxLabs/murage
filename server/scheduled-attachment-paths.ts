// S5 site 17: migrate only the structured fields of the two named JSON stores.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { dataRoots, ownedPath } from "./data-roots.ts";
import { rebaseAttachmentRecord } from "./attachment-paths.ts";

/** The attachment lists of a parsed store with every recorded old-root path moved to the current root. Memory only: writes nothing.
 * Returns `data` itself (count 0) when no previous root is recorded, the store is not a version-1 object, or nothing moved. */
export function rebasedAttachmentLists<T>(data: T, lists: readonly string[]): { data: T; count: number } {
  if (!dataRoots().previousRoots().length) return { data, count: 0 };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { data, count: 0 };
  const doc = data as Record<string, unknown>;
  if (doc.version !== 1) return { data, count: 0 };
  const next = { ...doc };
  let count = 0;
  for (const key of lists) {
    const records = doc[key];
    if (!Array.isArray(records)) continue;
    next[key] = records.map(record => {
      if (!record || typeof record !== "object" || Array.isArray(record)) return record;
      const changed = rebaseAttachmentRecord(record);
      if (changed !== record) count++;
      return changed;
    });
  }
  return count ? { data: next as T, count } : { data, count: 0 };
}

/** Called before a scheduler loads its state (calendar-calls.json). Unchanged/refused stores incur no write. */
export function rebaseScheduledAttachmentPaths(file: string, lists: readonly string[]): void {
  if (!dataRoots().previousRoots().length) return;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { return; } // the store retains its existing recovery policy
  const { data, count } = rebasedAttachmentLists(raw, lists);
  if (!count) return;
  const parent = ownedPath(dirname(file), { create: false });
  writeFileAtomic(join(parent.canonical, basename(file)), JSON.stringify(data, null, 2), { mode: 0o600 });
  console.warn(`data-dir-rebase kind=attachment count=${count}`);
}
