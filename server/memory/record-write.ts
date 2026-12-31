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
import { randomUUID } from "node:crypto";
import { inheritEdges } from "./revoke-commit.ts";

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

/** FORGET-DESIGN-1222 writeLineSuccessor (C1, C2; MAIN r142 (1)): a Forget that matched some lines of record version V ends V as a line cut
 * (a per-version 'forgotten-copy' tombstone, words gone, deleted, unpinned, receipts delete-pending) and, when `cut` (V's text without the
 * matched lines) still holds words, writes successor S in the same transaction: same id, scope, kind, assertion, correction link, state, pin
 * and end date, above every stored and every tombstoned version of the id (a restored older backup never reuses a denied version), resting on
 * V's own evidence and derivation parents. Only V that is its id's newest version, active or archived, and not forgotten whole gets one.
 * Answers the successor's version, or 0 when the record ended with no successor. */
export function writeLineSuccessor(db: DatabaseSync, id: string, version: number, cut: string, epoch: number, now = Date.now(), selectedKey?: string): number {
  const v = db.prepare("SELECT scope_id AS scope,kind,assertion,state,owner_pinned AS pin,valid_to AS until,supersedes_id AS sup,(SELECT max(n.version) FROM memory_records n WHERE n.id=r.id) AS newest FROM memory_records r WHERE id=? AND version=?").get(id, version) as Record<string, unknown> | undefined;
  db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,?,?,'forgotten-copy',?)").run(randomUUID(), id, version, selectedKey ?? null, epoch, now);
  db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(id, version);
  db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status!='deleted'").run(id, version);
  if (!v || (v.state !== "active" && v.state !== "archived") || Number(v.newest) !== version || !/\S/.test(cut)) return 0;
  if (db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL LIMIT 1").get(id)) return 0;
  const next = 1 + Math.max(version, Number((db.prepare("SELECT max(revision) AS m FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(id) as { m?: number | null }).m ?? 0));
  insertMemoryRecord(db, { id, version: next, scopeId: String(v.scope), kind: String(v.kind), text: cut, assertion: String(v.assertion), state: v.state === "archived" ? "archived" : "active",
    ownerPinned: Number(v.pin) ? 1 : 0, validFrom: now, validTo: v.until == null ? null : Number(v.until), supersedesId: v.sup == null ? null : String(v.sup), createdAt: now });
  if (v.kind === "checkpoint") db.prepare("UPDATE memory_checkpoint_heads SET record_version=? WHERE record_id=? AND record_version=?").run(next,id,version);
  db.prepare("INSERT INTO memory_evidence SELECT record_id,?,source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND record_version=?").run(next, id, version);
  db.prepare("INSERT OR IGNORE INTO memory_derivations SELECT parent_id,parent_version,child_id,? FROM memory_derivations WHERE child_id=? AND child_version=? AND NOT (parent_id=child_id AND parent_version=?)").run(next, id, version, version);
  inheritEdges(db, { id, version: next });
  db.prepare(v.state === "archived" ? "INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending-archive','pending-archive',NULL)" : "INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL)").run(id, next);
  db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
  return next;
}
/** The text of `text` without every line that overlaps a byte span `spansOf` finds over the WHOLE text (a match across a line break takes
 * both lines), repeated on what is left until nothing matches (FORGET-DESIGN-1222 THE ONE RULE, M-span with its fixpoint). */
export function cutMatchedLines(text: string, spansOf: (text: string) => ReadonlyArray<readonly [number, number]>): string {
  for (let lines = text.split("\n"); ;) {
    const whole = lines.join("\n"), spans = spansOf(whole);
    if (!spans.length) return whole;
    let at = 0;
    const kept = lines.filter(line => { const from = at, to = at + Buffer.byteLength(line); at = to + 1; return !spans.some(([s, e]) => s < Math.max(to, from + 1) && from < e); });
    if (kept.length === lines.length) return whole;
    lines = kept;
  }
}
