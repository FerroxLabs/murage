// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a messages.db holds, row by row, for the rescue copy witnesses (MAIN-RULING r264 (v), owner q1026-rescuestart): the copy is compared
// with the file as it was before the start by content, not by bytes, because a start folds the log and removes the derived recall views first.
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RECALL_DERIVED_TABLES } from "../recall-view-schema.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";

/** The only tables whose rows a start may change before the copy: the derived recall views, their storage meter, their epoch and the purge's
 *  own mark (one row of transcript_index_state, below). No chat line, note or record is in any of them. */
const DERIVED = new Set<string>([...RECALL_DERIVED_TABLES, "memory_recall_storage", "memory_recall_epoch"]);
const PURGE_MARK = "recall_views_1022";
/** Table name -> its rows as sorted JSON, or the one entry "UNREADABLE <root page bytes>" for a table whose page is torn. */
export type Content = Map<string, string[]>;

/** Reads messages.db with its -wal on a private copy under `scratch`, so nothing here touches the folder itself. */
export function contentOf(dir: string, scratch: string): Content {
  const probe = mkdtempSync(join(scratch, "probe-"));
  try {
    for (const name of ["messages.db", "messages.db-wal"]) if (existsSync(join(dir, name))) copyFileSync(join(dir, name), join(probe, name));
    const db = new DatabaseSync(join(probe, "messages.db"));
    try {
      const out: Content = new Map();
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); // the private copy's log folded into its file, so a torn page's bytes are read from there
      const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size), bytes = readFileSync(join(probe, "messages.db"));
      const tables = db.prepare("SELECT name,rootpage FROM sqlite_schema WHERE type='table' AND rootpage>0 AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; rootpage: number }>;
      for (const { name, rootpage } of tables) {
        if (DERIVED.has(name)) continue;
        let rows: string[];
        try { rows = db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row, (_key, value) => typeof value === "bigint" ? `${value}n` : value instanceof Uint8Array ? `x${Buffer.from(value).toString("hex")}` : value)); }
        catch { rows = [`UNREADABLE ${bytes.subarray((rootpage - 1) * size, rootpage * size).toString("hex")}`]; }
        out.set(name, (name === "transcript_index_state" ? rows.filter(row => !row.includes(`"${PURGE_MARK}"`)) : rows).sort());
      }
      return out;
    } finally { db.close(); }
  } finally { removeTempDirSync(probe); }
}
/** Every row of `before` that `copy` does not hold, as "table: row" (empty: the copy holds every row the file held). */
export function missingRows(before: Content, copy: Content, only?: readonly string[]): string[] {
  const missing: string[] = [];
  for (const [table, rows] of before) {
    if (only && !only.includes(table)) continue;
    const left = new Map<string, number>();
    for (const row of copy.get(table) ?? []) left.set(row, (left.get(row) ?? 0) + 1);
    for (const row of rows) { const n = left.get(row) ?? 0; if (n > 0) left.set(row, n - 1); else missing.push(`${table}: ${row.slice(0, 200)}`); }
  }
  return missing;
}
