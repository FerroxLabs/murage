// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// notebook_forget_owed: the notebook clean-up rows an earlier Forget (1.0.24 to v6a) left. Forget no longer touches the bots' notebooks
// (MAIN :17234 (1), _small/fd-forgetsimple3-ARB.md), so nothing writes a row; the start step deletes any left (dropNotebookForgetOwed)
// without reading a notebook. The table stays registered with the app tables (installation-database-snapshot.ts, added-table-lifecycle.ts,
// restore-fence.ts, the downgrade) because existing homes have it; not a memory_ table, so the memory schema check does not own it.
import type { DatabaseSync } from "node:sqlite";

export const NOTEBOOK_FORGET_OWED_DDL = "CREATE TABLE IF NOT EXISTS notebook_forget_owed (id INTEGER PRIMARY KEY, words TEXT NOT NULL, created_at INTEGER NOT NULL)";

export function initializeNotebookForgetOwed(db: DatabaseSync): void { db.exec(NOTEBOOK_FORGET_OWED_DDL); }

/** The start step: a left row holds forgotten words, so it is deleted with its freed pages zeroed. No notebook is read or written. */
export function dropNotebookForgetOwed(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notebook_forget_owed'").get()) return;
  if (db.prepare("SELECT 1 FROM notebook_forget_owed LIMIT 1").get())
    db.exec("INSERT OR IGNORE INTO transcript_index_state VALUES('notebook_review',0,0,0)");
  db.exec("DELETE FROM notebook_forget_owed");
}
