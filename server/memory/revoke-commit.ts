// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Write-time privacy: the revoke commit and inheritance at write (DESIGN-WRITETIME 2.3, 2.8, 3). S3 owns this file, with
// memory-revocation.ts (the runner) and revoke-marker.ts (the marker's phases).
//
// A commit is one owner action, inside the caller's transaction, O(targets): the direct marks it can name (deny_line and deny_range for
// a named line, deny_memory for a forgotten object, deny_session, the thread or scope deny), the watermark keys, a memory_revoke_jobs row
// written 'done', and deny_generation += 1 (DESIGN-REVOKE-SIMPLE-1026: no frontier node, pending window or flow seed; nothing walks it).
// Only an open bulk (a U2 seed) holds a '*' window, until its activation; a fold bulk is still walked as before.
import { anchorRevokesSql, evidenceRevokesSql, KEPT_LINE, recordImpliedSql, sourceImpliedSql } from "./deny-rule.ts";
import type { DatabaseSync } from "node:sqlite";
import { LINEAGE_TURN } from "./schema.ts";
import { revocationIndexReady } from "./revocation.ts";
import { optionalIndexReady } from "./optional-index.ts";
import { currentLsn, takeCommitLsn } from "./lineage-write.ts";
import { AUDIENCE_COALESCED, CONSUMED_REF_KINDS, decodeNode, FIRST_LSN, objectCarryThread, PENDING_ALL_THREADS, scopeFlowNode, UNKNOWN_LSN, type FrontierNode, type LineageRef, type MemoryRef, type RevokeRoot, type SessionKey } from "./lineage-types.ts";
import { threadNo } from "./thread-no.ts";
import { rowToMessage } from "../transcript-seq.ts";
import { drainReceiptFlips, receiptStart } from "./receipt-outputs.ts";
import { COALESCED_AUDIENCE, DELETED_CHAT_REPLY } from "./deleted-chat-reply.ts";
import { BOUNDED_RANGE, noteRevokeJobRowsGoing, bumpDenyGeneration, enqueueNode, foldRefusesUndo, LATE_PREFIX, LATE_RESCAN, LATE_REVOKE, setLateRescan, hasWritetime, lineOf, markPending, withReapplied, withWriteSlot, seedWriteSlot, PENDING_ALL_SCOPES, resolveRevoke, setFlipDrain, st, writeLine, writeMemory, writeRange, writeSession } from "./revoke-marker.ts";
import { wakeIfStarted } from "./memory-revocation.ts";
import { revokeFlipCutoffRows } from "./revoke-budget.ts";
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
  /** A receipt root notes its chat's first line here instead of seeking its copies (drainFlipsIntoBulk): the page seeks each chat's copies
   * once, from its lowest first line (MAIN-RULING :21877 (3): one scan per chat per page, the same rows, not one per receipt). */
  readonly copies?: Map<string, number>;
}

/** The U2 seed's bulk revoke (DESIGN-WRITETIME, U2: "every existing deny fact is a root of one bulk revoke"): one job, its roots added by
 * commitRevoke({ into }) over many slices, held 'seeding' (readers hold its window "checking" through its pending rows) until
 * activateBulkRevoke in the transaction that drains U2. `audience`: its marks bind audience readers only (memory_revoke_audience). */
export function openBulkRevoke(tx: DatabaseSync, cause: string, audience: boolean): number {
  if (!hasWritetime(tx)) return 0;
  const now = takeCommitLsn(tx); // the bulk revoke's own slot: its cap (commitRevoke)
  const R = Number(st(tx, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'flow','','seeding')").run(R, JSON.stringify({ kind: "bulk", cause }), now, now);
  if (audience) st(tx, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  return R;
}
/** The bulk revoke's roots are all in: every root wrote its rows at its commit, so the bulk ends 'done' and its window goes (a fold bulk is
 * the exception: it is walked as before). Its cap (started_lsn) moves to a slot of its own taken now, above every root's commit slot. A flip
 * drain opens, fills and activates its bulk in one transaction (drainFlipsIntoBulk), so no prompt is built in between. */
export function activateBulkRevoke(tx: DatabaseSync, revokeId: number): void {
  if (!(revokeId > 0) || !hasWritetime(tx)) return;
  // MEMORY V2 V15 (F4): the generation moves only when this call changed what a reader can see. A job that is not seeding (already
  // activated, finished, or gone) is left as it is: no row is written, so no held fence is made to walk again.
  if (st(tx, "SELECT 1 AS x FROM memory_revoke_jobs WHERE revoke_id=? AND state='seeding'").get(revokeId)) {
    // A fold bulk (revoke-fold.ts, cause 'fold') carries an older build's unfinished jobs (frontier nodes, hold and late keys), and a bulk
    // still holding frontier rows was seeded by an older build whose receipt roots wrote no row (the open's settle drops them only after
    // writing those rows, settleOlderBuildRevokes): both owe work, so they are walked as before (fail closed, ASTRA 694c840928 High 1)
    if (st(tx, "SELECT 1 AS x FROM memory_revoke_jobs WHERE revoke_id=? AND json_extract(root,'$.cause')='fold'").get(revokeId) || st(tx, "SELECT 1 AS x FROM memory_revoke_frontier WHERE revoke_id=? LIMIT 1").get(revokeId)) {
      st(tx, "UPDATE memory_revoke_jobs SET state='active',started_lsn=? WHERE revoke_id=?").run(takeCommitLsn(tx), revokeId);
      bumpDenyGeneration(tx);
      wakeIfStarted();
      return;
    }
    // DESIGN-REVOKE-SIMPLE-1026 (RECEIPTS R-2, UPGRADE 6): every root wrote its rows at its commit, so the bulk ends here: 'done', its
    // seeding window gone, nothing walks it
    st(tx, "UPDATE memory_revoke_jobs SET state='done',phase='done',started_lsn=? WHERE revoke_id=?").run(takeCommitLsn(tx), revokeId);
    st(tx, "DELETE FROM memory_deny_pending WHERE revoke_id=?").run(revokeId);
    st(tx, "DELETE FROM memory_deny_pending_scope WHERE revoke_id=?").run(revokeId);
    bumpDenyGeneration(tx);
  }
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
/** P1 (DESIGN-REVOKE-SIMPLE-1026 :21, "a copy ... rests DIRECTLY by a stored key"): a mirrored copy (Message.copyOf: the live writer carries
 * its originals as line refs merged into one range carry per run of adjacent lines, lineage-write.ts resolveRefs; the backfill as points) of
 * a line this commit hides, the named line or one of the lines its range row hides (from `from` to `until`, the range's own bound), takes a
 * point row when any carry of it overlaps that span and names a hidden line among its originals (FABLE :21625: a copy of 2+ adjacent lines), so its delivery verdict and its own captured chunk go with the original as the replay
 * already does (replay-lineage.ts retiredExclusions); no walk follows the carry any more. A copy written later inherits at its write
 * (refRevokes). Only a child line whose copyOf names the original is a copy: the other point carries (root-set members) are derived
 * content, which S1 does not chase. A copy takes the full mark (never the kept-line one: a sibling keeps the original's source, not the copy's).
 * Cost: one range seek of the carry key (parent thread, to_lsn >= from) per hidden span, O(outgoing non-prefix line carries ending in or
 * after it; none end after the commit, so an unbounded span reads only its own), one JSON read each, plus one lineage seek per original of
 * a copy (at most COPY_ORIGINS); the rows written are P1 targets, one per copy. `only`: a commit that hides single lines of the span and
 * no range (writeDeletedChatReplies) names them; a copy of another line in between is not touched. */
function writeCopies(tx: DatabaseSync, R: number, threadId: string, from: number, until: number, reason: string, only?: ReadonlySet<number>, chats?: Map<string, CopyCarry[]>): void {
  // copies first: one row per overlapping line carry, read once; a prefix carry (from FIRST_LSN, a position no line has: a routine card, a
  // hand-off) is never a copy's, so it is skipped by the key. A copy is hidden when one of its originals (at most COPY_ORIGINS) sits in the span,
  // or the span's range hides it by its turn (deny-read.ts:418-420: a bounded forget's until is a turn + 1, a later reply of that turn sits past it)
  const done = new Set<string>();
  // a line past `until` whose turn began before it is under the range too: the carries are read up to the last such line (lines after until only)
  const lastLine = () => Math.max(until, Number(st(tx, "SELECT coalesce(max(lsn),0) AS m FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND lsn>? AND turn_lsn<?").get(threadId, until, until)!.m));
  let upper = chats ? undefined : lastLine(), carries = chats?.get(threadId);
  if (!carries) { carries = readCopyCarries(tx, threadId, chats ? FIRST_LSN : from, upper ?? Number.MAX_SAFE_INTEGER); chats?.set(threadId, carries); }
  for (const c of carries) {
    if (c.to < from || done.has(c.key)) continue;
    if (!c.originals.some(line => (!only || only.has(line.lsn)) && line.lsn >= from && (line.lsn <= until || (!!line.generated && Number(line.turn_lsn ?? 0) < until)))) continue;
    // a whole-chat read holds carries past the span too: the same bound as the range seek (asked only for a hidden copy's carry past `until`)
    if (c.from > until && c.from > (upper ??= lastLine())) continue;
    done.add(c.key);
    if (!only || !markedReply(tx, c.thread, c.lsn)) writeLine(tx, R, c.thread, c.lsn, reason);
  }
}
/** One line carry of a mirrored copy, with the lines its copyOf names (those that have a lineage row). */
type CopyCarry = { key: string; thread: string; lsn: number; from: number; to: number; originals: NonNullable<ReturnType<typeof lineOf>>[] };
/** The copy carries of a chat that end at or after `from` and begin at or before `upper`, in key order. The settle (settleIn) reads a chat's
 * once, whole, for all the spans it hides there: it writes no line, carry or message, so one read holds for the transaction. */
function readCopyCarries(tx: DatabaseSync, threadId: string, from: number, upper: number): CopyCarry[] {
  const out: CopyCarry[] = [];
  for (const c of st(tx, "SELECT n.thread_id AS t,c.child_ref AS l,c.from_lsn AS f,c.to_lsn AS e,m.json AS j FROM memory_lineage_carry c JOIN memory_thread_no n ON n.no=c.child_thread_no JOIN memory_line_lineage cl ON cl.thread_no=c.child_thread_no AND cl.lsn=CAST(c.child_ref AS INTEGER) JOIN messages m ON m.thread_id=n.thread_id AND m.id=cl.message_id WHERE c.parent_thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND c.to_lsn>=? AND c.from_lsn<=? AND c.from_lsn>? AND c.child_kind=0 AND c.child_thread_no<>0").all(threadId, from, upper, FIRST_LSN) as { t: string; l: string; f: number; e: number; j: string }[]) {
    let copy: { threadId?: unknown; messageIds?: unknown } | undefined;
    try { copy = (rowToMessage({ json: c.j }) as { copyOf?: { threadId?: unknown; messageIds?: unknown } }).copyOf; } catch { copy = undefined; }
    if (copy?.threadId !== threadId || !Array.isArray(copy.messageIds)) continue;
    const originals = copy.messageIds.flatMap(id => (typeof id === "string" && lineOf(tx, threadId, id)) || []);
    out.push({ key: `${c.t}\u0000${c.l}`, thread: c.t, lsn: Number(c.l), from: Number(c.f), to: Number(c.e), originals });
  }
  return out;
}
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
    if (mark) { writeLine(tx, mark.revokeId, thread, Number(line.lsn), lineOnly ? KEPT_LINE : mark.reason); writeCopies(tx, mark.revokeId, thread, Number(line.lsn), writeRange(tx, mark.revokeId, thread, Number(line.lsn), mark.until, mark.reason), mark.reason); }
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

/** MAIN-RULING :33101: an owner Forget of a source or record: a reply that cited it by its stored receipt (memory_disclosure_refs, still indexed at the
 * Forget's commit; a version > 0 names that version only, as the 1.0.25 walk's citing step did) goes with it for every reader, under this
 * content revoke: the receipt's session, its first output and the rest of that chat up to the commit, the rows a receipt root writes
 * (RECEIPTS R-1). One hop by stored key, in the request; nothing carried further is chased (S1). */
/** This Forget's two index reads once the refs are ready (v16): every receipt with output citing the id (live or revoked); every revoked receipt with a
 * MALFORMED_REF row of the kind (X'FF', schema.ts MALFORMED_REF, written out here: schema.ts loads this module through revocation.ts, so a
 * value imported from it is not initialised yet when this one loads first). Both reach their rows through the (kind, CAST(ref_id AS TEXT)) index (forget-refs-v16-1026.test.ts EQP). */
export const CITING_REFS_SQL = `SELECT x.bundle_id AS b,x.ref_version AS v,d.state FROM memory_disclosure_refs x
  CROSS JOIN memory_receipt_lines r ON r.bundle_id=x.bundle_id
  LEFT JOIN memory_disclosures d ON d.bundle_id=x.bundle_id WHERE x.kind=? AND CAST(x.ref_id AS TEXT)=?`;
export const CITING_MALFORMED_SQL = `SELECT x.bundle_id AS b FROM memory_disclosure_refs x JOIN memory_disclosures d ON d.bundle_id=x.bundle_id AND d.state='revoked' WHERE x.kind=? AND CAST(x.ref_id AS TEXT)=CAST(X'FF' AS TEXT) AND typeof(x.ref_id)='blob'`;
/** The revoked receipts that cite each of `ids` from their own cited lists, in one pass over them: any version; a list that cannot be read, or
 * an entry with no string id, counts as citing every one ("*"). For the time the refs index is being rebuilt after the v16 upgrade. */
type RevokedCiters = (id: string) => Iterable<string>;
function revokedCiters(tx: DatabaseSync, kind: "record" | "source", ids: readonly string[]): RevokedCiters {
  const list = kind === "record" ? "record_versions" : "source_versions", by = new Map<string, string[]>();
  for (const row of st(tx, `SELECT b,id FROM (SELECT d.bundle_id AS b,CASE WHEN j.type!='object' THEN NULL WHEN json_type(j.value,'$.id') IS NOT 'text' THEN NULL ELSE json_extract(j.value,'$.id') END AS id
    FROM memory_disclosures d CROSS JOIN json_each(CASE WHEN json_valid(d.${list}) THEN d.${list} ELSE '[0]' END) j WHERE d.state='revoked') WHERE id IS NULL OR id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))) {
    const key = row.id === null ? "*" : `=${String(row.id)}`, held = by.get(key);
    if (held) held.push(String(row.b)); else by.set(key, [String(row.b)]);
  }
  return id => [...by.get(`=${id}`) ?? [], ...by.get("*") ?? []];
}
function writeCitingReplies(tx: DatabaseSync, R: number, kind: "record" | "source", id: string, version: number, now: number, reason: string, revoked: RevokedCiters = one => revokedCiters(tx, kind, [one])(one)): void {
  const done = new Set<string>(), starts = new Map<string, number[]>();
  const cite = (b: string, revoked: boolean) => {
    if (done.has(b)) return;
    done.add(b);
    const start = receiptStart(tx, b);
    if (!start) return;
    if (start.session) writeSession(tx, R, start.session.threadId, start.session.driverInstance, start.session.nativeSession);
    // Revoked receipts keep their own point even when the version or the cited list cannot be relied on.
    if (revoked) writeLine(tx, R, start.threadId, start.firstLsn, reason);
    const held = starts.get(start.threadId);
    if (held) held.push(start.firstLsn); else starts.set(start.threadId, [start.firstLsn]);
  };
  // Live receipts share a point and a range per chat: the range from the earliest such reply up to this commit holds every later one, and the memories taken from it, by
  // its turn, so a chat's rows and the work of a Forget do not grow with the replies in it. A reply the range does not reach (no turn stored, an older
  // file; a range already proven to end earlier) gets its own.
  const hide = () => {
    for (const [thread, lines] of starts) {
      let until = 0;
      for (const from of lines.sort((a, b) => a - b)) {
        const turn = until ? st(tx, `SELECT turn_lsn AS t FROM memory_line_lineage WHERE thread_no=${NO_OF} AND lsn=?2`).get(thread, from)?.t : null;
        if (typeof turn === "number" && turn < until) continue;
        writeLine(tx, R, thread, from, reason);
        const end = writeRange(tx, R, thread, from, now, reason);
        writeCopies(tx, R, thread, from, end, reason);
        until = Math.max(until, end);
      }
    }
  };
  // v16 (MAIN-RULING :33312 OPTION A): a receipt keeps its refs rows when it turns 'revoked' (memory switched off, a roster or settings change, an
  // identity rewrite), whether its flip is still queued or drained, so once the index is ready every citing receipt, live or revoked, is found by
  // the index: a live one by the version it names (a version > 0 names that version only), a revoked one at any version, and a revoked one
  // whose list holds an entry that is not an object or has no text id (its MALFORMED_REF row) counts as citing it: withholds more, never less.
  if (revocationIndexReady(tx)) {
    for (const row of st(tx, CITING_REFS_SQL).all(kind, id)) {
      if (version > 0 && Number(row.v) !== version && row.state !== "revoked") continue;
      cite(String(row.b), row.state === "revoked");
    }
    for (const row of st(tx, CITING_MALFORMED_SQL).all(kind)) cite(String(row.b), true);
    return hide();
  }
  // not ready (the background rebuild after the v16 upgrade, revocation-index.ts): the live receipts from the index as v15 kept it, and every
  // revoked receipt from its own cited lists (any version; an entry with no string id counts as citing it), one SQL pass.
  for (const row of st(tx, CITING_REFS_SQL).all(kind, id)) {
    if (version > 0 && Number(row.v) !== version) continue;
    cite(String(row.b), row.state === "revoked");
  }
  for (const b of revoked(id)) cite(b, true);
  hide();
}
/** D1 (MAIN r322; deleted-chat-reply.ts): the replies of OTHER chats and rooms made with the deleted chat's words: the output lines of each
 * receipt that cites a source of it (the refs index, from the chat's sources), each generated line that carries a line of it directly, and
 * each line of a turn that does (a turn that read the chat: a project page, a hand-off; no stored ref). What rests on one of these is found from chat to chat (writeDeletedChatReplies). The outputs are read from the rows the schema's triggers
 * keep of them (memory_disclosure_outputs), so a receipt whose own list cannot be read never stops the deletion (MAIN r325 (1)). */
const citingLines = (bundles: string, other = "<>?1") => `SELECT n.thread_id AS t,l.lsn AS l,coalesce(l.turn_lsn,l.lsn) AS g FROM (${bundles}) c CROSS JOIN memory_disclosure_outputs o ON o.bundle_id=c.b
  CROSS JOIN memory_thread_no n ON n.thread_id=o.thread_id CROSS JOIN memory_line_lineage l INDEXED BY memory_line_lineage_msg ON l.thread_no=n.no AND l.message_id=o.message_id WHERE o.thread_id${other}`;
export const DELETED_CHAT_REPLIES_SQL = citingLines(`SELECT DISTINCT x.bundle_id AS b FROM memory_sources s
  CROSS JOIN memory_disclosure_refs x ON x.kind='source' AND CAST(x.ref_id AS TEXT)=s.id WHERE s.thread_id=?1`);
/** A revoked receipt whose source list cannot be read counts as citing the chat, as for an owner Forget (writeCitingReplies): from the refs
 * index once it is ready; until it is rebuilt after the v16 upgrade it lacks the revoked receipts, which are read from their own lists, one pass.
 * Like the turns' pass below they take every deleted chat at once (`GONE`, a JSON list): the settle of an older build's deletions brings many. */
const GONE = "(SELECT value FROM json_each(?1))";
const DELETED_CHAT_MALFORMED_SQL = citingLines(CITING_MALFORMED_SQL.replace("x.kind=?", "x.kind='source'"), ` NOT IN ${GONE}`);
const DELETED_CHAT_REVOKED_SQL = citingLines(`SELECT d.bundle_id AS b FROM memory_disclosures d WHERE d.state='revoked' AND CASE WHEN json_valid(d.source_versions)=0 THEN 1 ELSE
  EXISTS(SELECT 1 FROM json_each(d.source_versions) j WHERE CASE WHEN j.type!='object' THEN 1 WHEN json_type(j.value,'$.id') IS NOT 'text' THEN 1
  ELSE EXISTS(SELECT 1 FROM memory_sources s WHERE s.id=json_extract(j.value,'$.id') AND s.thread_id IN ${GONE}) END) END`, ` NOT IN ${GONE}`);
export const DELETED_CHAT_CARRIED_SQL = `SELECT n.thread_id AS t,l.lsn AS l,l.turn_lsn AS g FROM memory_lineage_carry c CROSS JOIN memory_thread_no n ON n.no=c.child_thread_no
  CROSS JOIN memory_line_lineage l ON l.thread_no=c.child_thread_no AND l.lsn=CAST(c.child_ref AS INTEGER)
  WHERE c.parent_thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?1) AND c.child_kind=0 AND c.child_thread_no<>0 AND l.turn_lsn IS NOT NULL AND n.thread_id<>?1`;
const turnsOf = (chats: string) => `WITH c AS MATERIALIZED (SELECT DISTINCT child_thread_no AS no,CAST(child_ref AS INTEGER) AS turn FROM memory_lineage_carry
  WHERE parent_thread_no${chats} AND child_kind=1 AND child_thread_no<>0)`;
export const DELETED_CHAT_TURNS_SQL = `${turnsOf("=(SELECT no FROM memory_thread_no WHERE thread_id=?1)")} SELECT n.thread_id AS t,l.lsn AS l,l.turn_lsn AS g FROM c CROSS JOIN memory_thread_no n ON n.no=c.no
  CROSS JOIN memory_line_lineage l INDEXED BY memory_line_lineage_turn ON l.thread_no=c.no AND l.turn_lsn=c.turn WHERE n.thread_id<>?1`;
/** While that index is still being built (LINEAGE_TURN): one pass over the lines of the chats such a turn is in. */
const DELETED_CHAT_TURNS_PASS_SQL = `${turnsOf(` IN (SELECT no FROM memory_thread_no WHERE thread_id IN ${GONE})`)} SELECT n.thread_id AS t,l.lsn AS l,l.turn_lsn AS g FROM (SELECT DISTINCT no FROM c) k CROSS JOIN memory_thread_no n ON n.no=k.no
  CROSS JOIN memory_line_lineage l NOT INDEXED ON l.thread_no=k.no WHERE n.thread_id NOT IN ${GONE} AND l.turn_lsn IS NOT NULL AND (l.thread_no,l.turn_lsn) IN (SELECT no,turn FROM c)`;
/** The marks of a chat are spans (MAIN r499): from the first marked line on, every line a bot wrote in a turn that began before `until`. A turn is handed
 * the chat's lines in its context, which leaves no key to follow, so every build up to 1.0.25 withheld such a range too. Never a line the owner or a
 * person wrote (MARKABLE), nor one of a turn that began later: that one was handed no marked line. */
interface MarkSpan { readonly t: string; readonly from: number; readonly until: number }
const MARKABLE = "(k.turn_lsn IS NOT NULL OR NOT EXISTS (SELECT 1 FROM messages mu WHERE mu.thread_id=?1 AND mu.id=k.message_id AND mu.role='user'))";
const NO_OF = "(SELECT no FROM memory_thread_no WHERE thread_id=?1)";
/** The lines of a span of one chat (?1): from ?2 on, before ?3, in turns that began before ?4. */
const SPAN_SQL = `memory_line_lineage k WHERE k.thread_no=${NO_OF} AND k.lsn>=?2 AND k.lsn<?3 AND coalesce(k.turn_lsn,k.lsn)<?4 AND ${MARKABLE}`;
/** What rests on such a span in OTHER chats and rooms (MAIN r475), per chat its first line of a turn before the deletion (?5) and each line of a later one:
 * the outputs of a receipt that cites a line of it; a line and a turn that carry one; and the hand-off prompt a later line of the chat handed over (the
 * bot that wrote it had the marked line in its context). One statement each, so the reads grow with the span, never with the marks on it. */
const firstOf = (rows: string) => `SELECT t,min(l) AS l,g FROM (${rows}) GROUP BY t,CASE WHEN g<?5 THEN -1 ELSE l END`;
const CITES_SPAN_SQL = firstOf(citingLines(`SELECT DISTINCT x.bundle_id AS b FROM (SELECT k.message_id AS id FROM ${SPAN_SQL}) k CROSS JOIN memory_sources s ON s.thread_id=?1 AND s.message_id=k.id
  CROSS JOIN memory_disclosure_refs x ON x.kind='source' AND CAST(x.ref_id AS TEXT)=s.id`));
const HOLDS = `EXISTS (SELECT 1 FROM memory_line_lineage k WHERE k.thread_no=c.parent_thread_no AND k.lsn BETWEEN max(c.from_lsn,?2) AND min(c.to_lsn,?3-1) AND coalesce(k.turn_lsn,k.lsn)<?4 AND ${MARKABLE})`;
const carried = (kind: number, line: string, held: string) => firstOf(`SELECT n.thread_id AS t,l.lsn AS l,l.turn_lsn AS g FROM memory_lineage_carry c CROSS JOIN memory_thread_no n ON n.no=c.child_thread_no
  CROSS JOIN memory_line_lineage l ${line} WHERE c.parent_thread_no=${NO_OF} AND c.to_lsn>=?2 AND c.from_lsn<?3 AND c.child_kind=${kind} AND n.thread_id<>?1 AND l.turn_lsn IS NOT NULL AND ${held}`);
const LINES_CARRY_SQL = carried(0, "ON l.thread_no=c.child_thread_no AND l.lsn=CAST(c.child_ref AS INTEGER)", `(${HOLDS} OR c.from_lsn>${FIRST_LSN} AND l.turn_lsn<?4
  AND (SELECT CASE WHEN json_valid(m.json) THEN json_extract(m.json,'$.handoffOf.threadId') END FROM messages m WHERE m.thread_id=n.thread_id AND m.id=l.message_id)=?1)`);
const TURNS_CARRY_SQL = carried(1, "INDEXED BY memory_line_lineage_turn ON l.thread_no=c.child_thread_no AND l.turn_lsn=CAST(c.child_ref AS INTEGER)", HOLDS);
/** Whether a line has this mark already: it takes no second one, so many deletions never pile rows on one reply. */
const markedReply = (tx: DatabaseSync, threadId: string, lsn: number) => Boolean(st(tx, `SELECT 1 AS x FROM memory_deny_point WHERE thread_id=? AND lsn=? AND reason='${DELETED_CHAT_REPLY}' LIMIT 1`).get(threadId, lsn));
const ROOM_SESSIONS = "deleted-chat-sessions";
const ROOM_SESSIONS_SQL = `SELECT s.thread_id AS t,s.driver_instance AS d,s.native_session AS n FROM (SELECT thread_id,min(lsn) AS l FROM (SELECT thread_id,lsn FROM memory_deny_point WHERE revoke_id=?1
  UNION ALL SELECT json_extract(value,'$.t'),json_extract(value,'$.from') FROM json_each(?2)) GROUP BY thread_id) p
  CROSS JOIN memory_session_lineage s ON s.thread_id=p.thread_id AND s.last_lsn>=p.l WHERE NOT EXISTS (SELECT 1 FROM memory_deny_session d CROSS JOIN memory_revoke_jobs j ON j.revoke_id=d.revoke_id
  WHERE d.thread_id=s.thread_id AND d.driver_instance=s.driver_instance AND d.native_session=s.native_session AND j.root='${JSON.stringify({ kind: "bulk", cause: ROOM_SESSIONS })}')`;
/** Writes them under an audience-only revoke of their own (markSpans). `until`: the deletion's lsn. */
function writeDeletedChatReplies(tx: DatabaseSync, deleted: readonly string[], until: number): void {
  const gone = new Set(deleted), turns = optionalIndexReady(tx, LINEAGE_TURN.name), first = new Map<string, number>(), followed = new Map<string, number>(), later = new Map<string, MarkSpan>();
  let more: MarkSpan[] = [];
  const add = (row: Record<string, unknown>) => {
    const t = String(row.t), l = Number(row.l);
    if (gone.has(t)) return;
    if (Number(row.g) < until) { if (l < (first.get(t) ?? Number.MAX_SAFE_INTEGER)) first.set(t, l); return; }
    // a line written by a turn that began after an older build's deletion and rests on its words all the same (a copy, a hand-off): it and its own turn
    const span = { t, from: l, until: Number(row.g) < l ? Number(row.g) + 1 : 0 }, key = `${l}:${t}`;
    if (!later.has(key)) { later.set(key, span); more.push(span); }
  };
  const all = (sql: string, ...args: Array<string | number>) => { for (const row of st(tx, sql).all(...args)) add(row); };
  for (const chat of deleted) for (const sql of [DELETED_CHAT_REPLIES_SQL, DELETED_CHAT_CARRIED_SQL, ...turns ? [DELETED_CHAT_TURNS_SQL] : []]) all(sql, chat);
  for (const sql of [...turns ? [] : [DELETED_CHAT_TURNS_PASS_SQL], revocationIndexReady(tx) ? DELETED_CHAT_MALFORMED_SQL : DELETED_CHAT_REVOKED_SQL]) all(sql, JSON.stringify(deleted));
  // and on from chat to chat, each part of a span followed once, until no chat has an earlier first line
  const follow = (t: string, from: number, before: number, bound: number) => {
    for (const sql of [CITES_SPAN_SQL, LINES_CARRY_SQL]) all(sql, t, from, before, bound, until);
    // without its index the turn step is asked only of a chat that some turn elsewhere did read
    if (turns) all(TURNS_CARRY_SQL, t, from, before, bound, until);
    else if (st(tx, `SELECT 1 AS x FROM memory_lineage_carry WHERE parent_thread_no=${NO_OF} AND to_lsn>=?2 AND child_kind=1 LIMIT 1`).get(t, from)) all(TURNS_CARRY_SQL.replace("INDEXED BY memory_line_lineage_turn", "NOT INDEXED"), t, from, before, bound, until);
  };
  for (;;) {
    const step = [...first].filter(([t, from]) => from < (followed.get(t) ?? Number.MAX_SAFE_INTEGER)), single = more;
    if (!step.length && !single.length) break;
    more = [];
    for (const [t, from] of step) { const before = followed.get(t) ?? Number.MAX_SAFE_INTEGER; followed.set(t, from); follow(t, from, before, until); }
    for (const one of single) follow(one.t, one.from, one.until ? Number.MAX_SAFE_INTEGER : one.from + 1, one.until || one.from + 1);
  }
  markSpans(tx, [...[...first].map(([t, from]) => ({ t, from, until })), ...later.values()]);
}
/** One point row at the span's first line, which a range does not reach, and one range row in the form the moved ranges of 1.0.25 have (deleted-chat-reply.ts
 * MOVED_MARK): the bots' readers know it, the owner's own skip it. A range also covers the lines its turns still write. A point row per copy.
 * A line written after the deletion ends its range with its own turn, so the reply of a later turn stays; with no turn (`until` 0) it has no range. */
function markSpans(tx: DatabaseSync, spans: readonly MarkSpan[]): void {
  if (!spans.length) return;
  const R = openBulkRevoke(tx, "receipt-revoked", true);
  for (const { t, from, until } of spans) {
    if (!markedReply(tx, t, from)) writeLine(tx, R, t, from, DELETED_CHAT_REPLY);
    writeCopies(tx, R, t, from, Math.max(from, until), DELETED_CHAT_REPLY, new Set([from, ...st(tx, `SELECT k.lsn AS l FROM ${SPAN_SQL}`).all(t, from, Number.MAX_SAFE_INTEGER, until).map(row => Number(row.l))]));
    if (until) st(tx, `INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,${AUDIENCE_COALESCED},'${DELETED_CHAT_REPLY}')
      ON CONFLICT DO UPDATE SET until_turn_lsn=max(until_turn_lsn,excluded.until_turn_lsn),reason=excluded.reason`).run(t, from, until);
  }
  activateBulkRevoke(tx, R);
  // MAIN r343, r466: an engine session that reached the first marked line may hold it (its own turn wrote it, or a first prompt handed it over),
  // and a reader by content does not see the marks above. So in every chat and room each such session ends for every reader, under a revoke of
  // its own that holds sessions only. A session marked so by an earlier deletion takes no second one.
  const sessions = st(tx, ROOM_SESSIONS_SQL).all(R, JSON.stringify(spans));
  if (!sessions.length) return;
  const S = openBulkRevoke(tx, ROOM_SESSIONS, false);
  for (const s of sessions) writeSession(tx, S, String(s.t), String(s.d), String(s.n));
  activateBulkRevoke(tx, S);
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
    // DESIGN-REVOKE-SIMPLE-1026: a single root writes its direct rows below and nothing is owed after the request (no walk, no pending)
    st(tx, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'done','','done')").run(R, root.kind, compactRoot(root, until), now, now);
    // a receipt whose state turned 'revoked': every mark of this revoke binds audience readers only (deny-read.ts AUDIENCE_ONLY)
    if (root.kind === "receipt" && root.cause === "receipt-revoked") st(tx, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  } else if ((root.kind === "receipt" && root.cause === "receipt-revoked") !== Boolean(st(tx, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(R))) {
    throw new Error("MEMORY_REVOKE_BULK_AUDIENCE"); // an audience-only root goes only into the audience bulk, and only it
  }
  const reason = root.cause;
  let rootLsn = now, scopeSince = now;
  switch (root.kind) {
    case "line": {
      for (const messageId of root.messageIds) {
        const line = lineOf(tx, root.threadId, messageId);
        if (line) {
          writeLine(tx, R, root.threadId, Number(line.lsn), reason);
          writeCopies(tx, R, root.threadId, Number(line.lsn), writeRange(tx, R, root.threadId, Number(line.lsn), until ?? now, until === undefined ? reason : `${reason}${BOUNDED_RANGE}`), reason);
          rootLsn = Math.min(rootLsn, Number(line.lsn));
        } else {
          // a line with no lineage row yet (written before the upgrade reached it): its position is unknown, so the whole thread is
          // denied up to now (fail closed; the U2 seed and the ranges written here withhold more, never less)
          writeCopies(tx, R, root.threadId, FIRST_LSN, writeRange(tx, R, root.threadId, FIRST_LSN, until ?? now, `${reason}-unplaced`), reason);
          rootLsn = FIRST_LSN;
        }
      }
      scopeSince = rootLsn;
      break;
    }
    case "thread": {
      // a deleted conversation is denied as a direct fact whatever was captured from it (revbound r3 A1/F2)
      if (hasDenyTable(tx)) st(tx, "INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,?,?)").run(root.threadId, epochNow(tx), Date.now());
      rootLsn = firstLsn(tx, root.threadId, now);
      writeCopies(tx, R, root.threadId, FIRST_LSN, writeRange(tx, R, root.threadId, FIRST_LSN, now, reason), reason);
      // the deletion's durable receipt (DELETION-DRAIN-V2 2.5, capture.ts captureThreadDeletion): a line row at FIRST_LSN, a position no line
      // has, so no reader matches it (deny-read.ts reads the lines' own lsns, the backfill skips a row with no line, a carried range of the
      // thread is denied by the range row above either way); tidy and pruning keep marks, coalescing merges range rows only, and a restore
      // merges deny rows only, so it exists exactly when this revoke committed
      writeLine(tx, R, root.threadId, FIRST_LSN, reason);
      if (!bulk) writeDeletedChatReplies(tx, [root.threadId], now);
      scopeSince = rootLsn;
      break;
    }
    case "bot": {
      // Scope roots and their dependency closure carry this deletion; global policy watermarks belong to global changes.
      for (const threadId of root.threadIds) {
        writeRange(tx, R, threadId, FIRST_LSN, now, reason);
      }
      rootLsn = FIRST_LSN; scopeSince = FIRST_LSN;
      break;
    }
    case "memory": {
      const ref = root.ref, removing = REMOVING.has(root.cause);
      if (BUMPING.has(root.cause)) { setMeta(tx, "epoch_bump_lsn", now); setMeta(tx, "policy_bump_lsn", now); }
      if (ref.kind === "record") {
        if (removing) writeMemory(tx, R, "record", ref.id, ref.version ?? 0);
        // a forgotten record's supporting sources go with it: their capture lines and the lines after them take point and range rows in this
        // commit (seedForgetSupport's `mark`; the flow seeds it still collects are unused since nothing walks, D-1 deletes them)
        if (removing && root.cause === "forget" && !st(tx, "SELECT 1 FROM memory_records WHERE id=? AND kind='checkpoint' LIMIT 1").get(ref.id)) seedForgetSupport(tx, ref.id, ref.version, [], bulk !== undefined, { revokeId: R, until: now, reason });
        if (root.cause === "forget") writeCitingReplies(tx, R, "record", ref.id, ref.version ?? 0, now, reason);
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
            // the copies follow the range's kept bound (a U2 line root of the same forget bounded it: a later turn's reply stays shown, so does its copy)
            writeCopies(tx, R, at.thread_id, Number(line.lsn), writeRange(tx, R, at.thread_id, Number(line.lsn), now, reason), reason);
            rootLsn = Number(line.lsn);
          }
        }
        if (root.cause === "forget") writeCitingReplies(tx, R, "source", ref.id, 0, now, reason);
        scopeSince = FIRST_LSN;
      } else {
        // a lesson or a PIP claim: its mark is the whole of it (lessons.ts reads it; nothing is derived from one by lineage)
        writeMemory(tx, R, ref.kind, ref.id, ref.version ?? 0);
        // what read it (a note, a card, a lesson...) rests on it: the replies and objects of its consumers
        // (what read it may be older than this action: nothing marks them until the walk reaches them, so the window opens at the start, and the
        // flow phase narrows it to the threads and scopes that read the object, from the first line that did)
        if (CONSUMED_REF_KINDS.has(ref.kind)) { rootLsn = FIRST_LSN; scopeSince = FIRST_LSN; }
        else { rootLsn = now; scopeSince = now; }
      }
      break;
    }
    case "scope": {
      if (hasDenyTable(tx)) st(tx, "INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('scope',?,?,?)").run(root.scopeId, epochNow(tx), Date.now());
      rootLsn = FIRST_LSN; scopeSince = FIRST_LSN;
      break;
    }
    case "receipt": {
      // the receipt range (receipt-outputs.ts): the window starts exactly at its first output; one with no output has nothing to hold
      const start = receiptStart(tx, root.bundleId);
      rootLsn = start ? start.firstLsn : now;
      // RECEIPTS R-1: the commit writes what the walk's receipt, line and range nodes wrote: its session, its first output and the rest
      // of that chat up to this commit, under this revoke id (its class, audience or content, comes from the id as before)
      if (start?.session) writeSession(tx, R, start.session.threadId, start.session.driverInstance, start.session.nativeSession);
      if (start) {
        writeLine(tx, R, start.threadId, start.firstLsn, reason); const kept = writeRange(tx, R, start.threadId, start.firstLsn, now, reason);
        if (options.copies) options.copies.set(start.threadId, Math.min(options.copies.get(start.threadId) ?? start.firstLsn, start.firstLsn));
        else writeCopies(tx, R, start.threadId, start.firstLsn, kept, reason);
      }
      scopeSince = rootLsn;
      break;
    }
    case "session": {
      const s = root.session;
      writeSession(tx, R, s.threadId, s.driverInstance, s.nativeSession);
      const first = st(tx, "SELECT first_lsn FROM memory_session_lineage WHERE thread_id=? AND driver_instance=? AND native_session=?").get(s.threadId, s.driverInstance, s.nativeSession)?.first_lsn;
      rootLsn = first === undefined || first === null ? FIRST_LSN : Number(first);
      scopeSince = rootLsn;
      break;
    }
  }
  st(tx, bulk ? "UPDATE memory_revoke_jobs SET root_lsn=min(root_lsn,?) WHERE revoke_id=?" : "UPDATE memory_revoke_jobs SET root_lsn=? WHERE revoke_id=?").run(rootLsn, R);
  if (bulk) {
    // UPGRADE 6: an open bulk (a U2 seed, held 'seeding') reads "checking" until activateBulkRevoke ends its window; it is never walked
    markPending(tx, R, PENDING_ALL_THREADS, rootLsn);
    st(tx, "INSERT OR IGNORE INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,?,?)").run(PENDING_ALL_SCOPES, scopeSince, R);
  }
  bumpDenyGeneration(tx);
  return R;
}
/** Most cited records and sources a revoked receipt hangs an edge on; a receipt citing more hangs on the wildcard of each kind. */
const RECEIPT_HOLD_CAP = 2048;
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
/** 1.0.21 mem-f3 c: the records and sources the queued receipt flips cite, from the receipts' own rows (a queued flip's receipt is
 * already revoked: v16 keeps its memory_disclosure_refs rows, but the live readers skip it, and it has no consumer edge until it drains). null: it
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
/** Tests only (the oracle of the differential witnesses, as REVOKE_COVER): `inline` false leaves a fresh inherit job queued for the runner,
 * as before 1.0.21; `share` false gives every child its own job. */
export const INHERIT_CLOSE = { inline: true, share: true };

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
  // turn's line, note or session rests on it; what the hidden reply's own turn saves takes its own mark at its write (hideTurnRecord). A chat
  // deletion's mark on a kept reply (deleted-chat-reply.ts) is depth one, and never crowds a Forget's revoke out of the 64 rows read
  addRows(out, (unknown ? st(tx, `SELECT revoke_id FROM memory_deny_point WHERE thread_id=? AND lsn<>? AND reason NOT IN ('hide-reply','${DELETED_CHAT_REPLY}') LIMIT 64`).all(T, FIRST_LSN)
    : st(tx, `SELECT revoke_id FROM memory_deny_point WHERE thread_id=? AND lsn<>? AND lsn BETWEEN ? AND ? AND reason NOT IN ('hide-reply','${DELETED_CHAT_REPLY}') LIMIT 64`).all(T, FIRST_LSN, range.from, to)) as Array<Record<string, unknown>>, true);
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
  // DESIGN-S2REST-1026 FWD: a chat's content rows are no longer merged at 64, so it can hold more rows than one read takes. Past 256 every
  // row read counts as denying (fail closed, as the line reader's RANGE_READ_LIMIT does): an unread row may be the one that denies the run.
  const head = unknown || no === null ? [] : st(tx, "SELECT revoke_id,from_lsn,until_turn_lsn FROM memory_deny_range WHERE thread_id=? AND from_lsn<? LIMIT 257").all(T, to);
  const ranged = (unknown || no === null ? st(tx, "SELECT revoke_id FROM memory_deny_range WHERE thread_id=? LIMIT 256").all(T)
    : head.length > 256 ? head : head.filter(denial => {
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
const DELETED_SOURCE_SQL = "SELECT 1 AS x FROM memory_sources s CROSS JOIN memory_deny d ON d.kind='thread' AND d.id=s.thread_id WHERE s.id";
/** As the deletion counts it: a revoked receipt whose source list cannot be read cites every deleted chat. */
const UNREADABLE_CITES_SQL = `${CITING_MALFORMED_SQL.replace("x.kind=?", "x.kind='source'")} AND x.bundle_id=? AND EXISTS (SELECT 1 FROM memory_deny WHERE kind='thread') LIMIT 1`;
/** Whether a parent is a line of a deleted chat, or a source (a receipt's too) taken from one. */
function restsOnDeletedChat(tx: DatabaseSync, own: string, refs: readonly LineageRef[], ranges: readonly CarryRange[]): boolean {
  if (!hasDenyTable(tx)) return false;
  return ranges.some(range => range.threadId !== own && Boolean(st(tx, "SELECT 1 AS x FROM memory_deny WHERE kind='thread' AND id=?").get(range.threadId)))
    || refs.some(ref => ref.kind === "memory" ? ref.ref.kind === "source" && Boolean(st(tx, `${DELETED_SOURCE_SQL}=?`).get(ref.ref.id))
      : ref.kind === "receipt" && Boolean(st(tx, `${DELETED_SOURCE_SQL} IN (SELECT CAST(x.ref_id AS TEXT) FROM memory_disclosure_refs x WHERE x.bundle_id=? AND x.kind='source') LIMIT 1`).get(ref.bundleId) ?? st(tx, UNREADABLE_CITES_SQL).get(ref.bundleId)));
}
/** A mark the kept-chat repair moved (MOVED_MARK) counts like this build's own, on a generated line, as every reader counts it (deletedChatReplyAuthorSql). */
const MARKED_BETWEEN_SQL = `SELECT 1 AS x FROM memory_deny_point p WHERE p.thread_id=?1 AND p.lsn BETWEEN ?2 AND ?3 AND (p.reason='${DELETED_CHAT_REPLY}'
  OR p.revoke_id=${AUDIENCE_COALESCED} AND p.reason<>'${COALESCED_AUDIENCE}' AND EXISTS (SELECT 1 FROM memory_line_lineage k WHERE k.thread_no=${NO_OF} AND k.lsn=p.lsn AND ${MARKABLE}))`;
const MARKED_SOURCE_SQL = `SELECT 1 AS x FROM memory_disclosure_refs x CROSS JOIN memory_sources s ON s.id=CAST(x.ref_id AS TEXT) CROSS JOIN memory_thread_no n ON n.thread_id=s.thread_id
  CROSS JOIN memory_line_lineage l ON l.thread_no=n.no AND l.message_id=s.message_id CROSS JOIN memory_deny_point p ON p.thread_id=s.thread_id AND p.lsn=l.lsn AND p.reason='${DELETED_CHAT_REPLY}'
  WHERE x.bundle_id=? AND x.kind='source' AND s.thread_id<>?`;
const UNDER_MARK = `r.revoke_id=${AUDIENCE_COALESCED} AND r.reason<>'${COALESCED_AUDIENCE}'`;
/** A line of ?1 between ?2 and ?3 under a span, one that ends after ?4. */
const SPAN_BETWEEN_SQL = `SELECT 1 AS x FROM memory_deny_range r WHERE r.thread_id=?1 AND r.from_lsn<?3 AND r.until_turn_lsn>?4 AND ${UNDER_MARK} AND EXISTS (SELECT 1 FROM memory_line_lineage k
  WHERE k.thread_no=${NO_OF} AND k.lsn>r.from_lsn AND k.lsn BETWEEN ?2 AND ?3 AND coalesce(k.turn_lsn,k.lsn)<r.until_turn_lsn AND ${MARKABLE}) LIMIT 1`;
const SPAN_SOURCE_SQL = `SELECT 1 AS x FROM memory_disclosure_refs x CROSS JOIN memory_sources s ON s.id=CAST(x.ref_id AS TEXT) CROSS JOIN memory_thread_no n ON n.thread_id=s.thread_id
  CROSS JOIN memory_line_lineage k ON k.thread_no=n.no AND k.message_id=s.message_id CROSS JOIN memory_deny_range r ON r.thread_id=s.thread_id AND r.from_lsn<k.lsn
  WHERE x.bundle_id=?1 AND x.kind='source' AND s.thread_id<>?2 AND r.until_turn_lsn>max(?3,coalesce(k.turn_lsn,k.lsn)) AND ${UNDER_MARK} AND ${MARKABLE.replaceAll("?1", "s.thread_id")} LIMIT 1`;
/** Whether a line is one of a turn that began under a span of its own chat, or a parent is a marked line of another chat. A copy or a hand-off prompt names
 * its line, whenever it is written. A turn counts only when it began before the mark: a later one was handed no marked line, though it may name the chat. */
function restsOnMarked(tx: DatabaseSync, own: string, late: number, turnLsn: number | undefined, refs: readonly LineageRef[], ranges: readonly CarryRange[]): boolean {
  const between = (range: CarryRange, after: number) => Boolean(st(tx, SPAN_BETWEEN_SQL).get(range.threadId, range.from, range.to, after));
  if (turnLsn === undefined) return ranges.some(range => range.threadId !== own && range.from > FIRST_LSN && (Boolean(st(tx, `${MARKED_BETWEEN_SQL} LIMIT 1`).get(range.threadId, range.from, range.to)) || between(range, -1)));
  if (Number(st(tx, "SELECT started_lsn AS l FROM memory_revoke_jobs ORDER BY revoke_id DESC LIMIT 1").get()?.l ?? 0) < turnLsn) return false;
  // a prompt another bot handed over after the deletion has the point alone: the turn that began no later than it was asked with it
  if (st(tx, `SELECT 1 AS x FROM memory_deny_point p CROSS JOIN memory_line_lineage l ON l.thread_no=${NO_OF} AND l.lsn=p.lsn CROSS JOIN messages m ON m.thread_id=?1 AND m.id=l.message_id
    WHERE p.thread_id=?1 AND p.reason='${DELETED_CHAT_REPLY}' AND p.lsn>?2 AND p.lsn<?3 AND l.turn_lsn>=?2 AND m.role='user' LIMIT 1`).get(own, turnLsn, late)) return true;
  if (st(tx, `SELECT 1 AS x FROM memory_deny_range r WHERE r.thread_id=? AND r.from_lsn<? AND r.until_turn_lsn>? AND ${UNDER_MARK} LIMIT 1`).get(own, late, turnLsn)) return true;
  const since = "AND EXISTS (SELECT 1 FROM memory_revoke_jobs j WHERE j.revoke_id=p.revoke_id AND j.started_lsn>=?) LIMIT 1";
  return ranges.some(range => range.threadId !== own && (Boolean(st(tx, `${MARKED_BETWEEN_SQL} ${since}`).get(range.threadId, range.from, range.to, turnLsn)) || between(range, turnLsn)))
    || refs.some(ref => ref.kind === "receipt" && Boolean(st(tx, `${MARKED_SOURCE_SQL} ${since}`).get(ref.bundleId, own, turnLsn) ?? st(tx, SPAN_SOURCE_SQL).get(ref.bundleId, own, turnLsn)));
}
function inheritMarksIn(tx: DatabaseSync, child: InheritChild, refs: readonly LineageRef[], ranges: readonly CarryRange[], edge: boolean, _reapplied: boolean): void {
  if ((!refs.length && !ranges.length) || !hasWritetime(tx)) return;
  // DESIGN-REVOKE-SIMPLE-1026 (INHERITANCE AT WRITE): a child written under a parent a revoke denies opens no walk and no pending row; it reads
  // withheld through the parent at read (the deny rule). A prompt prepared before this write must still fail its send fence, and the fence looks
  // only at the generation, so a denied parent moves it once. The one mark written here is D1's, below: a line that rests on a deleted chat.
  const found: Found = new Map();
  for (const range of ranges) rangeRevokes(tx, range, found);
  for (const ref of refs) refRevokes(tx, ref, found, edge);
  if (found.size) bumpDenyGeneration(tx);
  // D1: the deletion marked the replies there were (writeDeletedChatReplies); one its running turn writes after it takes the same mark here
  const late = child.kind === "line" ? child.lsn : child.kind === "turn" ? child.line ?? child.holdFrom : undefined;
  // so does one that rests on a marked line of another chat, and one of a turn that began before the deletion below a marked line of its own
  if (late !== undefined && child.kind !== "record" && child.kind !== "session" && !markedReply(tx, child.threadId, late)
    && (restsOnDeletedChat(tx, child.threadId, refs, ranges) || restsOnMarked(tx, child.threadId, late, child.kind === "turn" ? child.lsn : undefined, refs, ranges)))
    markSpans(tx, [{ t: child.threadId, from: late, until: child.kind === "turn" ? child.lsn + 1 : 0 }]);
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
/** Rows committing a receipt root writes: the commit slot, the job's root, its session, point and range rows (RECEIPTS R-1), the
 * generation and the flip row's delete (an upper bound, kept from the walk's budget). */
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
  // the page's copies: one seek per chat from its lowest first line up to the page's last commit (no line is written between its commits)
  const copies = new Map<string, number>();
  const done = drainReceiptFlips(db, bundleId => {
    if (!bulk) bulk = openBulkRevoke(db, "receipt-revoked", true);
    commitRevoke(db, { kind: "receipt", bundleId, cause: "receipt-revoked" }, { inline: false, ...(bulk > 0 ? { into: bulk, copies } : {}) });
  }, limit, (bundleId, first) => fits(receiptCommitCost(db, bundleId) + (first ? BULK_OPEN_COST : 0), first));
  if (bulk > 0) {
    const until = currentLsn(db);
    for (const [threadId, from] of copies) writeCopies(db, bulk, threadId, from, until, "receipt-revoked");
    activateBulkRevoke(db, bulk);
  }
  return done;
}
// receipts turned 'revoked' by any path are committed as roots of one audience bulk per drain by the marker (receipt-outputs.ts, the v10 flip trigger)
setFlipDrain(drainFlipsIntoBulk, headFlipCommitCost);

/** DESIGN-REVOKE-SIMPLE-1026 UPGRADE 0-6, at every writable open, one transaction: an older build's unfinished revokes are settled, so
 * nothing walks them and no pending window stays. A file with nothing owed (every file this build wrote) reads three seeks and writes
 * nothing; a second run changes 0 rows. Returns the rows it changed. */
const RECEIPT_UPGRADE = "receipt-revoked-upgrade";
/** The seed cursor key prefix of U2 step 0's second pass (the tombstones that are not source forgets, lineage-backfill.ts seedTombstones). */
export const SEED_RECORD_PASS = "\u0001r:";
/** ASTRA r67 pass 3 High: a U2 seed stopped inside step 0 before its record pass (an older build's one pass in tombstone id order could commit a
 * forgotten record, and so its supporting source's range up to the commit, before that source's forget bounds it, revoke-marker.ts writeRange)
 * holds ranges the source pass may still narrow, and a copy row written from the wider range would stay. Its cursor goes back to the start
 * of step 0: the seed commits every root of the step again, each writing its copies under the bound its range keeps. True when set back. */
function restartSeedStepZero(db: DatabaseSync): boolean {
  let row: Record<string, unknown> | undefined;
  try { row = st(db, "SELECT phase,cursor FROM memory_lineage_cert WHERE id=1").get(); } catch { return false; } // below v10
  if (!row) return false;
  let [phase, cursor] = [row.phase, row.cursor];
  // an interrupted downgrade over the seed: the backfill resumes from its prev place (lineage-backfill.ts:179-186), so the open reads it too
  if (phase === "down") { try { [phase, cursor] = JSON.parse(String(JSON.parse(String(cursor)).prev)) as [string, string]; } catch { return false; } }
  if (phase !== "u2" || !cursor) return false;
  let c: { seed?: [number, string]; seedCount?: unknown; seedRows?: unknown };
  try { c = JSON.parse(String(cursor)); } catch { return false; } // the backfill reads the same cursor and stops on it
  const [step, key] = c.seed ?? [0, ""];
  if (step !== 0 || String(key).startsWith(SEED_RECORD_PASS)) return false;
  c.seed = [0, ""]; delete c.seedCount; delete c.seedRows;
  st(db, "UPDATE memory_lineage_cert SET phase='u2',cursor=? WHERE id=1").run(JSON.stringify(c));
  return true;
}
/** Whether an older build left revokes for settleOlderBuildRevokes (a read; false on a file before writetime). M18d F1: a read-only start,
 * which never settles, sets memory aside when this holds (database.ts). */
export function olderBuildRevokesOwed(db: DatabaseSync): boolean {
  if (!hasWritetime(db)) return false;
  return !!st(db, `SELECT 1 AS x WHERE EXISTS(SELECT 1 FROM memory_revoke_jobs WHERE state IN ('active','quarantined','folded','undoing'))
    OR EXISTS(SELECT 1 FROM memory_revoke_frontier f JOIN memory_revoke_jobs j ON j.revoke_id=f.revoke_id WHERE j.state='seeding' AND json_extract(j.root,'$.cause') IS NOT 'fold')
    OR EXISTS(SELECT 1 FROM memory_deny_pending p WHERE p.revoke_id>0 AND NOT EXISTS(SELECT 1 FROM memory_revoke_jobs j WHERE j.revoke_id=p.revoke_id AND j.state='seeding'))
    OR EXISTS(SELECT 1 FROM memory_deny_pending_scope p WHERE p.revoke_id>0 AND NOT EXISTS(SELECT 1 FROM memory_revoke_jobs j WHERE j.revoke_id=p.revoke_id AND j.state='seeding'))`).get();
}
/** Test hook (M18d T6b witnesses): a fault the settle meets inside its transaction, where it writes a holding job. */
let settleFault: (() => void) | null = null;
export function setSettleFaultForTest(fault: (() => void) | null): void { settleFault = fault; }
export function settleOlderBuildRevokes(db: DatabaseSync): number {
  if (!olderBuildRevokesOwed(db)) return 0;
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    const changed = withWriteSlot(db, () => settleIn(db));
    if (own) db.exec("COMMIT");
    return changed;
  } catch (error) {
    if (own) { try { db.exec("ROLLBACK"); } catch { /* the failed statement already rolled back */ } }
    throw error;
  }
}
function settleIn(db: DatabaseSync): number {
  const c0 = Number(st(db, "SELECT total_changes() AS n").get()!.n);
  const now = takeCommitLsn(db);
  // a receipt's copies are sought once per chat of a revoke id, from its lowest first line (MAIN-RULING :21877 (3)), by `copiesOf` after its receipts
  const copies = new Map<string, number>();
  const chats = new Map<string, CopyCarry[]>(); // each chat's copies, read once for every span below (SETTLECOPIES-1027: once per span before)
  const rows = (R: number, bundleId: string, until: number, reason: string) => {
    const start = receiptStart(db, bundleId);
    if (start?.session) writeSession(db, R, start.session.threadId, start.session.driverInstance, start.session.nativeSession);
    if (start) { writeLine(db, R, start.threadId, start.firstLsn, reason); writeRange(db, R, start.threadId, start.firstLsn, until, reason); copies.set(start.threadId, Math.min(copies.get(start.threadId) ?? start.firstLsn, start.firstLsn)); }
  };
  const copiesOf = (R: number, until: number, reason: string) => { for (const [threadId, from] of copies) writeCopies(db, R, threadId, from, until, reason, undefined, chats); copies.clear(); };
  // 5. FIRST: an undo under way finishes here: every row of its id goes (the runner's undoStep set), state 'undone'. Before step 0, whose
  // writeRange can merge a chat's rows at 64 into the sticky coalesced id and so keep an undone range (ASTRA 151a6c843d High)
  for (const job of st(db, "SELECT revoke_id AS r FROM memory_revoke_jobs WHERE state='undoing'").all()) {
    const R = Number(job.r);
    for (const table of ["memory_deny_point", "memory_deny_range", "memory_deny_session", "memory_deny_object", "memory_deny_pending", "memory_deny_pending_scope", "memory_revoke_frontier", "memory_revoke_reached"]) st(db, `DELETE FROM ${table} WHERE revoke_id=?`).run(R);
    st(db, "UPDATE memory_revoke_jobs SET state='undone',phase='done' WHERE revoke_id=?").run(R);
  }
  // 0. a CONTENT-class unfinished job (a U2 seed's receipt-content roots, lineage-backfill.ts:895) and every seeding bulk (U2 makes a content
  // and an audience seed, lineage-backfill.ts:754) keep their receipts' rows under their own id: a receipt node in the frontier, or a visited
  // receipt 'b:' whose line node may be unwalked, gets the three rows of RECEIPTS R-1
  const jobs = st(db, "SELECT revoke_id AS r,started_lsn AS s,state FROM memory_revoke_jobs WHERE state NOT IN ('done','undone','undoing') AND (state='seeding' OR revoke_id NOT IN (SELECT revoke_id FROM memory_revoke_audience))").all() as Array<{ r: number; s: number; state: string }>;
  const seeded: number[] = []; // the non-fold seeding bulks whose older walk is dropped here
  let reseed: boolean | undefined; // a U2 seed set back to the start of step 0: its roots write their own copies again (restartSeedStepZero)
  const held = new Map<number, number>(); // a bulk set back to step 0 -> the holding id its copies are written under until its activation
  for (const job of jobs) {
    const R = Number(job.r), until = job.state === "seeding" ? now : Number(job.s);
    const reason = st(db, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(R) ? "receipt-revoked" : "receipt-content";
    const bundles = new Set<string>();
    for (const row of st(db, "SELECT node FROM memory_revoke_frontier WHERE revoke_id=? AND seq>=0").all(R)) {
      const node = decodeNode(String(row.node));
      if (node?.kind === "receipt") bundles.add(node.bundleId);
    }
    for (const row of st(db, "SELECT thread_id AS k FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>='b:' AND thread_id<'b;'").all(R)) bundles.add(String(row.k).slice(2));
    for (const b of bundles) rows(R, b, until, reason);
    copiesOf(R, until, reason);
    // a non-fold seeding bulk is never walked by this build: its older nodes go once its receipts and its hidden spans' copies hold rows (the
    // copy step below), so its activation ends it 'done' and the next open finds nothing owed (a fold bulk keeps its nodes: it is walked as before)
    if (job.state === "seeding" && !st(db, "SELECT 1 AS x FROM memory_revoke_jobs WHERE revoke_id=? AND json_extract(root,'$.cause')='fold'").get(R) && st(db, "SELECT 1 AS x FROM memory_revoke_frontier WHERE revoke_id=? LIMIT 1").get(R)) {
      if (!(reseed ??= restartSeedStepZero(db))) seeded.push(R);
      else {
        // set back to step 0: until the reseed's roots write R's copies again, the owner's own turn (no window, deny-read.ts:390-391, :718-720)
        // would read an unwalked copy's own source and record shown. The copy step below writes them under a 'done' holding id of R's reader
        // class; the slice that activates the seed deletes them (lineage-backfill.ts activateSeeds), so a copy the bound frees is not kept
        const H = Number(st(db, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
        settleFault?.();
        st(db, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'done','','done')").run(H, JSON.stringify({ kind: "bulk", cause: "reseed-hold", of: R }), now, now);
        if (st(db, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(R)) st(db, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(H);
        // M18d H1 (DESIGN-M18d v5.2): R's point and object rows move under H too. A downgrade to 13 over this seed wrote a line mark for every
        // generated line under R's still-unbounded range (deny-rule-migrate.ts lineFromRange) and the re-upgrade kept it; the reseed writes R's
        // own rows again under the bound, and activation deletes H's, so a clean later line is shown again while every row keeps denying
        // until then (new ids: no key clash)
        for (const table of ["memory_deny_point", "memory_deny_object"]) st(db, `UPDATE ${table} SET revoke_id=? WHERE revoke_id=?`).run(H, R);
        held.set(R, H);
      }
      st(db, "DELETE FROM memory_revoke_frontier WHERE revoke_id=?").run(R);
    }
  }
  // 0 audience class (FABLE :13670 H1, :13828 F1, MAIN-RULING :13841): every 'revoked' receipt with an output gets the three rows under one
  // new audience-only id, once (its point row carries RECEIPT_UPGRADE). An older row is not trusted: the walk wrote the first output's point
  // and queued its range apart, and a fold may have copied that range node (ASTRA 694c840928 High 2). This covers an audience job's unwalked
  // receipt nodes and 'b:' visits, and a receipt visited and then folded (no receipt node left, revoke-fold.ts:223-236)
  let F = 0;
  for (const row of st(db, "SELECT d.bundle_id AS b FROM memory_disclosures d JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id WHERE d.state='revoked'").all()) {
    const start = receiptStart(db, String(row.b));
    if (!start || st(db, "SELECT 1 AS x FROM memory_deny_point WHERE thread_id=? AND lsn=? AND reason=? LIMIT 1").get(start.threadId, start.firstLsn, RECEIPT_UPGRADE)) continue;
    if (!F) {
      F = Number(st(db, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
      st(db, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'done','','done')").run(F, JSON.stringify({ kind: "bulk", cause: "upgrade-receipts" }), now, now);
      st(db, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(F);
    }
    rows(F, String(row.b), now, RECEIPT_UPGRADE);
  }
  if (F) copiesOf(F, now, RECEIPT_UPGRADE);
  // 0 copies (MAIN-RULING :21877 (1), ASTRA r63 precheck High, r63 BLOCK astra2.out:3683): an older build marked the lines it hid and left
  // their mirrored copies to its walk, which ends here unwalked; every span an owed job or a seeding bulk whose walk step 0 dropped hid takes
  // its copies' point rows, as at each commit site of this build. A range the 64-row merge took into the sticky coalesced row of its class
  // (revoke-marker.ts coalesceRanges) keeps no trace of its job (a turn range has no point either), so every coalesced row (one per chat and
  // class, a span hidden already) takes its copies' rows: the content row's under -1; the audience row's under an audience-only id, as the
  // receipts' above, since a point under -2 is a content mark to the owner's reader (deny-read.ts:399, ASTRA r65 High)
  const owedJob = "(j.state IN ('active','quarantined','folded') OR j.revoke_id IN (SELECT value FROM json_each(?)))", ids = JSON.stringify([...seeded, ...held.keys(), ...held.values()]);
  if (held.size) st(db, "UPDATE memory_lineage_cert SET cursor=json_set(cursor,'$.hold',json(?)) WHERE id=1").run(JSON.stringify([...held.values()]));
  for (const row of st(db, `SELECT r.revoke_id AS r,r.thread_id AS t,r.from_lsn AS f,r.until_turn_lsn AS u,r.reason AS why FROM memory_deny_range r JOIN memory_revoke_jobs j ON j.revoke_id=r.revoke_id WHERE ${owedJob} UNION ALL SELECT p.revoke_id,p.thread_id,p.lsn,p.lsn,p.reason FROM memory_deny_point p JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id WHERE ${owedJob}
    UNION ALL SELECT revoke_id,thread_id,from_lsn,until_turn_lsn,reason FROM memory_deny_range WHERE revoke_id IN (-1,${AUDIENCE_COALESCED})`).all(ids, ids)) {
    const why = String(row.why);
    if (Number(row.r) === AUDIENCE_COALESCED && !F) {
      F = Number(st(db, "SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
      st(db, "INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,?,?,'done','','done')").run(F, JSON.stringify({ kind: "bulk", cause: "upgrade-coalesced-audience" }), now, now);
      st(db, "INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(F);
    }
    writeCopies(db, Number(row.r) === AUDIENCE_COALESCED ? F : held.get(Number(row.r)) ?? Number(row.r), String(row.t), Number(row.f), Number(row.u), why.endsWith(BOUNDED_RANGE) ? why.slice(0, -BOUNDED_RANGE.length) : why, undefined, chats);
  }
  // the chat deletions and Forgets an older build saved and did not finish, read before step 1 ends them
  const cut = st(db, "SELECT revoke_id AS r,started_lsn AS s,kind,root FROM memory_revoke_jobs WHERE state IN ('active','quarantined','folded') AND kind IN ('thread','memory') ORDER BY revoke_id").all();
  // 1. owed jobs end 'done' (frontier and reached rows stay: dead, read by nothing, step 3)
  st(db, "UPDATE memory_revoke_jobs SET state='done',phase='done' WHERE state IN ('active','quarantined','folded')").run();
  // 2. every pending window goes, except a 'seeding' bulk's (step 6: its window ends at its activation) and the schema's own gate rows (<= 0)
  for (const table of ["memory_deny_pending", "memory_deny_pending_scope"]) st(db, `DELETE FROM ${table} WHERE revoke_id>0 AND revoke_id NOT IN (SELECT revoke_id FROM memory_revoke_jobs WHERE state='seeding')`).run();
  // 3. the walk that ended above was to mark the replies made with those words: they are written here as a deletion or a Forget on this build
  // writes them at its commit (MAIN r362, r391, r409, DELCHATMIDUPDATE): a deleted chat's words go to no other bot, a forgotten item's to no
  // reader. In the settle's own transaction: cut here, the next start does it. The revoked receipts are read once for all jobs, not once per job
  const gone = new Map<string, number>(), forgets: Array<{ R: number; kind: "record" | "source"; id: string; version: number; now: number }> = [];
  let unread = 0;
  for (const job of cut) {
    let root: { cause?: unknown; threadId?: unknown; ref?: { kind?: unknown; id?: unknown; version?: unknown } | null } | null = null;
    try { root = JSON.parse(String(job.root)); } catch { /* counted below */ }
    if (!root || typeof root !== "object") { unread++; continue; }
    const ref = root.ref;
    if (job.kind === "thread" && root.cause === "delete-conversation" && typeof root.threadId === "string") gone.set(root.threadId, Number(job.s));
    if (job.kind === "memory" && root.cause === "forget" && ref && (ref.kind === "record" || ref.kind === "source") && typeof ref.id === "string")
      forgets.push({ R: Number(job.r), kind: ref.kind, id: ref.id, version: ref.kind === "record" ? Number(ref.version ?? 0) : 0, now: Number(job.s) });
  }
  if (unread) console.warn(`[memory] settle: ${unread} unfinished chat deletion(s) or Forget(s) of an older version could not be read; skipped`);
  if (cut.length) settleFault?.();
  // each deletion with its own lsn, so a reply begun after one of them is not taken for older because of a later one
  // shortcut: past 8 unfinished deletions they share the newest lsn, one read of the receipts for all; split them when a read can say which chat it found
  if (gone.size > 8) writeDeletedChatReplies(db, [...gone.keys()], Math.max(...gone.values()));
  else for (const [chat, at] of gone) writeDeletedChatReplies(db, [chat], at);
  const citers = new Map<string, RevokedCiters>();
  for (const f of forgets) writeCitingReplies(db, f.R, f.kind, f.id, f.version, f.now, "forget", id => {
    let of = citers.get(f.kind);
    if (!of) citers.set(f.kind, of = revokedCiters(db, f.kind, forgets.filter(one => one.kind === f.kind).map(one => one.id)));
    return of(id);
  });
  bumpDenyGeneration(db);
  return Number(st(db, "SELECT total_changes() AS n").get()!.n) - c0;
}
