// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import { initializeHandoffStatus } from "../handoff-status.ts";

/** Main database initializer, also used by the installation snapshot's reference schema.
 * Packs survive pending_delegations cleanup; source/destination deletion owns their lifetime. */
export function initializeDelegationPacks(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS delegation_packs (
    id TEXT PRIMARY KEY,
    delegation_id TEXT NOT NULL UNIQUE,
    source_thread_id TEXT NOT NULL,
    source_bot_id TEXT NOT NULL,
    target_bot_id TEXT NOT NULL,
    destination_thread_id TEXT,
    refs TEXT NOT NULL,
    prepared TEXT NOT NULL DEFAULT '[]',
    cut_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS delegation_packs_source ON delegation_packs(source_thread_id);
  CREATE INDEX IF NOT EXISTS delegation_packs_destination ON delegation_packs(destination_thread_id);`);
  // F2 (1.0.23): a continuation pack is lent to a fresh chat the owner opened. Databases made by 1.0.22 get the column here;
  // every pack that exists already is a hand-off pack.
  const columns = db.prepare("PRAGMA table_info(delegation_packs)").all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === "kind")) {
    db.exec("ALTER TABLE delegation_packs ADD COLUMN kind TEXT NOT NULL DEFAULT 'handoff' CHECK(kind IN ('handoff','continuation'))");
  }
  initializeHandoffStatus(db);
}
