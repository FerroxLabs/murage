// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The one place a memory record is written. Every row goes through
// `redactSecretsInText`, which keeps credentials out and masks bank, card,
// account and personal id numbers (shared/financial-ids.ts), whatever the
// caller built the text from: a raw payload excerpt (a checkpoint), a copy of
// an older record that was never scrubbed (promote, scope copy, a stance
// counter), or a chunk a worker cut from a payload it leased before the scrub
// rewrote it. Evidence spans refer to source versions, not the derived display
// text (whole-text masks may change its length). record-write.test.ts holds the guard that no other file in
// server/ spells the insert.
import type { DatabaseSync, StatementResultingChanges } from "node:sqlite";
import { redactSecretsInText } from "../redact.ts";
import { EVIDENCE_UNREADABLE } from "./readable.ts";

export interface MemoryRecordRow {
  id: string;
  version: number;
  scopeId: string;
  kind: string;
  text: string;
  assertion: string;
  state: "candidate" | "active" | "superseded" | "archived" | "deleted";
  ownerPinned?: number;
  validFrom: number;
  validTo?: number | null;
  supersedesId?: string | null;
  createdAt: number;
}

/** Reveal records are JSON with authoritative identity/control fields. Scrub
 * the original note before encoding; running extent-A on encoded JSON would
 * swallow its closing quote and change the record's meaning. */
export function safeMemoryRecordText(kind: string, text: string): string {
  if (kind !== "reveal-state") return redactSecretsInText(text);
  if (text.length > 256 * 1024) return "«redacted»";
  try {
    const value = JSON.parse(text);
    if (!value || typeof value.canonId !== "string" || value.audience !== "owner-private" || typeof value.revealed !== "boolean" || typeof value.note !== "string") return "«redacted»";
    return JSON.stringify({ canonId: value.canonId,
      ...(Number.isSafeInteger(value.canonVersion) && value.canonVersion > 0 ? { canonVersion: value.canonVersion } : {}),
      audience: value.audience, revealed: value.revealed, note: redactSecretsInText(value.note) });
  } catch { return "«redacted»"; }
}

/** Insert one memory record with its text redacted. `orIgnore` keeps the
 * callers that relied on INSERT OR IGNORE (a chunk published twice, a
 * candidate proposed twice) as they were. */
export function insertMemoryRecord(db: DatabaseSync, row: MemoryRecordRow, options: { orIgnore?: boolean } = {}): StatementResultingChanges {
  const verb = options.orIgnore ? "INSERT OR IGNORE" : "INSERT";
  return db.prepare(`${verb} INTO memory_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.version, row.scopeId, row.kind, safeMemoryRecordText(row.kind, row.text), row.assertion, row.state,
    row.ownerPinned ?? 0, row.validFrom, row.validTo ?? null, row.supersedesId ?? null, row.createdAt,
  );
}

/** Kept words that answer a proposal of the same words: active, with no end date, not being forgotten, correcting nothing, and still
 * readable now (its evidence current: a branch switch that retired its source leaves it unread by recall). A kept fact with an until,
 * one a Forget is removing, or one recall no longer reads answers nothing: the new proposal waits, so the words never end with it (1.0.26). */
export const keptForGoodSql = () => `k.state='active' AND k.supersedes_id IS NULL AND k.valid_to IS NULL AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=k.id)
  AND NOT ${EVIDENCE_UNREADABLE("k")}`;

/** A kept proposal takes its exact waiting twins with it (1.0.26, owner report 12-09): another proposal of the same words, in the same place,
 * of the same kind, that corrects nothing, is closed as replaced in the same transaction, so it never waits in Needs you for words already kept.
 * A closed proposal keeps no words: the owner no longer sees it, so a Forget of the kept words leaves them nowhere. */
export function closeKeptTwins(db: DatabaseSync, id: string, version: number): number {
  const kept = db.prepare(`SELECT scope_id,kind,text FROM memory_records k WHERE k.id=? AND k.version=? AND ${keptForGoodSql()}`).get(id, version);
  if (!kept) return 0;
  return unindexClosed(db, db.prepare("UPDATE memory_records SET state='superseded',valid_to=?,text='' WHERE scope_id=? AND state='candidate' AND kind=? AND text=? AND supersedes_id IS NULL AND id<>? RETURNING id,version")
    .all(Date.now(), kept.scope_id as string, kept.kind as string, kept.text as string, id));
}
/** Remove the projection an Undo may have left behind, including while memory is paused or off. */
export function unindexClosed(db: DatabaseSync, rows: ReadonlyArray<Record<string, unknown>>): number {
  const flip = db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status NOT IN ('deleted','delete-pending')");
  for (const row of rows) flip.run(row.id as string, row.version as number);
  return rows.length;
}
