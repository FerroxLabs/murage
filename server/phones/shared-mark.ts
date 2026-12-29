// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PHONESHARED-1028 section 1: one durable fact about this computer, "a bot here was ever shared with a team". On a marked computer the
// phone shows its card for every request, No limits included. Written once and never cleared by the app; it outlives the bot it came from.
// Kept as a row of transcript_index_state, the table 1.0.25 and 1.0.26 carry through their own open, backup and restore and ignore by name
// (memory/forgotten-phrases.ts): a new table would make 1.0.26 refuse its backups.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ledgerDamaged } from "../memory/ledger-read.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { openSqlite } from "../sqlite-open.ts";

const KEY = "bot-shared-ever";
const hasTable = (db: DatabaseSync) => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='transcript_index_state'").get() !== undefined;

const hasMark = (db: DatabaseSync) => hasTable(db) && db.prepare("SELECT 1 FROM main.transcript_index_state WHERE name=?").get(KEY) !== undefined;

/** Throws when it cannot be written: the caller then does not save the sharing it stands for, or does not delete the bot that still carries it
 *  (store.ts patchBot, deleteBot). So at every moment the computer is marked, or a bot is. */
export function recordBotShared(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID");
  db.prepare("INSERT OR IGNORE INTO main.transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 0, 0)").run(KEY);
}

/** The fact is set, or a bot is marked now. A fact that cannot be read counts as set. */
export function markedComputer(db: () => DatabaseSync, bots: () => ReadonlyArray<{ partitionedAt?: number }>): boolean {
  try {
    if (bots().some((bot) => bot.partitionedAt !== undefined)) return true;
    return hasMark(db());
  } catch { return true; }
}

/** A stopped folder's own answer, read only: the fact, or a bot that still carries it (a start whose write failed leaves only that; the key is
 *  looked for in the text, where a bot's own words cannot spell it unescaped). Damage counts as set; a file that is only busy throws. */
function folderMarked(dir: string): boolean {
  const roster = join(dir, "bots.json"), file = join(dir, "messages.db");
  if (existsSync(roster) && readFileSync(roster, "utf8").includes('"partitionedAt"')) return true;
  if (!existsSync(file)) return false;
  try {
    const db = openSqlite(file, { readOnly: true });
    try { return hasMark(db); } finally { db.close(); }
  } catch (error) { if (ledgerDamaged(error)) return true; throw error; }
}

/** The mark `from` holds and `to` lacks. */
export const missingSharedMark = (from: string, to: string): boolean => folderMarked(from) && !folderMarked(to);

/** A restore, or its Undo, is about to put `to` in the place of `from`, both stopped and held: the computer keeps its mark. Only ever added.
 *  A mark that cannot be written throws, before anything moves. */
export function carrySharedMark(from: string, to: string): boolean {
  if (!missingSharedMark(from, to)) return false;
  const file = join(to, "messages.db"), existed = existsSync(file);
  if (existed) { const stat = lstatSync(file); if (!stat.isFile() || stat.nlink !== 1) throw new Error("UNSAFE_SHARED_MARK_FILE"); }
  const db = openSqlite(file);
  try {
    db.exec("PRAGMA synchronous=FULL");
    if (!existed) initializeMessageTables(db);
    recordBotShared(db);
  } finally { db.close(); }
  return true;
}
