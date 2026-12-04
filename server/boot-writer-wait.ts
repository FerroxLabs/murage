// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cl-bootlock1 / q1025-bootlock (MAIN-RULING :14873): a start can begin while another writer still holds messages.db (the previous process still
// closing after an update relaunch, a backup step). Every write the start makes before it listens (restore-marker, the first main-store open at
// new Store) would meet that lock with its own short budget and end the server. The start waits here, once, before its first write, until the
// other writer lets go.
import { existsSync } from "node:fs";
import { DatabaseSync } from "./sqlite-open.ts";
import { BOOT_LOCK_WAIT_MS, isReadOnly } from "./read-only-start.ts";
import { isLockBusy } from "./db-busy.ts";

/** After this long the start says why it has not come up yet. */
const BOOT_LOCK_NOTE_MS = 2_000;

/** Takes and at once gives back the write lock on `file`, waiting up to BOOT_LOCK_WAIT_MS for another writer. Nothing is written. A missing file (a
 * first start) or a read-only start has nothing to wait for. A writer that still holds the lock after the wait ends the start with a plain message
 * and exit code 1, not an unhandled error. The connection stays open, idle, until the caller has opened the main store and calls the returned
 * release: the last read-write connection to close copies a retained write-ahead log into the file before the start listens (database.ts:237). */
export function waitForBootWriter(file: string): () => void {
  if (isReadOnly() || !existsSync(file)) return () => {};
  const db = new DatabaseSync(file);
  try {
    if (takeAndGiveBack(db, BOOT_LOCK_NOTE_MS)) return () => db.close();
    console.warn("[startup] waiting for another Murage to close");
    if (takeAndGiveBack(db, BOOT_LOCK_WAIT_MS - BOOT_LOCK_NOTE_MS)) return () => db.close();
  } catch (error) { db.close(); throw error; }
  db.close();
  process.stderr.write(`[startup] another Murage still holds the database after ${BOOT_LOCK_WAIT_MS / 1000} s. Murage stopped; close the other Murage and start again.\n`);
  process.exit(1);
}

function takeAndGiveBack(db: DatabaseSync, waitMs: number): boolean {
  db.exec(`PRAGMA busy_timeout=${waitMs}`);
  try { db.exec("BEGIN IMMEDIATE"); } catch (error) {
    if (isLockBusy(error)) return false;
    throw error;
  }
  db.exec("ROLLBACK");
  return true;
}
