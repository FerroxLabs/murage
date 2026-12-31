// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25: messages.db is the only place message text lives. Search walks it (message-db.ts walkWindow); there is no index to keep in
// step. This removes what earlier builds left: search.db and its log, the search_intents queue, its state rows and an in-file
// messages_fts index that never finished its retirement. There is no done flag: the leftovers are the state, so a crash resumes, a
// restored older backup is cleaned again at the next start, and a start with nothing left costs one file check and two schema lookups.
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ownerFirst } from "./owner-first.ts";
import { scrubWalAfterDelete } from "./wal-maintenance.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";

/** In the order an earlier build's reset removed them: the log before the file it belongs to. */
export const SEARCH_FILES = ["search.db-wal", "search.db-shm", "search.db"] as const;
const RETIRED_NAMES = Array.from({ length: 8 }, (_, i) => "messages_fts_retired" + (i === 0 ? "" : `_${i + 1}`));
const INHERITED_PROBE_SQL = "SELECT 1 FROM sqlite_schema WHERE name GLOB 'messages_fts_retired*' OR name='messages_fts' LIMIT 1";

/** An inherited in-file index still holds terms of rows that are gone (contentless FTS keeps postings until its pages are erased). */
export function inheritedSearchIndexPresent(db: DatabaseSync): boolean {
  return !!db.prepare(INHERITED_PROBE_SQL).get();
}

export function searchLeftoversPresent(db: DatabaseSync, dir: string): boolean {
  // The job can yield after the final DROP, before its WAL scrub is registered.
  if (running && target?.db === db) return true;
  return SEARCH_FILES.some(name => existsSync(join(dir, name))) || inheritedSearchIndexPresent(db);
}

/** At open, before the port listens and before any message write (MAIN-RULING n4:12699 H2): the earlier build's proof that its search.db
 * is in step (its owner row and the intents queue its watermarks name) goes in ONE transaction, so a rollback to 1.0.24 finds nothing to
 * trust and rebuilds from the live rows, whatever happens to the files later. Constant cost: one schema lookup when nothing is left.
 * Answers whether it dropped anything (the start then checkpoints the zeroed pages into messages.db, database.ts). */
export function dropSearchState(db: DatabaseSync, dir: string): boolean {
  const queue = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='search_intents'").get();
  const owner = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_index_state'").get()
    && !!db.prepare("SELECT 1 FROM transcript_index_state WHERE name IN ('search_owner','search_fts','search_merge') LIMIT 1").get();
  if (queue || owner) {
    beginWrite(db, "search_removal");
    try {
      if (owner) db.exec("DELETE FROM transcript_index_state WHERE name IN ('search_owner','search_fts','search_merge')");
      db.exec("DROP TABLE IF EXISTS search_intents");
      endWrite(db, "search_removal");
    } catch (error) { undoWrite(db, "search_removal"); throw error; }
  }
  // and the files, still before listen (MAIN :12699 H2); one that cannot go now is left to the job after the port opens
  unlinkSearchFiles(dir);
  return queue || owner;
}

/** Unlinks what is there, log before file; an error is logged and never stops the steps after it (ASTRA pre-push H4). */
function unlinkSearchFiles(dir: string): void {
  for (const name of SEARCH_FILES) {
    try { unlinkSync(join(dir, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[search-removal] ${name} not removed yet:`, (error as Error).message); }
  }
}

/** One slice of an inherited index: 64 rows of one shadow table under secure_delete, or the DROP once its shadows are empty. FTS keeps
 * its two header rows until the DROP so a crash between slices can still open and drop the table. From its first slice to the DROP
 * SQLite's integrity check calls the index corrupt, so an index is emptied only under a retired name, which every private copy drops
 * (settle-copy.ts RETIRED_SEARCH_TABLES): messages_fts, which a copy keeps, is renamed first, as 1.0.24 did. */
export function drainInheritedSearchSlice(db: DatabaseSync): boolean {
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  let name = RETIRED_NAMES.find(has);
  if (!name) {
    if (!has("messages_fts")) return false;
    name = retireLiveName(db) ? RETIRED_NAMES[0]! : "messages_fts"; // a refused rename never keeps its words from being erased
  }
  try {
    // Node SQLite protects FTS shadows by default; off only for this synchronous slice over the closed name list above.
    db.enableDefensive?.(false);
    beginWrite(db, "search_removal");
    let changed = Number(db.prepare(`DELETE FROM ${name}_data WHERE id IN (SELECT id FROM ${name}_data WHERE id NOT IN(1,10) LIMIT 64)`).run().changes);
    if (!changed) changed = Number(db.prepare(`DELETE FROM ${name}_idx WHERE (segid,term) IN (SELECT segid,term FROM ${name}_idx LIMIT 64)`).run().changes);
    if (!changed) changed = Number(db.prepare(`DELETE FROM ${name}_docsize WHERE id IN (SELECT id FROM ${name}_docsize LIMIT 64)`).run().changes);
    if (!changed) db.exec(`DROP TABLE ${name}`);
    endWrite(db, "search_removal");
    return true;
  } catch (error) { undoWrite(db, "search_removal"); throw error; }
  finally { db.enableDefensive?.(true); }
}

/** messages_fts takes the first retired name, in one transaction. Called only when no retired index is left, so that name is free. */
function retireLiveName(db: DatabaseSync): boolean {
  beginWrite(db, "search_removal");
  try {
    db.exec(`ALTER TABLE messages_fts RENAME TO ${RETIRED_NAMES[0]}`);
    endWrite(db, "search_removal");
    return true;
  } catch (error) {
    undoWrite(db, "search_removal");
    console.warn("[search-removal] earlier search index not renamed:", (error as Error).message);
    return false;
  }
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/** The files and an inherited in-file index, after the port is open, in a writable process. Each step is idempotent and each slice
 * commits on its own; an owner turn goes first (the owner-first gate). `current` is false once the connection was closed or replaced:
 * the job stops and the next start, or the next conversation delete, continues. */
export async function removeSearchLeftovers(db: DatabaseSync, dir: string, current: () => boolean = () => true): Promise<boolean> {
  if (!searchLeftoversPresent(db, dir)) return false;
  unlinkSearchFiles(dir);
  let erased = false;
  while (current()) {
    await ownerFirst.wait("search-removal");
    if (!current() || !drainInheritedSearchSlice(db)) break;
    erased = true;
    await yieldLoop();
  }
  if (erased && current()) await scrubWalAfterDelete();
  return true;
}

let target: { db: DatabaseSync; dir: string; current: () => boolean } | null = null;
let running: Promise<boolean> | null = null;
/** database.ts names the serving connection at open (a tool or a read-only start names none, so nothing runs for them). */
export function nameSearchRemoval(next: { db: DatabaseSync; dir: string; current: () => boolean }): void { target = next; }
/** Runs the removal for the named connection, one run at a time: once the port is open, and again from a conversation delete while an
 * inherited index still holds deleted words (MAIN-RULING n4:12699 H4), so the erase never waits for a restart. */
export function runSearchRemoval(): Promise<boolean> {
  const job = target;
  if (!job || !job.current()) return Promise.resolve(false);
  if (running) return running;
  running = removeSearchLeftovers(job.db, job.dir, job.current).finally(() => { running = null; });
  return running;
}
