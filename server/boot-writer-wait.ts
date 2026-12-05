// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cl-bootlock1 / q1025-bootlock (MAIN-RULING :14873): a start can begin while another writer still holds messages.db (the previous process still
// closing after an update relaunch, a backup step). Every write the start makes before it listens (restore-marker, the first main-store open at
// new Store) would meet that lock with its own short budget and end the server. The start waits here, once, before its first write, until the
// other writer lets go.
import { existsSync } from "node:fs";
import { DatabaseSync } from "./sqlite-open.ts";
import { BOOT_LOCK_WAIT_MS, bootLockWait, bootLockWaitLeft, isReadOnly } from "./read-only-start.ts";
import { isLockBusy } from "./db-busy.ts";

/** After this long the start says why it has not come up yet. */
const BOOT_LOCK_NOTE_MS = 2_000;

/** Takes and at once gives back the write lock on `file`, waiting for another writer up to what is left of the start's one
 * BOOT_LOCK_WAIT_MS budget (this first boot wait starts it). Nothing is written. A missing file (a
 * first start) or a read-only start has nothing to wait for. A writer that still holds the lock after the wait ends the start with a plain message
 * and exit code 1, not an unhandled error. The connection stays open, idle, until the caller has opened the main store and calls the returned
 * release: the last read-write connection to close copies a retained write-ahead log into the file before the start listens (database.ts:237). */
export function waitForBootWriter(file: string): () => void {
  if (isReadOnly() || !existsSync(file)) return () => {};
  const db = new DatabaseSync(file);
  try {
    if (takeAndGiveBack(db, Math.min(BOOT_LOCK_NOTE_MS, bootLockWaitLeft()))) return () => db.close();
    console.warn("[startup] waiting for another Murage to close");
    if (takeAndGiveBack(db, bootLockWait())) return () => db.close();
  } catch (error) { db.close(); throw error; }
  db.close();
  bootWriterStillHolds();
}

/** MAIN-RULING :15234 H1: until the start listens, a lock still held at ANY boot step (the main store's first open at new Store and every boot write
 * after it, not only the marker step) ends the start the same plain way. An observer only: the start was ending anyway; this gives it the plain
 * words and exit 1 instead of a raw SQLITE_BUSY. Any other failure ends as before. The returned function removes it (at listen). */
export function bootBusyExit(): () => void {
  // DESIGN-BOOTWAIT-1025 rev2a P2: no time-left test here; every boot lock wait already waited what was left (P1). Only the words differ.
  const onFailure = (error: unknown) => { if (isLockBusy(error)) bootWriterStillHolds(bootLockWaitLeft() > 0); };
  process.on("uncaughtExceptionMonitor", onFailure);
  return () => { process.off("uncaughtExceptionMonitor", onFailure); };
}

/** Time left = a busy that came back before the deadline (a step with its own wait): the line names no wait (MAIN-RULING n4:15381, Sean may reword). */
function bootWriterStillHolds(timeLeft = false): never {
  process.stderr.write(timeLeft ? "[startup] Murage could not open its data because another program is using it. Close other copies of Murage and try again.\n"
    : `[startup] another Murage still holds the database after ${BOOT_LOCK_WAIT_MS / 1000} s. Murage stopped; close the other Murage and start again.\n`);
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
