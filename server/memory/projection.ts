import { pendingViewPage } from './recall-view-index.ts';
import type { RecallViewHandle } from './recall-view.ts';
import type { DatabaseSync } from "node:sqlite";
import { PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import { RECORD_KEYS_TABLE, recordKeysPresent } from "./schema.ts";

/** Records whose derived index entries are waiting to be written or removed.
 * Owner-authored continuity kinds (PIP) are never INSERTED: they are not part of
 * the shared recall index, so its corpus statistics are the same with or without
 * them. They may still be REMOVED: a `delete-pending` receipt for one is real
 * work, so an entry indexed before that rule existed leaves the index when its
 * record is deleted. The same predicate answers "is anything pending" and "what
 * is next". A `delete-pending` receipt is a removal whatever its record's state reads yet (q1025-forgetkill: a Forget whose
 * process ended before its job marked the record deleted still owes the owner's removal, not a background re-index). */
// q1026-kill-helperskips (M18): a receipt's error never takes it out of the pending set (an older build's MEMORY_INDEX_RECORD_SKIPPED receipt
// is pending again and retried); the controller holds a failing record back in memory only (worker-controller.ts indexBatchFailed)
const PENDING = `p.lexical_status IN ('pending','pending-archive','delete-pending') AND (r.kind NOT IN ${PIP_ALL_KINDS_SQL} OR p.lexical_status='delete-pending')`;

/** An old version of a thread checkpoint: archived because a newer version of the same checkpoint replaced it. A
 * checkpoint rolls on every captured message and each version only re-quotes excerpts of sources whose own records stay
 * indexed, so its old versions are left out of the derived index altogether (msearch review P2): projected as deleted,
 * like a PIP row. On a long thread they filled whole word pages, and filtering them at query time walked every one.
 * A checkpoint archived with no successor (its thread lost its evidence) is still indexed, for historical search.
 * `table` qualifies the newer-version lookup (an attached authority database). */
export function rolledCheckpointSql(alias:string,table="memory_records"):string{
  const members=table.replace(/memory_records$/,'memory_checkpoint_members'),heads=table.replace(/memory_records$/,'memory_checkpoint_heads');
  // Append-only publications leave the authority row active. Selection retires
  // only its derived index entry; exact citations keep the original record.
  return `(${alias}.kind='checkpoint' AND ((${alias}.state!='active' AND EXISTS(SELECT 1 FROM ${table} rolled WHERE rolled.id=${alias}.id AND rolled.version>${alias}.version)) OR EXISTS(SELECT 1 FROM ${members} cm WHERE cm.record_id=${alias}.id AND NOT EXISTS(SELECT 1 FROM ${heads} ch WHERE ch.family_id=cm.family_id AND ch.record_id=${alias}.id AND ch.record_version=${alias}.version AND ch.state='active'))))`;
}

/** Only the removals an owner deletion owes (`delete-pending`): what is still projected with memory off or paused (memdel r2 High #2). */
const DELETIONS = "p.lexical_status='delete-pending'";
export function hasPendingProjection(db:DatabaseSync,deletionsOnly=false):boolean {
  return Boolean(db.prepare(`SELECT 1 FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    WHERE ${deletionsOnly?DELETIONS:PENDING} LIMIT 1`).get());
}

/** How many receipts are pending (the same predicate; one counted read, q1026-memperf M300 startupReceiptsCommitted). */
export function countPendingProjection(db:DatabaseSync):number {
  return Number(db.prepare(`SELECT count(*) AS n FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    WHERE ${PENDING}`).get()?.n??0);
}

/** Records in these scopes whose projection is still pending, at most `limit` (no order: the caller only asks whether the
 * reader may read any of them). Unlike hasPendingProjection this does not look past the reader's own scopes. */
export function pendingProjectionRefsIn(db:DatabaseSync,scopeIds:readonly string[],limit:number):Array<{id:string;version:number}> {
  return db.prepare(`SELECT r.id,r.version FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    WHERE ${PENDING} AND r.scope_id IN (SELECT value FROM json_each(?)) LIMIT ?`).all(JSON.stringify(scopeIds),limit).map(row=>({id:String(row.id),version:Number(row.version)}));
}

/** The next records after `after` (a receipt row id; 0 starts) in these scopes whose projection is still pending, in receipt
 * order, at most `limit`, with the row id to continue from. A reader's coverage is decided by walking this to the first record
 * it may read, however many it may not (search.ts), so the walk is keyed, never counted. */
export function pendingProjectionRefsAfter(db:DatabaseSync,scopeIds:readonly string[]|RecallViewHandle,after:number|string,limit:number):Array<{id:string;version:number;rowid:number}> {
  if(!Array.isArray(scopeIds))return pendingViewPage(db,scopeIds as RecallViewHandle,typeof after==='string'?after:'',limit);
  return db.prepare(`SELECT p.rowid AS rowid,r.id,r.version FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    WHERE p.rowid>? AND ${PENDING} AND r.scope_id IN (SELECT value FROM json_each(?)) ORDER BY p.rowid LIMIT ?`).all(Number(after),JSON.stringify(scopeIds),limit).map(row=>({id:String(row.id),version:Number(row.version),rowid:Number(row.rowid)}));
}

/** `ageKey`: the record's age key (schema.ts RECORD_KEYS_SCHEMA), the rowid of its FTS row in an index in age order; null until the key
 * backfill reaches it (or on a file an older build left without the key table). */
/** q1024-memsearch-fable: the one pending record the owner just saved, in pendingProjectionRecords' own shape (none when it is not pending any more). */
export function pendingProjectionRecord(db:DatabaseSync,id:string,version:number) {
  const keyed=recordKeysPresent(db);
  return db.prepare(`SELECT r.id,r.version,r.scope_id AS scopeId,CASE WHEN r.kind IN ${PIP_ALL_KINDS_SQL} OR ${rolledCheckpointSql("r")} THEN '' ELSE r.text END AS text,CASE WHEN r.kind IN ${PIP_ALL_KINDS_SQL} OR ${rolledCheckpointSql("r")} OR p.lexical_status='delete-pending' THEN 'deleted' ELSE r.state END AS state,CASE WHEN r.kind NOT IN ${PIP_ALL_KINDS_SQL} AND r.state!='deleted' AND p.lexical_status!='delete-pending' AND ${rolledCheckpointSql("r")} THEN 1 ELSE 0 END AS rolled,${keyed?"k.age_key":"NULL"} AS ageKey FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    ${keyed?`LEFT JOIN ${RECORD_KEYS_TABLE} k ON k.record_id=r.id AND k.record_version=r.version`:""}
    WHERE (${PENDING}) AND p.record_id=? AND p.record_version=? LIMIT 1`).all(id,version);
}
/** q1026-memperf3 (A): every pending receipt the batch sends as a removal (state 'deleted' in pendingProjectionRecords): an owner's
 * delete-pending, a deleted record, a PIP row, a rolled checkpoint. Read by itself while an owner turn is starting, so a removal never
 * waits behind a page of catch-up rows that sort before it. */
const REMOVALS = `(p.lexical_status='delete-pending' OR r.state='deleted' OR r.kind IN ${PIP_ALL_KINDS_SQL} OR ${rolledCheckpointSql("r")})`;
/** `deletionsOnly`: true reads only delete-pending (memory off or paused); "removals" reads only what the batch sends as a removal. */
export function pendingProjectionRecords(db:DatabaseSync,limit=16,deletionsOnly:boolean|"removals"=false) {
  const keyed=recordKeysPresent(db);
  return db.prepare(`SELECT r.id,r.version,r.scope_id AS scopeId,CASE WHEN r.kind IN ${PIP_ALL_KINDS_SQL} OR ${rolledCheckpointSql("r")} THEN '' ELSE r.text END AS text,CASE WHEN r.kind IN ${PIP_ALL_KINDS_SQL} OR ${rolledCheckpointSql("r")} OR p.lexical_status='delete-pending' THEN 'deleted' ELSE r.state END AS state,CASE WHEN r.kind NOT IN ${PIP_ALL_KINDS_SQL} AND r.state!='deleted' AND p.lexical_status!='delete-pending' AND ${rolledCheckpointSql("r")} THEN 1 ELSE 0 END AS rolled,${keyed?"k.age_key":"NULL"} AS ageKey,p.lexical_status AS lexicalStatus FROM memory_projection_receipts p
    JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version
    ${keyed?`LEFT JOIN ${RECORD_KEYS_TABLE} k ON k.record_id=r.id AND k.record_version=r.version`:""}
    WHERE ${deletionsOnly===true?DELETIONS:deletionsOnly==="removals"?`${PENDING} AND ${REMOVALS}`:PENDING}
    ORDER BY p.lexical_status,p.record_id,p.record_version LIMIT ?`).all(limit);
}
