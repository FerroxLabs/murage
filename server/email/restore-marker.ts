// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RESTORE-PARK r3.1 section 5. A Cloud reset or undo (murage-commands restore_into_place) writes a `restore_pending` row into the staged
// messages.db; this consumes it once at boot, before anything reads email rows. One transaction: a crash leaves either the marker and the
// old rows, or neither, so the next boot redoes the work or has nothing to do.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "../sqlite-open.ts";
import { prepareRestoredEmail } from "./restore.ts";
import { bumpWriteEpoch } from "../app-write-revision.ts";
import { dropRestoredBrowserGrants } from "../browser-grant.ts";
import { DEFAULT_BUSY_MS } from "../db-busy.ts";

const MARKER = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='restore_pending'";

/** True when a marker was found and consumed. A missing database is never created; an unmarked one is not touched. */
export function consumeRestoreMarker(dataDir: string, hooks: { prepare?: (db: DatabaseSync) => unknown } = {}): boolean {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return false;
  // 1.0.25 BOOT CRASH (MAIN-RULING :14836): another writer may still hold the file at start (the old process closing after an update relaunch,
  // a backup child). The main store's lock wait, so a short hold is waited out instead of ending the boot.
  const db = new DatabaseSync(file, { timeout: DEFAULT_BUSY_MS });
  try {
    // the normal boot has no marker: a plain read, no write lock, so a held lock never stops the start
    if (!db.prepare(MARKER).get()) return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      // re-checked under the lock: the writer we waited for may have removed it
      if (!db.prepare(MARKER).get()) { db.exec("ROLLBACK"); return false; }
      // DESIGN-JOURNEY-1024 W13: an On and the screen bit never come back from a reset; an Off survives (inside the marker transaction).
      dropRestoredBrowserGrants(dataDir);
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
      db.exec("COMMIT");
      return true;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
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
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='restore_pending'").get()) throw new Error("A restore is waiting to finish. Free some space, then restart Murage.");
  } finally { db.close(); }
}
