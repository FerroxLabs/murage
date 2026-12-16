// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Write-time privacy: the revoke commit and inheritance at write (DESIGN-WRITETIME 2.3, 2.8, 3). S3 owns this file, with
// memory-revocation.ts (the runner) and revoke-marker.ts (the marker's phases).
//
// A commit is one owner action, inside the caller's transaction, O(targets): the direct marks it can name (deny_line and deny_range for
// a named line, deny_memory for a forgotten object, deny_session, the thread or scope deny), the watermark keys, a memory_revoke_jobs row,
// the root nodes in memory_revoke_frontier, the pending window (deny_pending('*', root_lsn), deny_pending_scope('*', since)) with the flow
// seeds, and deny_generation += 1. The marker (revoke-marker.ts) starts in a microtask after the caller commits.
import { beginWrite, endWrite, undoWrite } from '../write-tx.ts';
import { anchorRevokesSql, evidenceRevokesSql, KEPT_LINE, recordImpliedSql, sourceImpliedSql } from "./deny-rule.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LINEAGE_TURN } from "./schema.ts";
import { optionalIndexReady } from "./optional-index.ts";
import { currentLsn, takeCommitLsn } from "./lineage-write.ts";
import { CONSUMED_REF_KINDS, FIRST_LSN, lineChildRef, OBJECT_EDGE_LSN, objectCarryThread, objectFlowNode, PENDING_ALL_THREADS, scopeFlowNode, UNKNOWN_LSN, type FrontierNode, type LineageRef, type MemoryRef, type RevokeRoot, type SessionKey } from "./lineage-types.ts";
import { ensureThreadNo, threadNo } from "./thread-no.ts";
import { drainReceiptFlips, receiptStart } from "./receipt-outputs.ts";
import { AUDIENCE_COALESCED } from "./lineage-types.ts";
import { BOUNDED_RANGE, noteRevokeJobRowsGoing, bumpDenyGeneration, enqueueNode, foldRefusesUndo, LATE_PREFIX, LATE_RESCAN, LATE_REVOKE, setLateRescan, hasWritetime, lineOf, markerSlice, markerWorkPending, markPending, markPendingRow, totalChanges, withReapplied, withWriteSlot, writeSlot, seedWriteSlot, type PendingCarry, PENDING_ALL_SCOPES, resolveRevoke, seedFlow, setFlipDrain, softVersion, st, writeLine, writeMemory, raiseRange, writeRange, writeSession } from "./revoke-marker.ts";
import { INLINE_REVOCATION, wakeIfStarted } from "./memory-revocation.ts";
import { budgetedMarkerSlice, chargeRevokeRows, revokeFlipCutoffRows, walIndexMark } from "./revoke-budget.ts";
import { siblingKeeps } from "./forget-siblings.ts";
import "./revoke-fold.ts"; // the revoke fold registers with the marker (revoke-marker.ts setFoldHooks), as the flip drain does below

/** Memory roots that remove the object itself (deny_memory); the others (archive, correct, revise) withdraw what was shown from it, and
 * leave the record's own visibility to its state. */
const REMOVING = new Set(["forget", "delete", "retire", "unprovable"]);
/** Removals that change the policy or the deletion epoch (the watermark moves); an unprovable source (the backfill) changes neither. */
const BUMPING = new Set(["forget", "delete", "retire"]);

function setMeta(db: DatabaseSync, key: "policy_bump_lsn" | "epoch_bump_lsn", value: number): void {
  st(db, "UPDATE memory_lineage_lsn_meta SET value=max(value,?) WHERE key=?").run(value, key);
}
const hasDenyTable = (db: DatabaseSync) => Boolean(st(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_deny'").get());
const epochNow = (db: DatabaseSync) => Number(st(db, "SELECT deletion_epoch FROM memory_meta WHERE id=1").get()?.deletion_epoch ?? 0);
/** The first lsn of a thread's lines, or (no row) 1 while the file is not certified, else the next lsn (nothing of it was written since). */
function firstLsn(db: DatabaseSync, threadId: string, now: number): number {
  const no = threadNo(db, threadId);
  const first = no === null ? undefined : st(db, "SELECT lsn FROM memory_line_lineage WHERE thread_no=? ORDER BY lsn LIMIT 1").get(no)?.lsn;
  if (first !== undefined && first !== null) return Number(first);
  return Number(st(db, "SELECT ready FROM memory_lineage_cert WHERE id=1").get()?.ready ?? 0) === 1 ? now : FIRST_LSN;
}
/** The record's created lsn (memory_record_lsn): the earliest of its versions, or 1 when unknown (made before v10). */
function recordCreated(db: DatabaseSync, id: string, version: number | undefined): number {
  const row = version && version > 0
    ? st(db, "SELECT created_lsn AS c FROM memory_record_lsn WHERE id=? AND version=?").get(id, version)
    : st(db, "SELECT created_lsn AS c FROM memory_record_lsn WHERE id=? ORDER BY version LIMIT 1").get(id);
  return row?.c === undefined || row.c === null ? FIRST_LSN : Number(row.c);
}
/** Options of one commit. `until` (line roots only): the turn lsn the root thread's range ends at instead of the commit's own lsn, for a
 * forget or hide made before now (the U2 seed of a fact from before the upgrade, when its time is known as an lsn): a generated line of the
 * thread whose turn began at or after `until` was built without the line and is not denied by position. Never above the commit's lsn. */
export interface RevokeOptions {
  readonly until?: number;
  /** Run the marker inline right after the commit, within INLINE_REVOCATION (default true): a small revoke (an identity write, a forgotten
   * recent line) is fully marked before the owner's action returns, so nothing reads "checking" for it. A large one carries on in the
   * runner. The backfill's U2 seeds pass false (its own slices bound the work). */
  readonly inline?: boolean;
  /** Add this root to an open bulk revoke (openBulkRevoke) instead of starting one of its own: the U2 seed of a 1.0.1 file. */
  readonly into?: number;
}

/** The U2 seed's bulk revoke (DESIGN-WRITETIME, U2: "every existing deny fact is a root of one bulk revoke"): one job, its roots added by
 * commitRevoke({ into }) over many slices, held 'seeding' (the marker leaves it alone, readers hold its window "checking" through its
 * pending rows) until activateBulkRevoke in the transaction that drains U2. A file with a million deny facts walks one revoke, not a
 * million (each with its own flow closure and '*' window). `audience`: its marks bind audience readers only (memory_revoke_audience). */
export function openBulkRevoke(tx: DatabaseSync, cause: string, audience: boolean): number {
  if (!hasWritetime(tx)) return 0;
  const now = takeCommitLsn(tx); // the bulk revoke's own slot: its cap (commitRevoke)
  const R = Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'flow','','seeding')").run(R, JSON.stringify({ kind: "bulk", cause }), now, now);
  if (audience) st(tx, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  return R;
}
/** The bulk revoke's roots are all in: the marker walks it from its flow phase. Its cap (started_lsn) moves to a slot of its own taken
 * now, above every root's commit slot: while it seeded, its window held every line (deny-read.ts pendingWindows, no cap); from here a
 * prompt built after the activation has a head at or above the cap and reads outside the window, and the walk's ranges and session stage
 * cover every turn begun while the roots went in (revoke-marker.ts). A flip drain opens, fills and activates its bulk in one transaction
 * (drainFlipsIntoBulk), so no prompt is built in between. */
export function activateBulkRevoke(tx: DatabaseSync, revokeId: number): void {
  if (!(revokeId > 0) || !hasWritetime(tx)) return;
  // MEMORY V2 V15 (F4): the generation moves only when this call changed what a reader can see. A job that is not seeding (already
  // activated, finished, or gone) is left as it is: no row is written, so no held fence is made to walk again.
  if (st(tx, "SELECT 1 AS x FROM memory_revoke_jobs WHERE revoke_id=? AND state='seeding'").get(revokeId)) {
    st(tx, "UPDATE memory_revoke_jobs SET state='active',started_lsn=? WHERE revoke_id=?").run(takeCommitLsn(tx), revokeId);
    bumpDenyGeneration(tx);
  }
  wakeIfStarted();
}

/** The job row's root: the root without its id lists (they are frontier nodes), so the row stays under 1 KB. */
function compactRoot(root: RevokeRoot, until?: number): string {
  switch (root.kind) {
    case "line": return JSON.stringify({ kind: root.kind, threadId: root.threadId, cause: root.cause, lines: root.messageIds.length, ...(until === undefined ? {} : { until }) });
    case "bot": return JSON.stringify({ kind: root.kind, botId: root.botId, cause: root.cause, threads: root.threadIds.length });
    default: return JSON.stringify(root);
  }
}

/** One owner action, in the caller's transaction (see the file header). O(targets): the named lines, the bot's threads and scopes, one
 * memory object, one receipt or session. Returns the revoke id (0 on a file without the v10 tables). */
/** The most evidence rows of a forgotten record its commit reads for the flow seeds of its supporting sources (READER-PRIVACY-104 R2); the
 * record's own rows through the primary key (one row per handle of a version, authority.ts), never the store's history. Over it the job
 * stays uncertified (the hold it gave before 1.0.6). A single forget reads at most 1024, so its commit stays flat: a record with 50k
 * versions reads no more rows than one with 2k (revoke-window T4). A root added to a bulk (the U2 upgrade seed, commitRevoke({ into }))
 * keeps the bound the reader-privacy lane shipped, 65,536: a bulk stores no `seeded` mark, so its seeds must be whole. */
const FORGET_SEED_ROWS = 1024, BULK_FORGET_SEED_ROWS = 65_536;
/** The most capture lines seeded at their own position; past it every capture thread is seeded from its first line, with no seek. */
const FORGET_SEED_SEEKS = 256, BULK_FORGET_SEED_SEEKS = 4096;
/** The flow seeds of a forgotten record's supporting sources (R1): every source's scope, and its capture thread from the capture line, under
 * the walker's own predicate (revoke-marker.ts sourceNode: a thread and a message, and a lineage row for the line; a source with no message
 * or no row is never entered by the walk and gets no thread seed). True when the read completed under its row bound. */
function seedForgetSupport(tx: DatabaseSync, id: string, version: number | undefined, seeds: Array<[string, number | null]>, inBulk: boolean, mark?: { revokeId: number; until: number; reason: string }): boolean {
  const maxRows = inBulk ? BULK_FORGET_SEED_ROWS : FORGET_SEED_ROWS, maxSeeks = inBulk ? BULK_FORGET_SEED_SEEKS : FORGET_SEED_SEEKS;
  const where = version && version > 0 ? "record_id=? AND record_version=?" : "record_id=?", args: unknown[] = version && version > 0 ? [id, version] : [id];
  // one bounded read: at most maxRows+1 evidence rows (one row each, the source joined by its primary key), so the row count is
  // the certification and the sources' scopes and capture lines are deduped from the same rows (a copy repeats its parent's rows)
  const rows = st(tx, `SELECT e.source_id AS source,s.scope_id AS scope,s.thread_id AS thread,s.message_id AS message FROM (SELECT source_id FROM memory_evidence WHERE ${where} LIMIT ?) e LEFT JOIN memory_sources s ON s.id=e.source_id`).all(...args as never[], maxRows + 1) as Array<{ source: unknown; scope: unknown; thread: unknown; message: unknown }>;
  const scopes = new Set<string>(), lines = new Map<string, [string, string]>(), sources = new Map<string, Set<string>>();
  for (const row of rows) {
    if (typeof row.scope === "string") scopes.add(row.scope);
    if (typeof row.thread === "string" && typeof row.message === "string") {
      const key = `${row.thread}\u0000${row.message}`;
      lines.set(key, [row.thread, row.message]);
      sources.set(key, (sources.get(key) ?? new Set()).add(String(row.source)));
    }
  }
  for (const scope of scopes) seeds.push([scopeFlowNode(scope), FIRST_LSN]);
  // past maxSeeks the flow seeds are per thread from its first line (no seek for a seed); the durable rows below are still written per
  // capture line, on a single forget and in a bulk alike (OPUS 60fe2e2655 HIGH-1: the owner's own turn reads no pending window, so a
  // forget with more capture lines than the seed cap, or one inside a bulk, showed it the forgotten lines until the walk). The read
  // above bounds the lines (maxRows + 1 evidence rows).
  const perLine = lines.size <= maxSeeks;
  if (!perLine) for (const thread of new Set([...lines.values()].map(pair => pair[0]))) seeds.push([thread, FIRST_LSN]);
  if (perLine || mark) for (const [thread, message] of lines.values()) {
    const line = lineOf(tx, thread, message);
    if (!line) continue;
    if (perLine) seeds.push([thread, line.lsn]);
    // 1.0.23 deny rule (a deny rule = one durable row checked at read): the capture line and the lines after it are withheld by rows this
    // commit writes, the same point and range rows under the same revoke id that the walk's sourceNode writes when it reaches the source
    // (and that a source forget writes at its commit, below in commitRevoke). So a reader of the last settled view (the owner's own
    // turn, lineage-types.ts LineageReader.settled) and the session rule (deny-read.ts heldSpanRevoked) do not wait for that walk.
    // memfinal (MAIN-RULING 2026-11-29T00:45Z (2), sibling-survives-forget): a line whose every source here is kept by a sibling memory
    // (forget-siblings.ts) takes the kept-line mark (deny-rule.ts KEPT_LINE): the same full mark of the line for the door, the ranges, later
    // turns and copies, except that it does not withhold the message's own source. The plain mark made every record resting on the message
    // unreadable, the sibling included, though the walk (revoke-marker.ts recordNode) and the tombstones spare its source.
    const lineOnly = [...sources.get(`${thread}\u0000${message}`)!].every(source => siblingKeeps(tx, id, version && version > 0 ? version : null, source));
    if (mark) { writeLine(tx, mark.revokeId, thread, Number(line.lsn), lineOnly ? KEPT_LINE : mark.reason); writeRange(tx, mark.revokeId, thread, Number(line.lsn), mark.until, mark.reason); }
  }
  return rows.length <= maxRows;
}
/** CTXREV H2 A-2: the stored reply of an owner turn whose held context an own privacy revoke withdrew mid-turn is withheld from every
 * bot reader by its own line mark (deny_line, read by the door whatever the reader's ownFlag), and by nothing else: no range, no walk, no
 * session stage. A line revoke (commitRevoke) would also deny the running owner turn's own engine session and later lines of the thread,
 * stopping the turn Sean's revokekeep rule keeps (index.ts:16986-16993). Idempotent from the stored marks (a rolled-back write leaves none,
 * so the next write of the reply adds it). A line with no lineage row already reads "checking" (withheld). True when a mark was added. */
export function hideReplyLine(tx: DatabaseSync, threadId: string, messageId: string): boolean {
  if (!hasWritetime(tx)) return false;
  const line = lineOf(tx, threadId, messageId);
  if (!line || st(tx, "SELECT 1 AS x FROM memory_deny_point WHERE thread_id=? AND lsn=? AND reason='hide-reply' LIMIT 1").get(threadId, line.lsn)) return false;
  const now = takeCommitLsn(tx);
  const R = Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'done','','done')")
    .run(R, "line", compactRoot({ kind: "line", threadId, messageIds: [messageId], cause: "hide" }), line.lsn, now);
  writeLine(tx, R, threadId, line.lsn, "hide-reply");
  bumpDenyGeneration(tx);
  return true;
}

/** CTXREV H2 A-2: a note, record, lesson or claim saved by an owner turn whose held context an own privacy revoke withdrew mid-turn (before
 * or after its reply is written) may carry the revoked detail, as the reply may: it is withheld from every bot by its own mark, nothing
 * else (a just-written object has no readers to walk). Idempotent per object version. A Murage object with no version (a note, card, skill
 * or file path: every version is one object, prompt-parts.ts fileRef) is withheld whole, as a forget carried onto it would be (DECISIONS D7). */
export function hideTurnRecord(tx: DatabaseSync, record: MemoryRef): void {
  if (!hasWritetime(tx)) return;
  const version = record.version ?? 0;
  // already denied to every reader (a done job's row may be pruned, so the mark itself is the test; an audience-only mark is not enough)
  if (st(tx, `SELECT 1 AS x FROM memory_deny_object m WHERE m.kind=? AND m.id=? AND m.version=?
    AND NOT EXISTS (SELECT 1 FROM memory_revoke_audience a WHERE a.revoke_id=m.revoke_id) LIMIT 1`).get(record.kind, record.id, Math.max(0, version))) return;
  // (1.0.23 deny rule, deny-rule.ts: or denied to every reader with no row of its own, through its anchor line or an evidence source)
  if (record.kind === "source" && Number(st(tx, `SELECT ${sourceImpliedSql("?1", true)} AS m`).get(record.id)?.m) === 1) return;
  if (record.kind === "record" && version > 0 && Number(st(tx, `SELECT ${recordImpliedSql("?1", "?2", true)} AS m`).get(record.id, version)?.m) === 1) return;
  const now = takeCommitLsn(tx);
  const R = Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'done','','done')")
    .run(R, "memory", JSON.stringify({ kind: "memory", ref: record, cause: "hide" }), now, now);
  writeMemory(tx, R, record.kind, record.id, version);
  bumpDenyGeneration(tx);
}
/** CTXREV H2 A-2: whether a stored line carries a reply's hide mark (hideReplyLine): it is never a memory source with its words. */
export function replyHiddenFromBots(tx: DatabaseSync, threadId: string, messageId: string): boolean {
  if (!hasWritetime(tx)) return false;
  const line = lineOf(tx, threadId, messageId);
  return Boolean(line && st(tx, "SELECT 1 AS x FROM memory_deny_point WHERE thread_id=? AND lsn=? AND reason='hide-reply' LIMIT 1").get(threadId, line.lsn));
}

export function commitRevoke(tx: DatabaseSync, root: RevokeRoot, options: RevokeOptions = {}): number {
  return withWriteSlot(tx, () => commitRevokeIn(tx, root, options));
}
function commitRevokeIn(tx: DatabaseSync, root: RevokeRoot, options: RevokeOptions): number {
  if (!hasWritetime(tx)) return 0;
  // the commit's own lsn: the cap of its ranges and of the walk's session stage is this slot, so a prompt built after the commit (head =
  // currentLsn - 1) is at or above it even when no line was written in between (a routine, a room member's turn, a late redispatch). A
  // policy or epoch watermark keeps the head it was always compared with. A root added to an open bulk revoke takes its own slot too: its
  // range's cap is that slot, not the bulk's open slot (a session begun on the root's line after the bulk opened held it; the walk keeps the
  // root's cap, revoke-marker.ts rangeNode).
  const now = root.kind === "policy" || root.kind === "epoch" ? currentLsn(tx) : takeCommitLsn(tx);
  if (root.kind !== "policy" && root.kind !== "epoch") seedWriteSlot(tx, now); // WARM C-R1: the commit's seeds carry its own slot
  const until = root.kind === "line" && options.until !== undefined && Number.isSafeInteger(options.until) ? Math.min(options.until, now) : undefined;
  const bulk = options.into !== undefined && options.into > 0 ? options.into : undefined;
  const R = bulk ?? Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  if (root.kind === "policy" || root.kind === "epoch") {
    // the watermark: an audience reader loses every generated line whose oldest receipt predates this (replay-lineage.ts:945 parity)
    setMeta(tx, root.kind === "policy" ? "policy_bump_lsn" : "epoch_bump_lsn", now);
    if (bulk) { bumpDenyGeneration(tx); return R; }
    st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'done','','done')").run(R, root.kind, compactRoot(root), now, now);
    noteRevokeJobRowsGoing(tx, "j.state IN ('done','undone') AND j.revoke_id<?", R);
    st(tx, "DELETE FROM memory_revoke_jobs WHERE state IN ('done','undone') AND revoke_id<?").run(R);
    bumpDenyGeneration(tx);
    return R;
  }
  if (!bulk) {
    st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'flow','','active')").run(R, root.kind, compactRoot(root, until), now, now);
    // a receipt whose state turned 'revoked': every mark of this revoke binds audience readers only (deny-read.ts AUDIENCE_ONLY)
    if (root.kind === "receipt" && root.cause === "receipt-revoked") st(tx, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  } else if ((root.kind === "receipt" && root.cause === "receipt-revoked") !== Boolean(st(tx, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(R))) {
    throw new Error("MEMORY_REVOKE_BULK_AUDIENCE"); // an audience-only root goes only into the audience bulk, and only it
  }
  const reason = root.cause;
  let rootLsn = now, scopeSince = now;
  const seeds: Array<[string, number | null]> = []; // flow seeds; null since = the root lsn
  let certified = true; // READER-PRIVACY-104 R2: false once a forget's supporting-source read hit its cap
  switch (root.kind) {
    case "line": {
      for (const messageId of root.messageIds) {
        const line = lineOf(tx, root.threadId, messageId);
        if (line) {
          writeLine(tx, R, root.threadId, Number(line.lsn), reason);
          writeRange(tx, R, root.threadId, Number(line.lsn), until ?? now, until === undefined ? reason : `${reason}${BOUNDED_RANGE}`);
          enqueueNode(tx, R, { kind: "line", threadId: root.threadId, lsn: Number(line.lsn) });
          rootLsn = Math.min(rootLsn, Number(line.lsn));
        } else {
          // a line with no lineage row yet (written before the upgrade reached it): its position is unknown, so the whole thread is
          // denied up to now (fail closed; the U2 seed and the ranges written here withhold more, never less)
          writeRange(tx, R, root.threadId, FIRST_LSN, until ?? now, `${reason}-unplaced`);
          enqueueNode(tx, R, { kind: "range", threadId: root.threadId, fromLsn: FIRST_LSN });
          rootLsn = FIRST_LSN;
        }
        const source = st(tx, "SELECT scope_id FROM memory_sources WHERE thread_id=? AND message_id=? LIMIT 1").get(root.threadId, messageId)?.scope_id;
        if (typeof source === "string") seeds.push([scopeFlowNode(source), null]);
      }
      seeds.push([root.threadId, null]);
      scopeSince = rootLsn;
      break;
    }
    case "thread": {
      // a deleted conversation is denied as a direct fact whatever was captured from it (revbound r3 A1/F2)
      if (hasDenyTable(tx)) st(tx, "INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,?,?)").run(root.threadId, epochNow(tx), Date.now());
      rootLsn = firstLsn(tx, root.threadId, now);
      writeRange(tx, R, root.threadId, FIRST_LSN, now, reason);
      // the deletion's durable receipt (DELETION-DRAIN-V2 2.5, capture.ts captureThreadDeletion): a line row at FIRST_LSN, a position no line
      // has, so no reader matches it (deny-read.ts reads the lines' own lsns, the backfill skips a row with no line, a carried range of the
      // thread is denied by the range row above either way); tidy and pruning keep marks, coalescing merges range rows only, and a restore
      // merges deny rows only, so it exists exactly when this revoke committed
      writeLine(tx, R, root.threadId, FIRST_LSN, reason);
      enqueueNode(tx, R, { kind: "range", threadId: root.threadId, fromLsn: FIRST_LSN });
      seeds.push([root.threadId, null]);
      scopeSince = rootLsn;
      break;
    }
    case "bot": {
      // Scope roots and their dependency closure carry this deletion; global policy watermarks belong to global changes.
      const scopes = st(tx, "SELECT id FROM memory_scopes WHERE kind='bot' AND (owner_key=? OR substr(owner_key,1,?)=?)").all(root.botId, root.botId.length + 1, `${root.botId}#`).map(row => String(row.id));
      for (const threadId of root.threadIds) {
        writeRange(tx, R, threadId, FIRST_LSN, now, reason);
        enqueueNode(tx, R, { kind: "range", threadId, fromLsn: FIRST_LSN });
        seeds.push([threadId, FIRST_LSN]);
      }
      for (const scopeId of scopes) { enqueueNode(tx, R, { kind: "scope", scopeId }); seeds.push([scopeFlowNode(scopeId), FIRST_LSN]); }
      rootLsn = FIRST_LSN; scopeSince = FIRST_LSN;
      break;
    }
    case "memory": {
      const ref = root.ref, removing = REMOVING.has(root.cause);
      if (BUMPING.has(root.cause)) { setMeta(tx, "epoch_bump_lsn", now); setMeta(tx, "policy_bump_lsn", now); }
      if (ref.kind === "record") {
        if (removing) writeMemory(tx, R, "record", ref.id, ref.version ?? 0);
        enqueueNode(tx, R, { kind: "record", id: ref.id, version: removing ? ref.version ?? 0 : softVersion(ref.version ?? 0) });
        const scope = st(tx, "SELECT scope_id FROM memory_records WHERE id=? LIMIT 1").get(ref.id)?.scope_id;
        if (typeof scope === "string") seeds.push([scopeFlowNode(scope), FIRST_LSN]);
        // a forgotten record's supporting sources go with it (revoke-marker.ts recordNode stage "ev", then sourceNode: the source, its
        // capture line and the lines after it, the records citing it, its copies). Flow edges run forward only, so those sources' scopes
        // and capture threads can sit outside the closure the record's own scope reaches; they are seeded here, with the walker's own
        // predicate, so the closure the flow gate proves is whole (READER-PRIVACY-104 R1, R2). Over FORGET_SEED_ROWS the job stays
        // uncertified and its late children are held to its tidy (R3).
        if (removing && root.cause === "forget" && !st(tx, "SELECT 1 FROM memory_records WHERE id=? AND kind='checkpoint' LIMIT 1").get(ref.id)) certified = seedForgetSupport(tx, ref.id, ref.version, seeds, bulk !== undefined, { revokeId: R, until: now, reason });
        // a forgotten record's supporting material is older than the record: everything resting on it may be (A2)
        rootLsn = removing ? FIRST_LSN : recordCreated(tx, ref.id, ref.version);
        scopeSince = removing ? FIRST_LSN : rootLsn;
      } else if (ref.kind === "source") {
        if (removing) writeMemory(tx, R, "source", ref.id, 0);
        const at = st(tx, "SELECT scope_id,thread_id,message_id FROM memory_sources WHERE id=?").get(ref.id);
        rootLsn = FIRST_LSN;
        if (typeof at?.thread_id === "string" && typeof at.message_id === "string") {
          const line = lineOf(tx, at.thread_id, at.message_id);
          if (line && removing) {
            writeLine(tx, R, at.thread_id, Number(line.lsn), reason);
            writeRange(tx, R, at.thread_id, Number(line.lsn), now, reason);
            rootLsn = Number(line.lsn);
          }
          seeds.push([at.thread_id, null]);
        }
        if (typeof at?.scope_id === "string") seeds.push([scopeFlowNode(at.scope_id), FIRST_LSN]);
        enqueueNode(tx, R, { kind: "source", id: ref.id });
        scopeSince = FIRST_LSN;
      } else {
        // a lesson or a PIP claim: its mark is the whole of it (lessons.ts reads it; nothing is derived from one by lineage)
        writeMemory(tx, R, ref.kind, ref.id, ref.version ?? 0);
        // what read it (a note, a card, a lesson...) rests on it: the replies and objects of its consumers
        // (what read it may be older than this action: nothing marks them until the walk reaches them, so the window opens at the start, and the
        // flow phase narrows it to the threads and scopes that read the object, from the first line that did)
        if (CONSUMED_REF_KINDS.has(ref.kind)) { enqueueNode(tx, R, { kind: "object", objectKind: ref.kind, id: ref.id }); seeds.push([objectFlowNode(ref), FIRST_LSN]); rootLsn = FIRST_LSN; scopeSince = FIRST_LSN; }
        else { rootLsn = now; scopeSince = now; }
      }
      break;
    }
    case "scope": {
      if (hasDenyTable(tx)) st(tx, "INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('scope',?,?,?)").run(root.scopeId, epochNow(tx), Date.now());
      enqueueNode(tx, R, { kind: "scope", scopeId: root.scopeId });
      seeds.push([scopeFlowNode(root.scopeId), FIRST_LSN]);
      rootLsn = FIRST_LSN; scopeSince = FIRST_LSN;
      break;
    }
    case "receipt": {
      // the receipt range (receipt-outputs.ts): the window starts exactly at its first output; one with no output has nothing to hold
      const start = receiptStart(tx, root.bundleId);
      rootLsn = start ? start.firstLsn : now;
      const thread = st(tx, "SELECT thread_id FROM memory_disclosures WHERE bundle_id=?").get(root.bundleId)?.thread_id;
      if (typeof thread === "string") seeds.push([thread, null]);
      enqueueNode(tx, R, { kind: "receipt", bundleId: root.bundleId });
      if (root.cause === "receipt-revoked") holdRevokedReceipt(tx, root.bundleId, start);
      scopeSince = rootLsn;
      break;
    }
    case "session": {
      const s = root.session;
      writeSession(tx, R, s.threadId, s.driverInstance, s.nativeSession);
      const first = st(tx, "SELECT first_lsn FROM memory_session_lineage WHERE thread_id=? AND driver_instance=? AND native_session=?").get(s.threadId, s.driverInstance, s.nativeSession)?.first_lsn;
      rootLsn = first === undefined || first === null ? FIRST_LSN : Number(first);
      seeds.push([s.threadId, null]);
      scopeSince = rootLsn;
      break;
    }
  }
  st(tx, bulk ? "UPDATE memory_revoke_jobs SET root_lsn=min(root_lsn,?) WHERE revoke_id=?" : "UPDATE memory_revoke_jobs SET root_lsn=? WHERE revoke_id=?").run(rootLsn, R);
  // the window: nothing derived is older than its root, so every generated line from root_lsn on, and every memory object made since
  // scopeSince, reads "checking" until the marker has written its last mark (or the flow phase proves a narrower set)
  markPending(tx, R, PENDING_ALL_THREADS, rootLsn);
  st(tx, "INSERT OR IGNORE INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,?,?)").run(PENDING_ALL_SCOPES, scopeSince, R);
  for (const [node, since] of seeds) seedFlow(tx, R, node, since ?? rootLsn);
  // a single job whose closure is whole is certified (READER-PRIVACY-104 R3): a late memory child inherits its `*` window no more, only its
  // parent's own scope window. A bulk, a job 1.0.3 committed, and an over-cap forget carry no flag and keep today's inheritance.
  if (!bulk && certified) st(tx, "UPDATE memory_revoke_jobs SET root=json_set(root,'$.seeded',1) WHERE revoke_id=?").run(R);
  bumpDenyGeneration(tx);
  if (bulk) return R; // held 'seeding' until activateBulkRevoke
  // 1.0.21 cause5: a memory root (a changed record or source: a notebook re-import, a correction) may finish its walk under the inline
  // floor when the marker's minute is spent, so a walk with nothing to mark leaves no all-threads window behind (revoke-budget.ts)
  if (options.inline !== false) markInline(tx, R, root.kind === "memory");
  wakeIfStarted();
  return R;
}
/** Most cited records and sources a revoked receipt hangs an edge on; a receipt citing more hangs on the wildcard of each kind. */
const RECEIPT_HOLD_CAP = 2048;
/** A receipt turned 'revoked' leaves memory_disclosure_refs (the v8 triggers), so a later forget of something it cites could no longer find
 * it, and a content reader (the owner's direct chat, rooms: a state flip binds audience readers only) would be shown its outputs again. The
 * receipt is held instead as a consumer of each record and source it cites: a carry from that item's interned node (lineage-write.ts
 * carryOnto does the same for objects) to the receipt's first output line, which the marker walks when the item is denied (revoke-marker.ts
 * objectNode: a denied source or record walks its consumers). A receipt citing more than RECEIPT_HOLD_CAP items, one whose lists do not
 * parse, or one whose per-item commit could cost more than a whole minute of the marker's write budget (revoke-budget.ts), hangs on the
 * kind's wildcard (every denial of the kind walks it: withholds more, never less). Astra audit, differential shape "records + hot pool". */
function holdRevokedReceipt(tx: DatabaseSync, bundleId: string, start: ReturnType<typeof receiptStart>): void {
  if (!start) return; // it produced nothing
  const plan = receiptHoldPlan(tx, bundleId, start.threadId);
  if (!plan) return;
  const childNo = ensureThreadNo(tx, start.threadId), ref = lineChildRef(start.firstLsn);
  for (const item of plan) st(tx, "INSERT OR IGNORE INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)")
    .run(ensureThreadNo(tx, objectCarryThread(item)), OBJECT_EDGE_LSN, OBJECT_EDGE_LSN, ref, childNo);
}
type HoldItem = { kind: "record" | "source"; id: string };
const HOLD_WILD: readonly HoldItem[] = [{ kind: "record", id: "*" }, { kind: "source", id: "*" }];
/** The items a revoked receipt hangs a consumer edge on, in order (null: no receipt row). Lists that do not parse, or cite more than
 * RECEIPT_HOLD_CAP items, hang on the wildcard pair; an entry with no string id ends the list there and adds the wildcard pair. A plan
 * whose commit could cost more than a whole minute of the write budget hangs on the wildcard pair too (1.0.3 revoke storm, M3: the budget's
 * ceiling holds for every minute and the flip still commits, at the pair's few rows; see receiptPlanTooBig). */
function receiptHoldPlan(tx: DatabaseSync, bundleId: string, threadId: string): HoldItem[] | null {
  const plan = itemHoldPlan(tx, bundleId);
  return plan && receiptPlanTooBig(tx, plan, threadId) ? [...HOLD_WILD] : plan;
}
/** The most rows a receipt's commit with `plan` writes, whatever is interned already (each carry thread and the receipt's own thread taking
 * a number), with its bulk's opening. Over a whole minute's budget, or over one drain commit (revokeFlipCutoffRows: cap + step reserve), it
 * would break the commit cap (r3.6).
 * Interns are counted at their most so the answer does not move between the drain's admission and the commit itself. */
function receiptPlanTooBig(db: DatabaseSync, plan: readonly HoldItem[], threadId: string): boolean {
  const threads = new Set<string>([threadId]);
  for (const item of plan) threads.add(objectCarryThread(item));
  return RECEIPT_ROOT_COST + (threads.size - 1) + threads.size + BULK_OPEN_COST > revokeFlipCutoffRows(db);
}
function itemHoldPlan(tx: DatabaseSync, bundleId: string): HoldItem[] | null {
  const row = st(tx, "SELECT record_versions,source_versions FROM memory_disclosures WHERE bundle_id=?").get(bundleId);
  if (!row) return null;
  let records: unknown, sources: unknown;
  try { records = JSON.parse(String(row.record_versions)); sources = JSON.parse(String(row.source_versions)); } catch { return [...HOLD_WILD]; }
  if (!Array.isArray(records) || !Array.isArray(sources) || records.length + sources.length > RECEIPT_HOLD_CAP) return [...HOLD_WILD];
  const plan: HoldItem[] = [];
  for (const [kind, list] of [["record", records], ["source", sources]] as const) {
    for (const item of list) {
      const id = (item as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return [...plan, ...HOLD_WILD];
      plan.push({ kind, id });
    }
  }
  return plan;
}
/** Most queued flips the import's shown-probe reads (revocation.ts importShownProbe); more, and it cannot tell. */
const FLIP_CITED_LIMIT = 64;
/** 1.0.21 mem-f3 c: the records and sources the queued receipt flips cite, from the receipts' own rows (a queued flip has left
 * memory_disclosure_refs and has no consumer edge yet: holdRevokedReceipt writes those when it drains, from these same lists). null: it
 * cannot tell, so the caller counts everything as shown: more than FLIP_CITED_LIMIT flips, a flip with no receipt row, lists that do not
 * parse, an entry with no string id, or more than RECEIPT_HOLD_CAP items (itemHoldPlan answers the wildcard pair for each of those). */
export function queuedFlipCites(db: DatabaseSync): { records: Set<string>; sources: Set<string> } | null {
  const flips = st(db, "SELECT bundle_id FROM memory_receipt_flips WHERE thread_no>=-9223372036854775808 LIMIT ?").all(FLIP_CITED_LIMIT + 1);
  if (flips.length > FLIP_CITED_LIMIT) return null;
  const records = new Set<string>(), sources = new Set<string>();
  for (const flip of flips) {
    const plan = itemHoldPlan(db, String(flip.bundle_id));
    if (!plan) return null;
    for (const item of plan) { if (item.id === "*") return null; (item.kind === "record" ? records : sources).add(item.id); }
  }
  return { records, sources };
}
/** The marker inline, in the committing transaction (1.0.3 revoke storm, M3): the owner's own revoke only, under the marker's write budget
 * and within INLINE_REVOCATION.ms from here. It never walks another revoke (the runner carries that backlog). While receipt flips wait it
 * commits those first, inside the same budget and deadline (1.0.21 mem-f3 c, revoke-marker.ts MarkerSliceOptions.headFlips), and walks its
 * own revoke only once none is left; what it leaves is the runner's. */
function markInline(tx: DatabaseSync, revokeId: number, floor = false): void {
  if (!(INLINE_REVOCATION.ms > 0)) return;
  const deadline = performance.now() + INLINE_REVOCATION.ms;
  while (performance.now() < deadline && markerWorkPending(tx)) {
    const moved = budgetedMarkerSlice(tx, INLINE_REVOCATION.rows, Math.max(0, deadline - performance.now()), null, { only: revokeId, floor });
    if (!moved || moved === "budget") break;
  }
}
/** Tests only (the oracle of the differential witnesses, as REVOKE_COVER): `inline` false leaves a fresh inherit job queued for the runner,
 * as before 1.0.21; `share` false gives every child its own job. */
export const INHERIT_CLOSE = { inline: true, share: true };
/** Rows an inline inherit close may change before it stops; the marker may run one step (MARKER_STEP_RESERVE) past it: 576 in all. */
const INHERIT_CLOSE_CHANGES = 64;
/** MEMORY V2 V3: an inherit job this write created is walked at once, in the writer's transaction, by the marker itself (markerSlice with
 * `only`: the same steps the runner would run later, mark, hold, tidy, and the same tidy that removes its pending rows; no other close).
 * Bounded by INLINE_REVOCATION (rows read, ms) and 576 changed rows, whatever the minute's ledger holds; what it changed is charged to
 * the ledger. A walk that does not fit, a queued receipt flip (no revoke advances before it: the runner drains it) or a step that throws
 * leaves the job queued with its window open, exactly as before; a throw is rolled back to the rows the writer wrote. */
function closeInherit(tx: DatabaseSync, revokeId: number): boolean {
  if (!INHERIT_CLOSE.inline || !(INLINE_REVOCATION.ms > 0)) return false;
  const deadline = performance.now() + INLINE_REVOCATION.ms, start = totalChanges(tx);
  beginWrite(tx, "memory_inherit_close");
  try {
    for (;;) {
      const left = INHERIT_CLOSE_CHANGES - (totalChanges(tx) - start);
      if (left <= 0 || performance.now() >= deadline) break;
      if (markerSlice(tx, INLINE_REVOCATION.rows, Math.max(0, deadline - performance.now()), null, left, { only: revokeId }) !== true) break;
    }
    endWrite(tx, "memory_inherit_close");
  } catch (error) {
    // Only a marker step that failed inside the savepoint is absorbed (the job stays queued, window open). An error that ended the
    // writer's WHOLE transaction (disk full, I/O, out of memory, interrupt: SQLite rolls everything back itself) took the child's own
    // rows, mark and hold with it: it is the writer's to see, as it was when no walk ran here. Swallowing it would let the writer's
    // next statements commit one by one with no hold behind them.
    if ((tx as { isTransaction?: boolean }).isTransaction !== true) throw error;
    try { undoWrite(tx, "memory_inherit_close"); } catch { throw error; }
  } finally { chargeRevokeRows(tx, Math.max(0, totalChanges(tx) - start)); }
  const state = st(tx, "SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId)?.state;
  return state === undefined || state === "done";
}
/** MEMORY V2 V3b: the inherit job each coalesced parent (revoke -1 or the audience row, per thread) got in the OPEN transaction. An entry
 * is used only while the WAL index header is the one read when the job was made: any commit, by this or another connection, moves it, so
 * a matching job row was written by the transaction still open and nothing is folded across transactions (N-8). No WAL, no header: no
 * entry, one job per child as before. */
type SharedJob = { job: number; started: number; frames: number; salt: string };
let sharedJobs = new WeakMap<DatabaseSync, Map<string, SharedJob>>();
/** The entries also end with the synchronous run that made them: no turn begins (lineage-write.ts openTurnLineage) between two children
 * unless the writer itself begins it, so the first child's cap stands for the caps the later children would have taken. */
let sharedRun = false;
const sameRun = (): void => { if (sharedRun) return; sharedRun = true; queueMicrotask(() => { sharedRun = false; sharedJobs = new WeakMap(); }); };
const shareKey = (child: InheritChild, R: number, ranges: readonly CarryRange[]): string | null => {
  const thread = child.kind === "line" || child.kind === "turn" ? child.threadId : child.kind === "session" ? child.session.threadId : ranges.length === 1 ? ranges[0]!.threadId : null;
  return thread === null ? null : `${R}\u0000${thread}`;
};
function sharedJob(tx: DatabaseSync, key: string | null, audience: boolean): number | undefined {
  if (key === null || !INHERIT_CLOSE.share || (tx as { isTransaction?: boolean }).isTransaction !== true) return undefined;
  const entry = sharedJobs.get(tx)?.get(key);
  if (!entry) return undefined;
  const now = walIndexMark(tx);
  if (!now || now.mxFrame !== entry.frames || now.salt !== entry.salt) { sharedJobs.get(tx)!.delete(key); return undefined; }
  const row = st(tx, "SELECT kind,state,started_lsn FROM memory_revoke_jobs WHERE revoke_id=?").get(entry.job);
  if (!row || row.kind !== "inherit" || Number(row.started_lsn) !== entry.started || (row.state !== "active" && row.state !== "done")) { sharedJobs.get(tx)!.delete(key); return undefined; }
  // A ROLLBACK moves neither the log header nor this map, and a job id is taken again after one (max+1): the row under the entry's id may
  // then be another parent's job from the next transaction of the same run. Its marks bind the readers its audience row says, so a job is
  // shared only when that row is what this parent's own job would have (content readers skip an audience-only revoke: never weaker).
  if (Boolean(st(tx, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(entry.job)) !== audience) { sharedJobs.get(tx)!.delete(key); return undefined; }
  return entry.job;
}
function shareJob(tx: DatabaseSync, key: string | null, job: number, started: number): void {
  if (key === null || !INHERIT_CLOSE.share || (tx as { isTransaction?: boolean }).isTransaction !== true) return;
  const now = walIndexMark(tx);
  if (!now) return;
  sameRun();
  let map = sharedJobs.get(tx);
  if (!map) sharedJobs.set(tx, map = new Map());
  if (map.size >= 64) map.clear();
  map.set(key, { job, started, frames: now.mxFrame, salt: now.salt });
}

/** Undo (unhide, restore): the revoke stops and every mark, pending row and queue row with its id goes, through the `_revoke` indexes, as
 * a job of the same cost. A coalesced range (revoke -1) is not undone: it withholds more, never less. */
export function undoRevoke(tx: DatabaseSync, revokeId: number): void {
  if (!(revokeId > 0) || !hasWritetime(tx)) return;
  // a folded id, a fold bulk (also once its job row was pruned or recreated) or a member of a seeding fold: the fold bulk's marks are shared
  // by every root it took over and cannot be withdrawn for one (1.0.3 REVOKE-FOLD-DESIGN F1.7, r4 A2): withholds more, never less
  if (foldRefusesUndo(tx, revokeId)) throw new Error("MEMORY_REVOKE_UNDO_BULK");
  const held = st(tx, "SELECT state,phase FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId);
  // MEMORY V2 V15 (F4): an undo already under way keeps its cursor and moves no generation (nothing a reader sees changes here; the
  // first call moved it, and the undo's own steps report what they remove)
  if (held && held.state === "undoing" && held.phase === "undo") { wakeIfStarted(); return; }
  if (held) st(tx, "UPDATE memory_revoke_jobs SET phase='undo',cursor='',state='undoing' WHERE revoke_id=?").run(revokeId);
  else { const now = currentLsn(tx); st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'undo','{}',?,?,'undo','','undoing')").run(revokeId, now, now); }
  bumpDenyGeneration(tx);
  wakeIfStarted();
}

/** A carried run of parent lines (lineage-write.ts): thread, first and last lsn (UNKNOWN_LSN for a position not known). */
export interface CarryRange { readonly threadId: string; readonly from: number; readonly to: number }
/** What inherits: a line (its own refs), a turn (every line of the thread from its turn_lsn on: a range node), an object, a session. */
export type InheritChild =
  /** fromNow: refs added to a line already written (lineage-write.ts lineageRow): the hold and the walk start at a slot taken now, the mark
   * is the line's own. */
  | { readonly kind: "line"; readonly threadId: string; readonly lsn: number; readonly fromNow?: boolean;
    /** existing: refs attached in place to a line already written, without quotedNow (WARM C-R7 Writer 3): its hold rests at the line's
     * OLD lsn and is a LATE-ATTACH row (written_lsn = origin_lsn = the inherit slot W, late_attach = 1). */
    readonly existing?: boolean }
  /** holdFrom: the generated line whose write carried the turn (its own lsn, above the turn's head); unset for a row patched in place, whose
   * hold takes the inherit slot. line: that output line in either case (DELETION-DRAIN-V2 2.3: it takes its deny row at its write). */
  | { readonly kind: "turn"; readonly threadId: string; readonly lsn: number; readonly holdFrom?: number; readonly line?: number }
  | { readonly kind: "record"; readonly ref: MemoryRef; readonly lsn: number }
  | { readonly kind: "session"; readonly session: SessionKey; readonly lsn: number };

type Found = Map<number, boolean>;
/** Stored lines of a carried run in lsn order (turn: null for an owner or person line); whole = every line asked for was read. */
interface Span { readonly rows: ReadonlyArray<{ readonly lsn: number; readonly turn: number | null }>; readonly whole: boolean }
function addRows(out: Found, rows: Array<Record<string, unknown>>, denied: boolean): void {
  for (const row of rows) { const r = Number(row.revoke_id); out.set(r, denied || (out.get(r) ?? false)); }
}
/** The revokes that deny or hold a carried range, as [revoke, denied]: denied = a line of the range is marked, or a positional range of its
 * thread starts inside it (over-approximated: the child is marked, never left out); otherwise pending at or before its end. */
function rangeRevokes(tx: DatabaseSync, range: CarryRange, out: Found): void {
  const T = range.threadId, to = range.to;
  const unknown = to >= UNKNOWN_LSN;
  // CTXREV H2 A-2: a reply's hide mark (hideReplyLine) is no revoke of the thread. The door withholds the reply from every bot, so no later
  // turn's line, note or session rests on it; what the hidden reply's own turn saves takes its own mark at its write (hideTurnRecord)
  addRows(out, (unknown ? st(tx, "SELECT revoke_id FROM memory_deny_point WHERE thread_id=? AND lsn<>? AND reason<>'hide-reply' LIMIT 64").all(T, FIRST_LSN)
    : st(tx, "SELECT revoke_id FROM memory_deny_point WHERE thread_id=? AND lsn<>? AND lsn BETWEEN ? AND ? AND reason<>'hide-reply' LIMIT 64").all(T, FIRST_LSN, range.from, to)) as Array<Record<string, unknown>>, true);
  // a positional range denies a carried line only when the read rule does (deny-read.ts): the line is after the range's start and its turn
  // began before the range's end. A clean reply written after the forget lies outside it (Astra audit P1 6); the carried run is checked for
  // such a line in one seek per range row. A thread with no number has no lines to look at: any range of it counts (fail closed).
  const no = unknown ? null : threadNo(tx, T);
  const indexed = no !== null && optionalIndexReady(tx, LINEAGE_TURN.name);
  // MEMAUDIT F4: the carried run's own lines, position first, read ONCE for every range row and every pending window below (it was one
  // read per row and per window: a stored line cost one read per queued job). At most 257 rows are read whatever the thread holds. A run
  // of at most 256 lines (a capture's is one) is known whole, so each row and window is then judged in memory by the read rule itself
  // (deny-read.ts lookupPage), and a long thread cannot overflow it: the turn-first read counted every generated line of the thread
  // begun before the cap, and past 256 of them it denied or held a line outside every range and window.
  const position = new Map<number, Span>();
  const read = (lo: number): Span => {
    let span = position.get(lo);
    if (!span) {
      const rows = st(tx, `SELECT l.lsn,l.turn_lsn FROM memory_line_lineage l
        WHERE l.thread_no=? AND l.lsn>=? AND l.lsn<=? ORDER BY l.lsn LIMIT 257`).all(no, lo, to)
        .map(row => ({ lsn: Number(row.lsn), turn: row.turn_lsn === null ? null : Number(row.turn_lsn) }));
      position.set(lo, span = { rows, whole: rows.length <= 256 });
    }
    return span;
  };
  /** The run's lines at or after `lo` (never below the run's start): from the one read when it covers them, else a bounded read of its own. */
  const linesFrom = (lo: number): Span => {
    const run = read(range.from);
    if (lo <= range.from) return run;
    if (run.whole) return { rows: run.rows.filter(line => line.lsn >= lo), whole: true };
    return lo <= run.rows[0]!.lsn ? run : read(lo);
  };
  const ranged = (unknown || no === null ? st(tx, "SELECT revoke_id FROM memory_deny_range WHERE thread_id=? LIMIT 256").all(T)
    : st(tx, "SELECT revoke_id,from_lsn,until_turn_lsn FROM memory_deny_range WHERE thread_id=? AND from_lsn<? LIMIT 256").all(T, to).filter(denial => {
      // Bound examined lineage rows BEFORE residual position/turn predicates.
      // An outer denial-row LIMIT does not bound a correlated EXISTS scan.
      const start = Number(denial.from_lsn), until = Number(denial.until_turn_lsn);
      const span = linesFrom(start + 1);
      if (span.rows.some(line => line.turn !== null && line.turn < until)) return true;
      if (span.whole) return false;
      // more than 256 lines of the run lie after the range's start and none of the first 257 is denied: the turn-first read decides when
      // it is whole. When neither read is whole nothing proves the run clean and the child is denied (fail closed, as before). A failed
      // pre-listen index build has only the position read.
      if (!indexed) return true;
      const candidates = st(tx, `SELECT l.lsn FROM memory_line_lineage l INDEXED BY memory_line_lineage_turn
        WHERE l.thread_no=? AND l.turn_lsn IS NOT NULL AND l.turn_lsn<? LIMIT 257`).all(no, until);
      return candidates.length > 256 || candidates.some(line => Number(line.lsn) > start && Number(line.lsn) >= range.from && Number(line.lsn) <= to);
    })) as Array<Record<string, unknown>>;
  addRows(out, ranged, true);
  // the deletion's receipt (commitRevoke's thread case: a line row at FIRST_LSN) denies a carried prefix only where no range row does: next
  // to a matching range (the deletion's own, or the coalesced -1) it re-opened the pruned deletion beside that range's fresh walk (Astra r4:
  // two walks for one late child); with none (owner lines only, which the range test passes over: a prefix, or one quoted owner line at
  // its own lsn) it is the denial (Astra r5, Grok r2). The receipt exists only for a deleted conversation, every line of which is denied,
  // so any carried span of the thread takes it, wherever it starts
  if (!ranged.length) addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_point WHERE thread_id=? AND lsn=? LIMIT 64").all(T, FIRST_LSN) as Array<Record<string, unknown>>, true);
  // A human line has no inherited ancestry. A global window of a known line root in another
  // thread cannot reach it. Targeted windows, unknown roots, seeding jobs and missing lineage
  // still hold it; direct deny marks above always bind. Generated parents keep the turn cap.
  // a pending window holds the carried range as the read rule does (deny-read.ts pendingWindows): a line of it at or after the window's
  // since whose turn began before the revoke's commit (started_lsn). A window with no cap (a bulk still seeding, no job row, a hold written
  // after the commit), a range whose lines are not known, or a window over no stored line of the range holds it whole, as before. Every
  // matching window is read, with no row limit: a window left out here would leave the child unheld (Astra delta High 2)
  if (unknown || no === null) {
    addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_pending WHERE thread_id IN (?,?) AND since_lsn<=?").all(T, PENDING_ALL_THREADS, unknown ? Number.MAX_SAFE_INTEGER : to) as Array<Record<string, unknown>>, false);
    return;
  }
  const pending = st(tx, `SELECT p.revoke_id,p.thread_id,p.since_lsn,j.kind,j.root,j.state,j.started_lsn
    FROM memory_deny_pending p LEFT JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id
    WHERE p.thread_id IN (?,?) AND p.since_lsn<=?`).all(T, PENDING_ALL_THREADS, to) as Array<Record<string, unknown>>;
  if (!pending.length) return;
  // the windows that need the run's lines: every other one holds by its own row (no cap, seeding, a hold written after the commit)
  const open: Array<{ window: Record<string, unknown>; cap: number; from: number; owners: boolean }> = [];
  for (const window of pending) {
    const cap = Number(window.started_lsn), from = Math.max(Number(window.since_lsn), range.from);
    if (window.started_lsn === null || !Number.isFinite(cap) || window.state === "seeding" || Number(window.since_lsn) > cap) { addRows(out, [window], false); continue; }
    let owners = window.thread_id === T || window.kind !== "line";
    if (!owners) {
      // Only a proven line root in another thread can exclude owner ancestry.
      try {
        const root: unknown = JSON.parse(String(window.root));
        const thread = root && typeof root === "object" ? (root as { threadId?: unknown }).threadId : undefined;
        owners = typeof thread !== "string" || !thread || thread === T;
      } catch { owners = true; }
    }
    open.push({ window, cap, from, owners });
  }
  if (!open.length) return;
  /** The read rule on known lines: one at or after the window's since whose turn began before its cap (an owner line: only for a window
   * that reaches owner ancestry). */
  const inside = (span: Span, w: { cap: number; from: number; owners: boolean }) => span.rows.some(line => line.lsn >= w.from && (line.turn === null ? w.owners : line.turn < w.cap));
  const run = read(range.from);
  if (run.whole) {
    // the whole run is known (the narrow case): every window is judged from the one read; a window over no stored line of it holds
    for (const w of open) if (!run.rows.some(line => line.lsn >= w.from) || inside(run, w)) addRows(out, [w.window], false);
    return;
  }
  if (!indexed) {
    // A failed pre-listen build never forces a history scan in a turn: the bounded position read per distinct start, overflow holds.
    for (const w of open) { const span = linesFrom(w.from); if (!span.rows.length || !span.whole || inside(span, w)) addRows(out, [w.window], false); }
    return;
  }
  // a run of more than 256 lines: the windows are read aggregated (MEMAUDIT F4). Three reads answer all of them when the generated
  // lines begun before the latest cap number at most 256; only past that does a window pay a read of its own, as each did before.
  // Seek by turn before reading positions; no position predicate may precede LIMIT on the turn index, because it could skip
  // arbitrarily many old turns.
  const turnFirst = (cap: number): Span => {
    const rows = st(tx, `SELECT l.lsn,l.turn_lsn FROM memory_line_lineage l INDEXED BY memory_line_lineage_turn
      WHERE l.thread_no=? AND l.turn_lsn IS NOT NULL AND l.turn_lsn<? LIMIT 257`).all(no, cap).map(row => ({ lsn: Number(row.lsn), turn: Number(row.turn_lsn) }));
    return { rows, whole: rows.length <= 256 };
  };
  // the last stored line of the run, and its last owner line: a window holds over no stored line, or (owner ancestry) over an owner line
  const last = st(tx, "SELECT l.lsn FROM memory_line_lineage l WHERE l.thread_no=? AND l.lsn>=? AND l.lsn<=? ORDER BY l.lsn DESC LIMIT 1").get(no, range.from, to)?.lsn;
  const lastOwner = open.some(w => w.owners) ? st(tx, `SELECT l.lsn FROM memory_line_lineage l INDEXED BY memory_line_lineage_turn
    WHERE l.thread_no=? AND l.turn_lsn IS NULL AND l.lsn>=? AND l.lsn<=? ORDER BY l.lsn DESC LIMIT 1`).get(no, range.from, to)?.lsn : undefined;
  // (a loop: a spread over a queue of 100,000 windows passes the engine's argument limit)
  let latest = Number.NEGATIVE_INFINITY;
  for (const w of open) if (w.cap > latest) latest = w.cap;
  const all = turnFirst(latest);
  const byCap = new Map<number, Span>();
  for (const w of open) {
    let held = last === undefined || last === null || Number(last) < w.from
      || (w.owners && lastOwner !== undefined && lastOwner !== null && Number(lastOwner) >= w.from);
    if (!held) {
      let span = all;
      if (!all.whole) { span = byCap.get(w.cap) ?? turnFirst(w.cap); byCap.set(w.cap, span); }
      // Overflow holds conservatively.
      held = !span.whole || span.rows.some(line => line.lsn >= w.from && line.lsn <= to && line.turn !== null && line.turn < w.cap);
    }
    if (held) addRows(out, [w.window], false);
  }
}
/** The revokes that deny or hold one memory or receipt ref. */
function refRevokes(tx: DatabaseSync, ref: LineageRef, out: Found, edge = false): void {
  switch (ref.kind) {
    case "memory": {
      const m = ref.ref;
      addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_object WHERE kind=? AND id=? AND version IN (0,?)").all(m.kind, m.id, m.version ?? 0) as Array<Record<string, unknown>>, true);
      // 1.0.23 deny rule (deny-rule.ts): the marks the marker no longer writes are the parent's all the same, under the same revoke ids. A
      // source rests on the line rows and range rows that deny its anchor line; a record version on those of its evidence sources (and
      // their own rows). An unversioned record ref reads whole-record rows only, as above: the rule's rows are per version.
      if (m.kind === "source") addRows(out, st(tx, anchorRevokesSql("?1", false)).all(m.id) as Array<Record<string, unknown>>, true);
      else if (m.kind === "record" && (m.version ?? 0) > 0) addRows(out, st(tx, evidenceRevokesSql("?1", "?2", false)).all(m.id, m.version!) as Array<Record<string, unknown>>, true);
      const created = m.kind === "record" ? recordCreated(tx, m.id, m.version) : 0;
      const bound = created > FIRST_LSN ? created : Number.MAX_SAFE_INTEGER;
      if (edge && m.scopeId !== undefined) {
        // a late child of a parent with a known scope (READER-PRIVACY-104 R3 a, b): any pending row on the parent's own scope, whatever its
        // since (a flow edge into that scope can be stamped after the parent's own creation, authority.ts evidence added at activation or
        // after an inherit slot, and the walk still reaches the parent: the child is held until that job's tidy, as the base's `*` held it),
        // and the `*` window only of a job this build did not certify. NULL-safe: a `*` row with no job, a root with no key, a NULL value
        // and a bulk all keep today's inheritance (`IS 1` is never NULL); only a certified single job stops handing its `*` on.
        addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_pending_scope WHERE scope_id=?").all(m.scopeId) as Array<Record<string, unknown>>, false);
        addRows(out, st(tx, "SELECT p.revoke_id FROM memory_deny_pending_scope p LEFT JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id WHERE p.scope_id=? AND p.since_lsn<=? AND NOT (j.kind IS NOT NULL AND j.kind<>'bulk' AND json_extract(j.root,'$.seeded') IS 1)").all(PENDING_ALL_SCOPES, bound) as Array<Record<string, unknown>>, false);
        return;
      }
      addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_pending_scope WHERE scope_id IN (?,?) AND since_lsn<=?").all(m.scopeId ?? PENDING_ALL_SCOPES, PENDING_ALL_SCOPES, bound) as Array<Record<string, unknown>>, false);
      return;
    }
    case "receipt": {
      for (const scopeId of ref.scopeIds.slice(0, 64)) addRows(out, st(tx, "SELECT revoke_id FROM memory_deny_pending_scope WHERE scope_id IN (?,?) AND since_lsn<=?").all(scopeId, PENDING_ALL_SCOPES, ref.lsn) as Array<Record<string, unknown>>, false);
      return;
    }
    default: return; // lines and prefixes come as ranges
  }
}
/** The child as the frontier node a denying revoke walks next. */
function childNode(child: InheritChild): FrontierNode | null {
  switch (child.kind) {
    case "line": return { kind: "line", threadId: child.threadId, lsn: child.lsn };
    case "turn": return { kind: "range", threadId: child.threadId, fromLsn: child.lsn };
    case "session": return { kind: "session", session: child.session };
    case "record": return child.ref.kind === "record" ? { kind: "record", id: child.ref.id, version: child.ref.version ?? 0 } : child.ref.kind === "source" ? { kind: "source", id: child.ref.id } : null;
  }
}
/** The pending node that holds the child while a revoke it rests on is in flight (a scopeless object reads "checking" under any pending row). */
function childPending(child: InheritChild): [string, number] | null {
  switch (child.kind) {
    case "line": case "turn": return [child.threadId, child.lsn];
    case "session": return [child.session.threadId, child.lsn];
    case "record": return child.ref.scopeId ? [scopeFlowNode(child.ref.scopeId), child.lsn] : null;
  }
}
/** The child's mark under revoke R and its node in R's frontier (the writers' inherit, and the late rescan). */
function markChild(tx: DatabaseSync, R: number, child: InheritChild, node: FrontierNode | null): void {
  if (child.kind === "turn") { const line = child.line ?? child.holdFrom; if (line !== undefined) writeLine(tx, R, child.threadId, line, "inherit"); }
  else if (child.kind === "line") writeLine(tx, R, child.threadId, child.lsn, "inherit");
  if (node) enqueueNode(tx, R, node);
  else if (child.kind === "record") {
    writeMemory(tx, R, child.ref.kind, child.ref.id, child.ref.version ?? 0); // a lesson, a claim, a Murage object: the mark is the whole of it
    if (CONSUMED_REF_KINDS.has(child.ref.kind)) enqueueNode(tx, R, { kind: "object", objectKind: child.ref.kind, id: child.ref.id }); // and its readers
  }
}
interface LateNote { c: InheritChild; f?: number; r: readonly LineageRef[]; g: readonly CarryRange[]; e: boolean }
/** D3: what a late child's lookup needs, ONE row per write however many revokes hold the child (LATE_REVOKE,
 * `late:<head lsn>:<count>:<hash>:<json>`, in write order). q1023-leftout (real copy fe46050e8c, 4474 revokes in flight): a row of its own under every revoke that held the child
 * was one b-tree leaf per revoke in the writer's transaction, 5-23 MiB for each appended line and the same again for the log copy
 * (78-110 MiB written in a turn minute). Each job reads this one list at its hold step instead (rescanLateChildren, its own cursor). */
function lateNote(tx: DatabaseSync, child: InheritChild, from: number | undefined, refs: readonly LineageRef[], ranges: readonly CarryRange[], edge: boolean): void {
  const note: LateNote = { c: child, ...(from !== undefined ? { f: from } : {}), r: refs, g: ranges, e: edge };
  const text = JSON.stringify(note);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 32);
  // write order, never backwards (a job's cursor is a key): the store's lsn head now (a patched line's own lsn is older than notes already
  // read), then a count under that head; the head outlives the notes, so a key is never reused after they are removed
  const head = `${LATE_PREFIX}${String(Math.max(0, Number(st(tx, "SELECT next FROM memory_lsn WHERE id=1").get()?.next ?? 0))).padStart(16, "0")}:`;
  const last = st(tx, "SELECT thread_id FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>=? AND thread_id<? ORDER BY thread_id DESC LIMIT 1").get(LATE_REVOKE, head, `${head.slice(0, -1)};`)?.thread_id;
  const seq = typeof last === "string" ? Number(last.slice(head.length, head.length + 8)) + 1 : 1;
  st(tx, "INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)").run(LATE_REVOKE, `${head}${String(seq).padStart(8, "0")}:${hash}:${text}`, child.lsn);
}
/** Whether another revoke is still in flight (its walk may yet deny a noted child's parent, so the notes stay for it). */
const otherRevokeInFlight = (tx: DatabaseSync, R: number): boolean => Boolean(st(tx, "SELECT 1 AS x FROM memory_revoke_jobs WHERE state IN ('active','seeding') AND revoke_id<>? LIMIT 1").get(R));
/** D3 late-child rescan, run by the background job at its hold step with every mark of its walk written (revoke-marker.ts advance): up to
 * `limit` noted children past the job's cursor `after` are looked up again exactly as their writer looked (rangeRevokes, refRevokes). One
 * whose parent R now denies takes its mark and enters R's frontier; the others were rightly shown under R. The notes are shared by every
 * revoke in flight, so a read removes nothing: the job keeps its place (`after`, the last note read) in its cursor. Returns the rows spent. */
function rescanLateChildren(tx: DatabaseSync, R: number, limit: number, after: string, stop?: () => boolean): { spent: number; after: string } {
  const rows = st(tx, "SELECT thread_id FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>? AND thread_id>=? AND thread_id<? ORDER BY thread_id LIMIT ?").all(LATE_REVOKE, after, LATE_PREFIX, "late;", Math.max(1, limit));
  // the last revoke in flight removes each note as it reads it (nobody else will), and its place starts over below
  const alone = !otherRevokeInFlight(tx, R);
  let spent = 0, read = 0, wrote = false;
  for (const row of rows) {
    // q1026-revokestorm M06 F1: a note's lookups are many small reads, and a page of them ran 12-56 ms past the slice's deadline on the owner's
    // copy (seat r26 ev/f1-gaps.txt): the step ends at the deadline after its first note, its place kept in `after` (slice size, never a pace)
    if (read > 0 && stop?.()) break;
    read++; spent++;
    const key = String(row.thread_id), body = /^late:(?:\d{16}:\d{8}:)?[0-9a-f]{32}:([\s\S]*)$/.exec(key)?.[1];
    // a note that cannot be read cannot be judged: the job stays (never skipped silently, as an unreadable frontier node is not)
    if (body === undefined) throw new Error("MEMORY_REVOKE_LATE_NOTE_MISSING");
    let note: LateNote;
    try { note = JSON.parse(body) as LateNote; } catch { throw new Error("MEMORY_REVOKE_LATE_NOTE_UNREADABLE"); }
    const found: Found = new Map();
    for (const range of note.g) rangeRevokes(tx, range, found);
    for (const ref of note.r) refRevokes(tx, ref, found, note.e);
    spent += note.g.length + note.r.length;
    let denied = false;
    for (const [X, d] of found) if (d && (X > 0 ? resolveRevoke(tx, X) : X) === R) { denied = true; break; }
    if (denied) {
      const child = note.c;
      const node: FrontierNode | null = note.f !== undefined && child.kind === "line" ? { kind: "line", threadId: child.threadId, lsn: child.lsn, from: note.f } : childNode(child);
      markChild(tx, R, child, node);
      wrote = true;
    }
    LATE_RESCAN.judged++;
    if (alone) st(tx, "DELETE FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").run(LATE_REVOKE, key);
    after = key;
  }
  if (alone) {
    // a short page (every note past its place read, or the step ended at the deadline): what lies at or before its place was read (now, or by
    // this revoke while others were in flight) and goes, a
    // page a step. Its place then starts over: a note written after a removal may take a removed note's key again (the count under an lsn
    // head restarts), and a place kept past that key would remove it unread (Opus self-review of cbd526caf8). A note is never removed
    // while another revoke is in flight, so no other job's place is ever ahead of a later write.
    if (rows.length < Math.max(1, limit)) spent += Number(st(tx, "DELETE FROM memory_revoke_reached WHERE revoke_id=?1 AND thread_id IN (SELECT thread_id FROM memory_revoke_reached WHERE revoke_id=?1 AND thread_id>=?3 AND thread_id<=?5 AND thread_id<?4 LIMIT ?2)").run(LATE_REVOKE, Math.max(1, limit), LATE_PREFIX, "late;", after).changes);
    after = "";
  }
  if (wrote) bumpDenyGeneration(tx);
  return { spent, after };
}
setLateRescan(rescanLateChildren);
/** Inheritance at write, called by the writers in the writer's transaction (DESIGN-WRITETIME 2.3): when a carried parent is denied, the
 * child enters that revoke's frontier (a finished revoke is reopened); when it is denied or pending, the child is held pending, so it reads
 * "checking" until the revoke's last mark. A parent under a coalesced range (revoke -1, no job) makes the child the root of a new revoke.
 * O(ranges + refs), flat in history. */
/** `reapplied` (WARM C-R3 SLOT IDEMPOTENCE, from carryOnto): every edge of this write was already present, so it is not newly recorded
 * exposure: covering rows keep their slots and a Writer 3 hold is not re-raised as late. Marks and reopen run as before. */
export function inheritMarks(tx: DatabaseSync, child: InheritChild, refs: readonly LineageRef[], ranges: readonly CarryRange[] = [], edge = false, reapplied = false): void {
  withWriteSlot(tx, () => withReapplied(tx, reapplied, () => inheritMarksIn(tx, child, refs, ranges, edge, reapplied)));
}
function inheritMarksIn(tx: DatabaseSync, child: InheritChild, refs: readonly LineageRef[], ranges: readonly CarryRange[], edge: boolean, reapplied: boolean): void {
  if ((!refs.length && !ranges.length) || !hasWritetime(tx)) return;
  const found: Found = new Map();
  for (const range of ranges) rangeRevokes(tx, range, found);
  for (const ref of refs) refRevokes(tx, ref, found, edge);
  // a late child of any parent (a memory object through refs, a stored line through ranges) under an active single forget this build did
  // not certify and whose gate has passed (READER-PRIVACY-104 R3 c): its `*` windows are gone and its closure may miss the backward stage
  // (a 1.0.3 commit in flight across the upgrade, one already past its gate, one made after a downgrade, an over-cap forget), so the
  // child is held under it as a pending job until that job's tidy, the hold its `*` gave it before the gate. Active jobs only.
  if (edge) addRows(found, st(tx, "SELECT revoke_id FROM memory_revoke_jobs WHERE state='active' AND kind='memory' AND phase IN ('mark','hold') AND json_extract(root,'$.cause')='forget' AND json_extract(root,'$.ref.kind')='record' AND json_extract(root,'$.seeded') IS NOT 1").all() as Array<Record<string, unknown>>, false);
  if (!found.size) return;
  // a revoke folded into a fold bulk is that bulk now (1.0.3 REVOKE-FOLD-DESIGN F1.6): every found id is resolved, one seek each, and the
  // map merged by destination (denied = OR), so a child under marks of several folded ids is enqueued and held once
  const byDest: Found = new Map();
  for (const [R, denied] of found) { const to = R > 0 ? resolveRevoke(tx, R) : R; byDest.set(to, denied || (byDest.get(to) ?? false)); }
  // a fresh inherit job's started_lsn (the cap of its walk) is a slot of its own, taken here after the child's lsn: a prompt built after
  // this write has a head at or above it, so it is not taken for one that held the child (the same-head shape commitRevoke closes)
  let started: number | undefined;
  const startedLsn = () => started ??= writeSlot(tx); // WARM C-R1: the same slot the pending rows of this write carry
  // a line given refs after it was written: its hold and walk start at the inherit slot (a prompt built before this write held none of
  // them), so a routine card or notice patched now never holds an earlier prompt's prefix (1.0.3 lifecycle card)
  const from = child.kind === "line" && child.fromNow ? startedLsn() : undefined;
  const node: FrontierNode | null = from !== undefined && child.kind === "line" ? { kind: "line", threadId: child.threadId, lsn: child.lsn, from } : childNode(child);
  const pendingAt = childPending(child);
  // a session or turn child is written at the head its prompt was built on (writeSessionLineage at session.started, a turn's carry at its
  // turn lsn): held there, the hold sat at the prompt's own head and the send fence refused the turn's own prompt (the late-handback engines,
  // 1.0.2 Keep all P0). Its hold takes the inherit slot instead, above every prompt already built: those read it shown (they could not hold
  // what was carried after them) and any prompt built later reads it checking. The walk still starts at the child (node), so nothing the
  // child holds is left unmarked. A turn carried by a newly written line holds from that line (above the head, and the line itself is held);
  // a line keeps its own lsn (fresh at write) unless it was patched (fromNow).
  const fresh = child.kind === "session" ? startedLsn() : child.kind === "turn" ? (child.holdFrom !== undefined && child.holdFrom > child.lsn ? child.holdFrom : startedLsn()) : from;
  const hold: [string, number] | null = fresh !== undefined && pendingAt ? [pendingAt[0], fresh] : pendingAt;
  // WARM C-R7 (a) Writer 3: an EXISTING line given refs in place (no quotedNow) is held at its OLD lsn by a late-attach row whose slot is the
  // inherit slot W, so a session born in (L, W) that may hold L's words reads late-attach until a durable denial exists. Only on newly
  // recorded exposure (C-R3): a duplicate write of the unchanged child takes no new W.
  // Only where the late flag changes protection (since <= the job's cap < W, design C-R7 "WHY (1)"): a hold past the cap already reads its
  // written slot, and a fresh inherit job's cap IS W. Never on the running turn's own output line (lineage-write.ts: `existing` is set only
  // for a line no running turn owns), so a streamed patch of the owner's reply never turns its own session late mid-turn (FABLE-DESIGN
  // question in QUESTIONS.md: the running-turn half is (b')(4), a consumer lane).
  const holdCarry = (R: number): PendingCarry | undefined => {
    if (child.kind !== "line" || child.existing !== true || child.fromNow || reapplied || !hold) return undefined;
    const cap = st(tx, "SELECT started_lsn FROM memory_revoke_jobs WHERE revoke_id=?").get(R)?.started_lsn;
    if (cap === undefined || cap === null || hold[1] > Number(cap)) return undefined;
    const W = startedLsn();
    return W > Number(cap) ? { slot: W, late: true, origin: W } : undefined;
  };
  // the carried line itself takes its deny row at its write (DELETION-DRAIN-V2 2.3, the proven hole): a turn's output written after the
  // denying job's cap, or a line child, was enqueued with no row and read "shown" once the job's walk skipped the node (its thread entered
  // lower) or capped the turn's range below the output. The row denies exactly the line (nothing positional, so a member's turn begun
  // between the turn's head and this output is untouched) and reads withheld from here on, whichever marker pops the node and however the
  // job row ends (active, done, pruned). The node and the hold are enqueued as before.
  // MEMAUDIT F4: deny_generation moves only when this write changed what a reader can see (a mark, a frontier node, a job row, a new or
  // earlier hold). A carry that found windows and wrote nothing (the child already held, the window's job finished or being undone)
  // used to bump it all the same, which sent every other turn's send fence off its unchanged path to look the same facts up again.
  let wrote = false;
  // V3: the inherit jobs this write made (closed inline below); queued: something is left for the runner
  const made: number[] = [];
  let queued = false;
  const mark = (R: number) => {
    wrote = true;
    markChild(tx, R, child, node);
    if (child.kind === "line") {
      // WARM C-R7 (a'): a Writer 3 attach under a PROVEN denial writes the line's range row at once with until = the inherit slot W, in the
      // same transaction as the hold: durable from the write, so the walk (rangeNode keeps a stored row's until as its cap) marks the sessions
      // born in (cap, W) and a later line of the thread whose turn began before W reads withheld, whatever tidy does to the pending row.
      // A row already there is raised to max(until, W) with its reason kept (withholds more, never less).
      const carry = holdCarry(R);
      if (carry) {
        if (!raiseRange(tx, R, child.threadId, child.lsn, carry.slot!)) writeRange(tx, R, child.threadId, child.lsn, carry.slot!, "inherit");
      }
    }
  };
  // D3: the child is noted once (lateNote, one row) when an in-flight revoke only holds a parent of it so far
  let late = false;
  for (const [R, denied] of byDest) {
    // a late edge's child (inheritEdge) under a revoke that has finished (its job row gone or done, or the coalesced audience row) takes the
    // mark at its write and nothing else: a just-written child has no consumers, so there is nothing to walk and nothing to hold. Reopening
    // the revoke, or opening a fresh inherit job with a new walk cap, re-walked the whole store from every memory-idle consolidation
    // (1.0.3 drain reopen)
    if (edge && denied && child.kind === "record" && R !== -1) {
      const job = R === AUDIENCE_COALESCED ? undefined : st(tx, "SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R);
      if (R === AUDIENCE_COALESCED || !job || job.state === "done") {
        // (F4: a mark already there changes nothing a reader sees, so the generation stays)
        const before = totalChanges(tx);
        writeMemory(tx, R, child.ref.kind, child.ref.id, child.ref.version ?? 0);
        if (totalChanges(tx) > before) wrote = true;
        continue;
      }
    }
    if (R === -1 || R === AUDIENCE_COALESCED) {
      // V3b: a child written in the transaction that already made this parent's inherit job joins it (its node, its mark and its hold
      // under that job, at that job's cap); a job closed inline meanwhile is reopened, as a finished revoke is below
      const key = shareKey(child, R, ranges);
      let fresh = sharedJob(tx, key, R === AUDIENCE_COALESCED);
      if (fresh !== undefined) st(tx, "UPDATE memory_revoke_jobs SET phase='mark',cursor='',state='active' WHERE revoke_id=? AND (state='done' OR phase IN ('hold','tidy'))").run(fresh);
      else {
        fresh = Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
        st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'inherit',?,?,?,'mark','','active')").run(fresh, JSON.stringify({ kind: "inherit", cause: "inherit" }), child.lsn, startedLsn());
        if (R === AUDIENCE_COALESCED) st(tx, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(fresh);
        shareJob(tx, key, fresh, startedLsn());
      }
      mark(fresh);
      if (hold) markPending(tx, fresh, hold[0], hold[1], holdCarry(fresh));
      made.push(fresh);
      continue; // (a job row and its mark: written)
    }
    const job = st(tx, "SELECT state,phase,kind FROM memory_revoke_jobs WHERE revoke_id=?").get(R);
    if (job && (job.state === "undoing" || job.state === "undone")) continue;
    if (denied) {
      if (!job) { st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'inherit',?,?,?,'mark','','active')").run(R, JSON.stringify({ kind: "inherit", cause: "inherit" }), child.lsn, startedLsn()); made.push(R); }
      else if (job.state === "done" || job.phase === "hold" || job.phase === "tidy") {
        st(tx, "UPDATE memory_revoke_jobs SET phase='mark',cursor='',state='active' WHERE revoke_id=?").run(R);
        // V3: a finished inherit job reopened for this child holds this write's rows only (its frontier, visits and windows went at its
        // tidy), as one made here does: it closes here too. A job of any other kind, or one still queued, stays the runner's.
        if (job.state === "done" && job.kind === "inherit") made.push(R);
      }
      mark(R);
    } else if (!job || job.state === "done") continue; // pending rows of a finished revoke are already gone: nothing holds the parent
    // D3: the parent is only held so far (its mark, if the walk finds one, is not written yet): the job looks this child up again at its hold
    // step, once its marks are in (a job at its hold or tidy with an empty frontier has written them all: nothing to note)
    else if ((job.state === "active" || job.state === "seeding") && job.phase !== "tidy" && R > 0) {
      if (!late) { lateNote(tx, child, from, refs, ranges, edge); late = true; }
    }
    // merge rel/1023-next: a raised slot (written_lsn / late_attach) changes what readers see, so it bumps the generation as a new row does
    if (hold) { const write = markPendingRow(tx, R, hold[0], hold[1], holdCarry(R)); if (write.positional || write.slotRaised) wrote = true; }
    if (!made.includes(R)) queued = true;
  }
  if (!wrote) return;
  bumpDenyGeneration(tx);
  // V3: each inherit job made here closes now, after every mark and hold of this write is in (the marker's own steps and tidy)
  for (const R of made) if (!closeInherit(tx, R)) queued = true;
  if (queued) wakeIfStarted();
}

/** A late edge's parent: a memory object, or a stored line (a capture's message). */
export type EdgeParent = MemoryRef | { readonly threadId: string; readonly messageId: string };
const scopeOf = (tx: DatabaseSync, ref: MemoryRef): string | undefined => {
  if (ref.scopeId) return ref.scopeId;
  const row = ref.kind === "source" ? st(tx, "SELECT scope_id FROM memory_sources WHERE id=?").get(ref.id)
    : ref.kind === "record" ? (ref.version && ref.version > 0 ? st(tx, "SELECT scope_id FROM memory_records WHERE id=? AND version=?").get(ref.id, ref.version)
      : st(tx, "SELECT scope_id FROM memory_records WHERE id=? LIMIT 1").get(ref.id)) : undefined;
  return typeof row?.scope_id === "string" ? row.scope_id : undefined;
};
/** Late cap-free fan-out inherits at write (DRAIN-104 2.11): a memory object written by a background job or an owner action with an edge
 * the walk follows (evidence, a derivation, a capture, a copy) inherits its parent's marks in the writer's transaction, as lines, turns,
 * sessions and records written in a turn do (lineage-write.ts carryOnto). So a source captured from a denied line, a record extracted or
 * derived from a denied object, or a copy of a denied source, written after a walk passed, is marked under the denying revoke (or held
 * pending while it is in flight) at its own lsn: the record's created lsn, a source's current lsn. A line with no lineage row is UNKNOWN_LSN,
 * which every revoke of its thread matches (fail closed). O(parents) seeks. Call once per inserted edge, after the child row is written. */
export function inheritEdge(tx: DatabaseSync, child: MemoryRef, parent: EdgeParent): void {
  if (!hasWritetime(tx)) return;
  const scopeId = scopeOf(tx, child);
  const ref: MemoryRef = scopeId ? { ...child, scopeId } : child;
  const lsn = child.kind === "record" ? recordCreated(tx, child.id, child.version) : currentLsn(tx);
  if ("threadId" in parent) {
    const line = lineOf(tx, parent.threadId, parent.messageId);
    const at = line ? Number(line.lsn) : UNKNOWN_LSN;
    inheritMarks(tx, { kind: "record", ref, lsn }, [], [{ threadId: parent.threadId, from: at, to: at }], true);
    return;
  }
  const parentScope = scopeOf(tx, parent);
  inheritMarks(tx, { kind: "record", ref, lsn }, [{ kind: "memory", ref: parentScope ? { ...parent, scopeId: parentScope } : parent }], [], true);
}
/** inheritEdge for every evidence source and derivation parent of one record version (the copy sites: INSERT ... SELECT of a version's edges). */
export function inheritEdges(tx: DatabaseSync, child: { id: string; version: number }): void {
  if (!hasWritetime(tx)) return;
  const ref: MemoryRef = { kind: "record", id: child.id, version: child.version };
  for (const row of st(tx, "SELECT DISTINCT source_id AS s FROM memory_evidence WHERE record_id=? AND record_version=?").all(child.id, child.version)) inheritEdge(tx, ref, { kind: "source", id: String(row.s) });
  for (const row of st(tx, "SELECT parent_id AS p,parent_version AS v FROM memory_derivations WHERE child_id=? AND child_version=?").all(child.id, child.version)) inheritEdge(tx, ref, { kind: "record", id: String(row.p), version: Number(row.v) });
}

/** Rows opening and activating a bulk writes (its job and audience rows, the generation). */
const BULK_OPEN_COST = 8;
/** Rows committing a receipt root writes before its hold: the commit slot, the job's root, the frontier node, pending and seed rows, the
 * generation and the flip row's delete. */
const RECEIPT_ROOT_COST = 16;
/** The rows committing one receipt root writes (revoke-marker.ts write budget, M3), never fewer: RECEIPT_ROOT_COST, one consumer edge per
 * distinct item it hangs on (receiptHoldPlan), and one intern row per thread holdRevokedReceipt takes a number for that has none yet (the
 * receipt's own thread, and each item's carry thread). */
export function receiptCommitCost(db: DatabaseSync, bundleId: string): number {
  const start = receiptStart(db, bundleId);
  const plan = start ? receiptHoldPlan(db, bundleId, start.threadId) : null;
  if (!start || !plan) return RECEIPT_ROOT_COST;
  const threads = new Set<string>([start.threadId]);
  for (const item of plan) threads.add(objectCarryThread(item));
  let interns = 0;
  for (const thread of threads) if (threadNo(db, thread) === null) interns++;
  return RECEIPT_ROOT_COST + (threads.size - 1) + interns;
}
/** The cost of the oldest queued flip with its bulk's opening (0: none waits): revoke-budget.ts admits a slice only with room for it. */
function headFlipCommitCost(db: DatabaseSync): number {
  // the same query as drainReceiptFlips (receipt-outputs.ts), so the head is the flip a drain commits first
  const head = st(db, "SELECT thread_no,first_lsn,bundle_id FROM memory_receipt_flips LIMIT 1").get();
  return head ? receiptCommitCost(db, String(head.bundle_id)) + BULK_OPEN_COST : 0;
}
/** One drain of the receipt flips (1.0.3 revoke storm, M5): ONE NEW audience bulk revoke for the flips it drains, every flip a root of it
 * with its own window and seeds (commitRevoke({ into }): each root keeps its own since and its own cap slot, never a minimum of the others),
 * activated with all of its roots in this transaction, before any marking starts. Nothing is admitted into a bulk that is already marking: a
 * later drain opens its own. A receipt flipped again while a drain's bulk walks is a root of a later bulk, whose marks are its own (dedupe
 * is within one revoke id only, revoke-marker.ts). The policy watermark is not this drain's: the action that flipped the receipts wrote it
 * at its own scope (revocation.ts revokeAllDisclosures), and the consumer edges are written per receipt as before (holdRevokedReceipt).
 * Returns how many flips it committed. */
export function drainFlipsIntoBulk(db: DatabaseSync, limit: number, fits: (cost: number, first: boolean) => boolean = () => true): number {
  let bulk = 0;
  const done = drainReceiptFlips(db, bundleId => {
    if (!bulk) bulk = openBulkRevoke(db, "receipt-revoked", true);
    commitRevoke(db, { kind: "receipt", bundleId, cause: "receipt-revoked" }, { inline: false, ...(bulk > 0 ? { into: bulk } : {}) });
  }, limit, (bundleId, first) => fits(receiptCommitCost(db, bundleId) + (first ? BULK_OPEN_COST : 0), first));
  if (bulk > 0) activateBulkRevoke(db, bulk);
  return done;
}
// receipts turned 'revoked' by any path are committed as roots of one audience bulk per drain by the marker (receipt-outputs.ts, the v10 flip trigger)
setFlipDrain(drainFlipsIntoBulk, headFlipCommitCost);
