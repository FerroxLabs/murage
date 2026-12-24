// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE FLUX MEMORY FORGETS ACROSS A RESTORE AND AN UNDO (MC63 restore carry, item 1: WHOLE-RESTORE-CHECK-1216 "owed flux_mem_forget_msg LOST",
// with the memory core off too). A Forget of a chat line owes Flux Memory a forget by id of every capture naming that line (forgotten-messages-
// hook.ts, flux-memory-spaces.ts oweFluxMessageForget), in messages.db. A restore swaps messages.db whole, so without this file a backup taken
// before the Forget drops the owed row (and the receipt it forgets, when the capture came after the backup) and Flux keeps the words; an Undo
// drops a row owed in the restored copy the same way. carryFluxForgets(from, to) puts `from`'s rows into `to` before anything moves.
// Owners: this file = cl-restorecarry1b (MC63); its one caller (memcore/restore-forgets.ts carryCoreForgets, which every restore, separate
// restore and Undo path calls before anything moves) = cl-memcorerestore1 line; the rows it reads and writes = flux-memory-spaces.ts (Flux
// Memory lane, GAPCHECK row 5).
// Offline: both folders are stopped and held by their caller's leases. No Store, config or server database imports.
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { initializeFluxSpaces } from "./flux-memory-spaces.ts";
import { openSqlite, type DatabaseSync } from "./sqlite-open.ts";

const has = (db: DatabaseSync, table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
const columns = (db: DatabaseSync, table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => String(row.name)));
type Forget = { thread_id: string; message_id: string; turn_id: string; after_at: number | null; before_at: number | null; state: string; attempts: number; next_at: number; created_at: number; last_status: number | null };

/** A database of a stopped installation: absent (null), or one plain file (anything else throws, as the messages.db merge does). */
function plainMessages(dir: string): string | null {
  const path = join(dir, "messages.db");
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("FLUX_FORGET_CARRY_FAILED: messages.db is not a plain file");
  return path;
}

/** What `dir` owes or marked forgotten at Flux: every message forget row, the receipts naming those messages or their turns, and, for a thread
 *  the hook forgot whole (a receipt with no ids, forgotten-messages-hook.ts), that thread's owed forget, tombstone, captures and receipts. */
function readFluxForgets(path: string) {
  const db = openSqlite(path, { readOnly: true, timeout: 1000 });
  try {
    if (!has(db, "flux_mem_forget_msg")) return null;
    const cols = columns(db, "flux_mem_forget_msg"), windowed = cols.has("after_at") && cols.has("before_at");
    const forgets = db.prepare(`SELECT thread_id,message_id,turn_id,${windowed ? "after_at,before_at" : "NULL AS after_at,NULL AS before_at"},state,attempts,next_at,created_at,last_status FROM flux_mem_forget_msg`).all() as Forget[];
    const receiptCols = has(db, "flux_mem_receipt") ? columns(db, "flux_mem_receipt") : new Set<string>();
    const ids = receiptCols.has("message_id") && receiptCols.has("turn_id");
    const receipts: Array<Record<string, unknown>> = [], threads: Array<Record<string, unknown>> = [], tombs: Array<Record<string, unknown>> = [], used: Array<Record<string, unknown>> = [];
    if (ids) {
      const named = db.prepare("SELECT space,key_fp,thread_id,source_id,at,message_id,turn_id FROM flux_mem_receipt WHERE thread_id=?1 AND ((message_id<>'' AND message_id=?2) OR (turn_id<>'' AND turn_id=?3))");
      for (const row of forgets) receipts.push(...named.all(row.thread_id, row.message_id, row.turn_id) as Array<Record<string, unknown>>);
    }
    const whole = [...new Set(forgets.map(row => row.thread_id))].filter(thread => ids && db.prepare("SELECT 1 FROM flux_mem_receipt WHERE thread_id=? AND message_id='' AND turn_id='' LIMIT 1").get(thread));
    for (const thread of whole) {
      if (has(db, "flux_mem_owed")) threads.push(...db.prepare("SELECT * FROM flux_mem_owed WHERE kind='thread' AND thread_id=?").all(thread) as Array<Record<string, unknown>>);
      if (has(db, "flux_mem_tombstone")) tombs.push(...db.prepare("SELECT * FROM flux_mem_tombstone WHERE kind='thread' AND subject=?").all(thread) as Array<Record<string, unknown>>);
      if (has(db, "flux_mem_used")) used.push(...db.prepare("SELECT * FROM flux_mem_used WHERE thread_id=?").all(thread) as Array<Record<string, unknown>>);
      receipts.push(...db.prepare("SELECT space,key_fp,thread_id,source_id,at,message_id,turn_id FROM flux_mem_receipt WHERE thread_id=?").all(thread) as Array<Record<string, unknown>>);
    }
    return { forgets, receipts, threads, tombs, used };
  } finally { db.close(); }
}

/** `rows` into `table` of `db` by the columns both have (INSERT OR IGNORE: a row `db` holds already stays). */
function insertRows(db: DatabaseSync, table: string, rows: Array<Record<string, unknown>>): void {
  if (!rows.length) return;
  const target = columns(db, table), names = Object.keys(rows[0]!).filter(name => target.has(name));
  const insert = db.prepare(`INSERT OR IGNORE INTO ${table}(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`);
  for (const row of rows) insert.run(...names.map(name => row[name] as string | number | null));
}

/** Read only: `path` already holds every forget row of `read` as owed as `from` has it, and every receipt, capture, tombstone and thread
 *  forget it names (the same values), so the carry below would change nothing. Any read that fails answers false (the carry runs and its
 *  own read refuses). */
function holdsEveryForget(path: string, read: NonNullable<ReturnType<typeof readFluxForgets>>): boolean {
  try {
    const db = openSqlite(path, { readOnly: true, timeout: 1000 });
    try {
      if (!has(db, "flux_mem_forget_msg")) return false;
      const there = db.prepare("SELECT state FROM flux_mem_forget_msg WHERE thread_id=? AND message_id=?");
      for (const row of read.forgets) {
        const state = (there.get(row.thread_id, row.message_id) as { state?: string } | undefined)?.state;
        if (state === undefined || (row.state === "owed" && state !== "owed")) return false;
      }
      for (const [table, rows] of [["flux_mem_receipt", read.receipts], ["flux_mem_used", read.used], ["flux_mem_tombstone", read.tombs], ["flux_mem_owed", read.threads]] as const) {
        if (!rows.length) continue;
        if (!has(db, table)) return false;
        const target = columns(db, table), names = Object.keys(rows[0]!).filter(name => target.has(name));
        const same = db.prepare(`SELECT 1 FROM ${table} WHERE ${names.map(name => `${name} IS ?`).join(" AND ") || "1"} LIMIT 1`);
        if (rows.some(row => !same.get(...names.map(name => row[name] as string | number | null)))) return false;
      }
      return true;
    } finally { db.close(); }
  } catch { return false; }
}

/**
 * Carry `from`'s Flux Memory forgets into `to` (both stopped, held by the caller's leases), before anything moves. One transaction of `to`'s
 * messages.db (synchronous FULL): a forget row `to` lacks is added as `from` has it (an owed one stays owed, a sent one stays the marker a
 * late capture re-owes); a row `from` still owes that `to` marked sent is owed again (toward forgetting more: a forget by id sent twice is
 * answered already_deleted); the receipts it forgets come along, and a thread forgotten whole for a receipt with no ids keeps its owed
 * forget and tombstone. Never removes or lowers anything in `to`. Answers how many forget rows `to` did not hold owed before; throws (the
 * caller moves nothing) when a file cannot be read or written, or `to` has no messages.db to keep an owed row in.
 */
export function carryFluxForgets(from: string, to: string, claimTarget?: () => void): number {
  const source = plainMessages(from);
  const read = source ? readFluxForgets(source) : null;
  if (!read?.forgets.length) return 0;
  const target = plainMessages(to);
  // the Undo of a separate installation claims the original only when a row moves (Astra r135): one holding them all already is left unclaimed
  if (claimTarget && target) {
    if (holdsEveryForget(target, read)) return 0;
    claimTarget();
  }
  if (!target) {
    if (read.forgets.some(row => row.state === "owed")) throw new Error("FLUX_FORGET_CARRY_FAILED: the installation becoming live has no messages.db to keep its owed Flux forgets");
    return 0;
  }
  const db = openSqlite(target, { timeout: 1000 });
  let carried = 0;
  try {
    db.exec("PRAGMA synchronous=FULL");
    beginWrite(db, "carry_flux_forgets");
    try {
      initializeFluxSpaces(db);
      const owedThere = db.prepare("SELECT state FROM flux_mem_forget_msg WHERE thread_id=? AND message_id=?");
      const add = db.prepare("INSERT INTO flux_mem_forget_msg(thread_id,message_id,turn_id,after_at,before_at,state,attempts,next_at,created_at,last_status) VALUES(?,?,?,?,?,?,?,?,?,?) " +
        "ON CONFLICT(thread_id,message_id) DO UPDATE SET state='owed',next_at=min(next_at,excluded.next_at) WHERE excluded.state='owed' AND state<>'owed'");
      for (const row of read.forgets) {
        const before = (owedThere.get(row.thread_id, row.message_id) as { state?: string } | undefined)?.state;
        add.run(row.thread_id, row.message_id, row.turn_id ?? "", row.after_at, row.before_at, row.state, row.state === "owed" ? Number(row.attempts) : 0, Number(row.next_at), Number(row.created_at), row.last_status);
        if (before !== "owed" && (before === undefined || row.state === "owed")) carried += 1;
      }
      insertRows(db, "flux_mem_receipt", read.receipts);
      insertRows(db, "flux_mem_used", read.used);
      insertRows(db, "flux_mem_tombstone", read.tombs);
      insertRows(db, "flux_mem_owed", read.threads);
      endWrite(db, "carry_flux_forgets");
    } catch (error) { try { undoWrite(db, "carry_flux_forgets"); } catch { /* the error above is the one that counts */ } throw error; }
  } finally { db.close(); }
  return carried;
}
