// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 MAIN-RULING memroot (2): forgetting ONE memory forgets that record only. Owner of this module: q1024-memforget. Its readers:
// memory-revocation.ts (the Forget's tombstones and its supporting phase), revoke-marker.ts (the write-time privacy walk from a forgotten
// record to its supporting sources).
import type { DatabaseSync } from "node:sqlite";

/** A source a forgotten record rested on that another saved memory (live or still a candidate, not forgotten) still rests on: two facts
 * saved from one message. Such a source is not ended, tombstoned or walked, so the sibling stays; its message line still holds the forgotten
 * words and is withheld and told forgotten as before (revoke-commit.ts seedForgetSupport, forgottenMessages: event log, Flux capture). The
 * record's own tombstone, its blanked text, the import keys of its contents and its line record (memory-revocation.ts forgetLineRecords)
 * keep the forgotten one from coming back.
 * Only a MESSAGE source is kept (never a notebook chunk or an imported copy: source expansion would reveal the forgotten span through
 * them). A record resting on the SAME bytes of the message as the forgotten one is forgotten with it (memory-revocation.ts
 * forgetOverlappingCopies), so only a record on other bytes of the message is the sibling.
 * Never kept by a room's notes (a checkpoint) or by the line's own record (kind 'source'): either may hold the forgotten words.
 * SQL over `src`; `?1` the forgotten record id, `?2` its version or NULL for every version. */
export const KEEPS_SIBLING = (src: string) => `EXISTS (SELECT 1 FROM memory_evidence o JOIN memory_records r ON r.id=o.record_id AND r.version=o.record_version
    WHERE o.source_id=${src} AND ${src} LIKE 'message:%' AND r.state IN ('active','candidate') AND r.kind NOT IN ('checkpoint','source') AND NOT (o.record_id=?1 AND (?2 IS NULL OR o.record_version=?2))
    AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=o.record_id AND (t.revision IS NULL OR t.revision=o.record_version)))`;

/** Whether a sibling memory keeps `sourceId` when record `recordId` (version `version`, or every version for null) is forgotten. */
export function siblingKeeps(db: DatabaseSync, recordId: string, version: number | null, sourceId: string): boolean {
  return Boolean(db.prepare(`SELECT ${KEEPS_SIBLING("?3")} AS kept`).get(recordId, version, sourceId)?.kept);
}

/** memfinal (MAIN-RULING 2026-11-29T00:45Z (2)): the other side of the sibling rule. A source a sibling keeps is not ended, so what rests on
 * it is judged record by record: a version that rests on bytes of a source revision that an owner-forgotten record also rested on may hold
 * the forgotten words and is never read (a copy; a checkpoint or the line's own record quoting the line). A memory on other bytes of the
 * message, the sibling, is read. An empty span of the forgotten record (end_byte = start_byte, which the schema allows) holds no words and
 * makes nothing a copy (readable.ts already refuses an empty span as evidence): counting it withheld a sibling (msearch-review property,
 * the over-withholding class of MAIN-RULING :10642 (2)). `?1` record id, `?2` its version. Seeks: the version's evidence rows, the records on each source
 * (memory_evidence_by_source), their tombstone and their evidence rows on that source. */
const HOLDS_FORGOTTEN_WORDS = `EXISTS (SELECT 1 FROM memory_evidence e JOIN memory_evidence_by_source c ON c.source_id=e.source_id AND c.source_revision=e.source_revision AND c.record_id<>e.record_id
    JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=c.record_id AND (t.revision IS NULL OR t.revision=c.record_version) AND t.reason='owner-forget'
    JOIN memory_evidence f ON f.record_id=c.record_id AND f.record_version=c.record_version AND f.source_id=c.source_id AND f.source_revision=c.source_revision AND f.start_byte=c.start_byte
    WHERE e.record_id=?1 AND e.record_version=?2 AND f.end_byte>f.start_byte AND f.start_byte<e.end_byte AND e.start_byte<f.end_byte)`;
export function holdsForgottenWords(db: DatabaseSync, recordId: string, version: number): boolean {
  return Boolean(db.prepare(`SELECT ${HOLDS_FORGOTTEN_WORDS} AS held`).get(recordId, version)?.held);
}
/** Of `sourceIds`, the ones an owner-forgotten ITEM rested on (a saved memory or a words-forget anchor; never a checkpoint or a line's own
 *  source record): q1024-forgettool's replay, capture and checkpoint rules. Forgetting a room's notes (a checkpoint) never forgets the
 *  lines they quoted (0.1.61 N2, room-forget-notes.test.ts); sourcesOfForgotten below keeps its wider reading rule (readable.ts). */
export function sourcesOfForgottenItems(db: DatabaseSync, sourceIds: readonly string[]): Set<string> {
  if (!sourceIds.length) return new Set();
  return new Set(db.prepare(`SELECT DISTINCT c.source_id AS s FROM json_each(?1) j JOIN memory_evidence_by_source c ON c.source_id=j.value
    JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=c.record_id AND (t.revision IS NULL OR t.revision=c.record_version) AND t.reason='owner-forget'
    JOIN memory_records r ON r.id=c.record_id AND r.version=c.record_version AND r.kind NOT IN ('checkpoint','source')`).all(JSON.stringify([...new Set(sourceIds)])).map(row => String(row.s)));
}
/** Of `sourceIds`, the ones an owner-forgotten record rested on: a checkpoint line quoting one of them is left out (readable.ts). */
export function sourcesOfForgotten(db: DatabaseSync, sourceIds: readonly string[]): Set<string> {
  if (!sourceIds.length) return new Set();
  return new Set(db.prepare(`SELECT DISTINCT c.source_id AS s FROM json_each(?1) j JOIN memory_evidence_by_source c ON c.source_id=j.value
    JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=c.record_id AND (t.revision IS NULL OR t.revision=c.record_version) AND t.reason='owner-forget'`).all(JSON.stringify([...new Set(sourceIds)])).map(row => String(row.s)));
}
