// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import { rateLimited } from "./observe.ts";

/** Checkpoint budget for a secondary connection: TRUNCATE holds the writer lock while it waits for readers, so
 * the wait is capped and a blocked checkpoint is logged, not waited out (PROPOSAL-v2 10.3). */
export const CHECKPOINT_BUSY_MS = 50;
export const TRUNCATE_CHECKPOINT_SQL = "PRAGMA wal_checkpoint(TRUNCATE)";

/** Folds and empties this file's log, waiting at most `waitMs` for whoever holds it. SQLite never waits (busy_timeout) for another
 * connection's running checkpoint, such as the maintenance worker's: it answers busy at once. So a busy answer is asked again within the
 * same time. False when the log was still held at the end. A zero budget tries once with no lock wait. */
export function foldLogWithin(db: DatabaseSync, waitMs: number): boolean {
  const before = Number(db.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0);
  const until = Date.now() + waitMs;
  try {
    for (;;) {
      db.exec(`PRAGMA busy_timeout=${Math.max(0, until - Date.now())}`);
      if (Number((db.prepare(TRUNCATE_CHECKPOINT_SQL).get() as { busy?: number } | undefined)?.busy ?? 1) === 0) return true;
      if (!waitMs || until - Date.now() <= 25) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  } finally { db.exec(`PRAGMA busy_timeout=${before}`); }
}

/** `PRAGMA wal_checkpoint(TRUNCATE)` with at most CHECKPOINT_BUSY_MS of lock wait. Returns true when the log was
 * fully checkpointed and truncated; false when a reader or writer blocked it (the next checkpoint takes it). */
export function checkpointTruncate(db: DatabaseSync, op = "checkpoint", restoreBusyMs = 5000): boolean {
  let blocked = false;
  try {
    db.exec(`PRAGMA busy_timeout=${CHECKPOINT_BUSY_MS}`);
    const row = db.prepare(TRUNCATE_CHECKPOINT_SQL).get() as { busy?: number } | undefined;
    blocked = Number(row?.busy ?? 0) !== 0;
  } catch { blocked = true; }
  finally { try { db.exec(`PRAGMA busy_timeout=${restoreBusyMs}`); } catch { /* closed */ } }
  if (blocked) rateLimited(`sqlite-checkpoint:${op}`, 60_000, suppressed => `[sqlite] busy op=${op} waited=${CHECKPOINT_BUSY_MS} holder=reader${suppressed ? ` more=${suppressed}` : ""}`);
  return !blocked;
}
