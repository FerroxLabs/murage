// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 5: forgotten words still owed to the bots' notebooks (MEMORY.md, GENERAL.md), a row per Forget, written before the forget
// commits and removed once every notebook is rewritten (memory/settings.ts drainNotebookForgets). Registered with the app tables
// (installation-database-snapshot.ts, added-table-lifecycle.ts, restore-fence.ts, the downgrade); not a memory_ table, so the memory
// schema check does not own it. The words are the forgotten text itself: a row stays, retried, until every notebook is rewritten (MAIN :17070 (2e)).
import type { DatabaseSync } from "node:sqlite";

export const NOTEBOOK_FORGET_OWED_DDL = "CREATE TABLE IF NOT EXISTS notebook_forget_owed (id INTEGER PRIMARY KEY, words TEXT NOT NULL, created_at INTEGER NOT NULL)";

export function initializeNotebookForgetOwed(db: DatabaseSync): void { db.exec(NOTEBOOK_FORGET_OWED_DDL); }
