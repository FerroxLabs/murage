// Offline restore helper: both installations are held by the restore/selection
// leases. No runtime Store or configuration imports belong here.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { openSqlite } from "../sqlite-open.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { initializeHighLevelThreadMarks } from "./thread-marks.ts";

function databaseExists(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("UNSAFE_HIGHLEVEL_MARK_LEDGER");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

type Mark = { thread_id: string; marked_at: number };
/** The marks `dir`'s messages.db holds, read only; none for a missing file or a file from before HighLevel. */
function readMarks(dir: string): Mark[] {
  const file = join(dir, "messages.db");
  if (!databaseExists(file)) return [];
  const source = openSqlite(file, { readOnly: true });
  try {
    // A readable pre-HighLevel installation has no marks; an unreadable DB
    // cannot prove that and must never be treated as an empty ledger.
    if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE name='highlevel_thread_marks'").get()) return [];
    const columns = source.prepare("PRAGMA table_info(highlevel_thread_marks)").all();
    if (columns.length !== 2 || columns[0].name !== "thread_id" || columns[0].type !== "TEXT" || columns[0].pk !== 1
      || columns[1].name !== "marked_at" || columns[1].type !== "INTEGER" || columns[1].notnull !== 1) throw new Error("INVALID_HIGHLEVEL_MARK_LEDGER");
    const values = source.prepare("SELECT thread_id, marked_at FROM highlevel_thread_marks").all();
    return values.map(row => {
      if (typeof row.thread_id !== "string" || !row.thread_id || typeof row.marked_at !== "number" || !Number.isSafeInteger(row.marked_at)) throw new Error("INVALID_HIGHLEVEL_MARK_LEDGER");
      return { thread_id: row.thread_id, marked_at: row.marked_at };
    });
  } finally { source.close(); }
}

/** How many of `destination`'s marks `candidate` lacks (all of them for null), both read only (the Undo of a restore writes the original
 * only when it lacks one). */
export function missingHighLevelMarks(destination: string, candidate: string | null): number {
  const rows = readMarks(destination);
  if (!rows.length || candidate === null) return rows.length;
  const held = new Set(readMarks(candidate).map(row => row.thread_id));
  return rows.filter(row => !held.has(row.thread_id)).length;
}

/** Marks are permanent even when a backup predates them. Any inability to
 * preserve them throws before installation replacement or selection. */
export function mergeDestinationHighLevelMarks(destination: string, candidate: string): number {
  const target = join(candidate, "messages.db");
  const rows = readMarks(destination);
  if (!rows.length) return 0;
  const existed = databaseExists(target);
  const db = openSqlite(target);
  try {
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    if (!existed) initializeMessageTables(db);
    initializeHighLevelThreadMarks(db);
    const insert = db.prepare("INSERT OR IGNORE INTO highlevel_thread_marks(thread_id, marked_at) VALUES (?, ?)");
    const retained = db.prepare("SELECT 1 FROM highlevel_thread_marks WHERE thread_id=?");
    for (const row of rows) {
      insert.run(row.thread_id, row.marked_at);
      if (!retained.get(row.thread_id)) throw new Error("HIGHLEVEL_MARK_PRESERVATION_FAILED");
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no transaction */ }
    throw error;
  } finally { db.close(); }
}
