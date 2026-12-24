// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 recent-work brief (MAIN-RULING membrief, Option A). On the first turn of a new direct owner thread the bundle carries
// up to RECENT_OWNER_LIMIT of the owner's newest active owner-statement records and up to RECENT_EPISODE_LIMIT active episode
// records of the last RECENT_EPISODE_DAYS days, where they exist. Records only: every row is hydrated, proven and receipted by the
// bundle as any recall hit is, so a later forget resets a session that holds it. Producer: this file (candidate keys, no text read).
// Consumer: bundle.ts (hydrate, withheld check, evidence). Option B (a no-model brief record written at thread idle) is 1.0.25.
import type { DatabaseSync } from "node:sqlite";
import { PIP_ALL_KINDS } from "./pip-kinds.ts";
import { RECORD_KEYS_TABLE, recordKeysReady } from "./schema.ts";

export const RECENT_OWNER_LIMIT = 5;
export const RECENT_EPISODE_LIMIT = 5;
export const RECENT_EPISODE_DAYS = 2;
/** The newest rows the walk may read, a slice at a time: the work is the same at 10 records and at 100,000. */
export const RECENT_ROW_CAP = 2000;
const SLICE = 250;

export interface RecentRef { id: string; version: number; kind: "owner" | "episode"; createdAt: number }

/** One page of active rows, newest first by created_at, strictly older than `before`: read from the age-key table (schema.ts: age_key is
 * created_at*2048+ordinal, so its order is created_at order whatever order rows were inserted in). Owner-private identity rows (partition
 * 'identity': continuity, hidden character canon, reveal state) are never brief rows: the turn's identity frame delivers continuity and
 * reveal state under its own rules and hidden canon never rides a turn (B28, memory/identity-delivery.test.ts). An episode is the one
 * kind the episode writer files under that partition (pip-episodes.ts), and the brief's "Earlier conversation" rows are episodes: they stay. */
function pageOf(db: DatabaseSync, before: number, limit: number): Array<Record<string, unknown>> {
  return db.prepare(`SELECT k.age_key AS at,k.record_id AS id,k.record_version AS version,k.scope_id,k.kind,k.owner_pinned,r.assertion,r.created_at FROM ${RECORD_KEYS_TABLE} k
    JOIN memory_records r ON r.id=k.record_id AND r.version=k.record_version WHERE k.state='active' AND k.age_key<?
    AND NOT EXISTS (SELECT 1 FROM memory_record_details d WHERE d.record_id=k.record_id AND d.record_version=k.record_version AND d.partition='identity' AND k.kind<>'episode')
    ORDER BY k.age_key DESC LIMIT ?`).all(before, limit);
}

/** Candidate keys only, newest first; the bundle hydrates each one and so refuses what the reader may not read. `ownerScopes` are the
 * scopes the reader holds; `botScopes` the bot's own scopes (where episodes live). Until the age-key table is built (its backfill is a
 * background job) the brief is left out: a rowid walk would mistake insertion order for recency (an import, a restore), and the brief is optional. */
export function recentWorkRefs(db: DatabaseSync, ownerScopes: readonly string[], botScopes: readonly string[], now: number): RecentRef[] {
  const owned = new Set(ownerScopes), bots = new Set(botScopes), pip = new Set<string>(PIP_ALL_KINDS), since = now - RECENT_EPISODE_DAYS * 86_400_000;
  const owner: RecentRef[] = [], episodes: RecentRef[] = [];
  if (!recordKeysReady(db)) return [];
  let before = Number.MAX_SAFE_INTEGER;
  for (let seen = 0; seen < RECENT_ROW_CAP && before > 1 && (owner.length < RECENT_OWNER_LIMIT || episodes.length < RECENT_EPISODE_LIMIT); ) {
    const rows = pageOf(db, before, Math.min(SLICE, RECENT_ROW_CAP - seen));
    if (!rows.length) break;
    seen += rows.length; before = Number(rows[rows.length - 1].at);
    for (const row of rows) {
      const ref = { id: String(row.id), version: Number(row.version), createdAt: Number(row.created_at) };
      if (row.kind === "episode") { if (episodes.length < RECENT_EPISODE_LIMIT && ref.createdAt >= since && bots.has(String(row.scope_id))) episodes.push({ ...ref, kind: "episode" }); }
      else if (row.assertion === "owner-statement" && row.owner_pinned === 0 && row.kind !== "checkpoint" && !pip.has(String(row.kind)) && owner.length < RECENT_OWNER_LIMIT && owned.has(String(row.scope_id))) owner.push({ ...ref, kind: "owner" });
    }
  }
  const newest = (a: RecentRef, b: RecentRef) => b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  return [...owner.sort(newest), ...episodes.sort(newest)];
}

/** The first-turn decision, from the thread's own UNFILTERED newest text lines (store.activeTextLines): a new thread holds no owner message
 * but this turn's own (the bot's opening greeting and a teammate's update are not owner turns), and a longer history than the window is not new.
 * What the reader's filters leave out of the replay is still history here. */
export function isFirstOwnerTurn(tail: { messages: ReadonlyArray<{ id: string; role: string }>; hasMore: boolean }, ownIds: ReadonlySet<string>): boolean {
  return !tail.hasMore && tail.messages.every(message => message.role !== "user" || ownIds.has(message.id));
}
