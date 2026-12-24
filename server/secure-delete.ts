// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.22 q1022-sqlite (MAIN-RULING SQLITE-1022 item 1a; owner: q1022-sqlite-opus): a write that removes owner-visible text runs with
// secure_delete=ON on its connection for that write, through this helper. Since 1.0.26 (MAIN-RULING n4:25283) messages.db's server
// connection runs ON for good (database.ts), so the helper is left only where the same write can run on another connection (a restore's).
import type { DatabaseSync } from "node:sqlite";

const modeOf = (db: DatabaseSync): number => Number((db.prepare("PRAGMA secure_delete").get() as { secure_delete?: number } | undefined)?.secure_delete);
/** Turns secure_delete ON on `db` and returns the restore. Fail-closed: a mode that cannot be read back is left ON. */
export function secureDeleteOn(db: DatabaseSync): () => void {
  let prior: number;
  try { prior = modeOf(db); } catch { prior = -1; }
  if (prior === 1) return () => {};
  // an unreadable mode: turned ON and left ON (no restore to a mode nobody read)
  if (prior !== 0 && prior !== 2) { try { db.exec("PRAGMA secure_delete=ON"); } catch { /* the handle is gone */ } return () => {}; }
  db.exec("PRAGMA secure_delete=ON");
  return () => { try { db.exec(`PRAGMA secure_delete=${prior === 2 ? "FAST" : prior === 0 ? "OFF" : "ON"}`); } catch { /* handle closed: nothing to restore */ } };
}
/** Runs `run` (which may open and commit its own transaction, or run inside the caller's) with secure_delete=ON on `db`. */
export function withSecureDelete<T>(db: DatabaseSync, run: () => T): T {
  const restore = secureDeleteOn(db);
  try { return run(); } finally { restore(); }
}
