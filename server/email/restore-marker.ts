// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RESTORE-PARK r3.1 section 5. A Cloud reset or undo (murage-commands restore_into_place) writes a `restore_pending` row into the staged
// messages.db; this consumes it once at boot, before anything reads email rows. One transaction: a crash leaves either the marker and the
// old rows, or neither, so the next boot redoes the work or has nothing to do.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { prepareRestoredEmail } from "./restore.ts";
import { bumpWriteEpoch } from "../app-write-revision.ts";
import { dropRestoredBrowserGrants } from "../browser-grant.ts";
import { bootLockWait } from "../read-only-start.ts";
import { CLOUD_HOME_FREE_SPACE_STEP } from "../db-busy.ts";
import { isCloudHome } from "../cloud-home/role.ts";

const MARKER_SQL = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='restore_pending'";

/** A plain read: true when a marker is committed. Takes no write lock, so another writer holding messages.db never stops it; a reader that has
 * to wait (a rollback-journal file mid-commit, a WAL recovery) waits out what is left of the start's one lock budget instead of failing at once. */
function markerPending(file: string): boolean {
  const db = openSqlite(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout=${bootLockWait()}`);
    return Boolean(db.prepare(MARKER_SQL).get());
  } finally { db.close(); }
}

/** True when a marker was found and consumed. A missing database is never created; an unmarked one is not touched and takes no write lock (every
 * start but the one after a reset). A marked one waits out another writer's lock (the old process still closing, a backup step), within what is left of the
 * start's one lock budget, before it consumes; a lock still held then throws SQLITE_BUSY and the transaction leaves the marker in place. */
export function consumeRestoreMarker(dataDir: string, hooks: { prepare?: (db: DatabaseSync) => unknown } = {}): boolean {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return false;
  if (!markerPending(file)) return false;
  const db = openSqlite(file);
  let undoGrants = () => {};
  try {
    db.exec(`PRAGMA busy_timeout=${bootLockWait()}`);
    db.exec("BEGIN IMMEDIATE");
    try {
      // checked again under the write lock: the marker is consumed once, in this one transaction
      if (!db.prepare(MARKER_SQL).get()) { db.exec("ROLLBACK"); return false; }
      // DESIGN-JOURNEY-1024 W13: an On and the screen bit never come back from a reset; an Off survives (inside the marker transaction).
      undoGrants = dropRestoredBrowserGrants(dataDir);
      (hooks.prepare ?? prepareRestoredEmail)(db);
      // M6 (J4): when an owner restore job swapped this database in, the job's boot recovery would prepare it again (a second re-key of the parks). The job's prepared
      // mark is written here, inside the same transaction, so recovery sees the preparation done. A Cloud reset no job swapped in has no swapped mark and gets none.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='restore_job_marks'").get()) {
        const swapped = db.prepare("SELECT job_id FROM restore_job_marks WHERE kind='swapped'").get() as { job_id: string } | undefined;
        if (swapped) db.prepare("INSERT OR REPLACE INTO restore_job_marks (kind, job_id) VALUES ('prepared', ?)").run(swapped.job_id);
      }
      // the swapped-in file is a different file from any whose figures were cached: a new epoch, in the same transaction as the preparation
      bumpWriteEpoch(db);
      db.exec("DROP TABLE IF EXISTS restore_boot_wait");
      db.exec("DROP TABLE IF EXISTS restore_pending");
      // the commit may wait too (a rollback-journal reader's lock): only what is left of the one budget now, not the allowance taken at BEGIN
      db.exec(`PRAGMA busy_timeout=${bootLockWait()}`);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      // MAIN-RULING :15234 H2: no commit, no change: the roster gets its own bytes back (a failed undo leaves the scrub the kept marker redoes)
      // MAIN-RULING :15278 H2: the undo is a file write too. If it fails as well (a double fault), the scrub stays: browser grants are only removed, never
      // added, no owner data is lost, the marker stays and the next start redoes the same scrub. Said once, plainly, so the double fault is visible.
      try { undoGrants(); } catch (undoError) {
        console.warn(`[restore-marker] the restore did not finish and putting bots.json back failed too (${undoError instanceof Error ? undoError.message : String(undoError)}): browser access stays off for the restored bots until it is given again; the next start finishes the restore`);
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

/** A read-only start cannot consume a marker or serve rows it says to park. A read-only connection sees committed WAL frames too; an immutable
 * open would miss a marker still in the log. SQLite may rebuild its -shm read index, but no database page or WAL frame is written. */
export function assertNoRestoreMarkerPending(dataDir: string): void {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return;
  if (markerPending(file)) throw new Error(`A restore is waiting to finish. ${isCloudHome() ? CLOUD_HOME_FREE_SPACE_STEP : "Free some space, then restart Murage."}`);
}
