// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Write-time privacy: which lines a memory receipt produced (STORAGE-AUDIT 3; Sean approved 2026-10-12 as the design, replacing the receipt
// output table for write-time).
//
// A receipt's outputs are the lines of its thread from its first output on: memory_receipt_lines holds, per receipt, its thread, that
// starting position and its engine session (interned in memory_session_no). It is written when the receipt's first output is linked (and
// by U1 for the history, from the RC's output index). A receipt revoke is exact and flat: one line node at the first output (its
// positional range covers every later line of the thread that could rest on the receipt, the session's continuations included) and the
// session reset, and the revoke's pending window starts there. Nothing in the write-time model reads memory_disclosure_outputs (the RC's
// read-time judge still does until S6, which drops the table and its JSON column).
//
// Every path that turns a receipt 'revoked' (settings, restore, bookkeeping, the dispatch checks) goes through the v10 trigger
// memory_receipt_flip into memory_receipt_flips; readers hold the receipt's lines "checking" from its first output (deny-read.ts) until
// drainReceiptFlips commits it as a root of that drain's one audience bulk revoke (run first in every marker slice).
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { accountedPrepare } from "./release-budget.ts";
import { ensureThreadNo, threadIdOf } from "./thread-no.ts";
import type { SessionKey } from "./lineage-types.ts";
import { sessionKeyOf } from "./session-incarnation.ts";

/** The session's interned number, taken now when it has none. */
function ensureSessionNo(db: DatabaseSync, session: SessionKey): number {
  const held = accountedPrepare(db, "SELECT no FROM memory_session_no WHERE thread_id=? AND driver_instance=? AND native_session=?").get(session.threadId, session.driverInstance, session.nativeSession);
  if (held) return Number(held.no);
  return Number(accountedPrepare(db, "INSERT INTO memory_session_no(thread_id,driver_instance,native_session,no) VALUES(?,?,?,(SELECT coalesce(max(no),0)+1 FROM memory_session_no)) RETURNING no")
    .get(session.threadId, session.driverInstance, session.nativeSession)!.no);
}

/** A receipt's output at `lsn` in `threadId`: the receipt's range starts at its earliest output; its session is recorded when known. */
export function noteReceiptOutput(db: DatabaseSync, bundleId: string, threadId: string, lsn: number, session?: { driverInstance: string; nativeSession: string | null }): void {
  const sessionNo = session?.nativeSession ? ensureSessionNo(db, sessionKeyOf(threadId, session.driverInstance, session.nativeSession)) : null;
  accountedPrepare(db, "INSERT INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,?) ON CONFLICT(bundle_id) DO UPDATE SET first_lsn=min(first_lsn,excluded.first_lsn),session_no=coalesce(excluded.session_no,session_no)")
    .run(bundleId, ensureThreadNo(db, threadId), lsn, sessionNo);
}

/** Queues a receipt that was already revoked when its first output was linked, exactly as the trigger memory_receipt_flip queues one that
 * had its range (schema.ts): the drain then commits it, and its lines are withheld from an audience as any revoked receipt's are. */
export function queueLateReceiptFlip(db: DatabaseSync, bundleId: string): void {
  accountedPrepare(db, "INSERT OR IGNORE INTO memory_receipt_flips(thread_no,first_lsn,bundle_id) SELECT thread_no,first_lsn,bundle_id FROM memory_receipt_lines WHERE bundle_id=?").run(bundleId);
}

/** The engine session a receipt was bound to (bindMemoryDisclosureSession), once it is known. */
export function noteReceiptSession(db: DatabaseSync, bundleIds: readonly string[], session: SessionKey): void {
  const no = ensureSessionNo(db, session);
  for (const bundleId of bundleIds) accountedPrepare(db, "UPDATE memory_receipt_lines SET session_no=? WHERE bundle_id=?").run(no, bundleId);
}

// prepared once per connection (as thread-no.ts): a Forget asks this for every receipt citing the item (revoke-commit.ts writeCitingReplies),
// inside the owner's request
const starts = new WeakMap<DatabaseSync, StatementSync>();
/** Where a receipt's outputs start and its session, or null when it produced no output (a receipt revoke then resets its session only). */
export function receiptStart(db: DatabaseSync, bundleId: string): { threadId: string; firstLsn: number; session: SessionKey | null } | null {
  let start = starts.get(db);
  if (!start) starts.set(db, start = accountedPrepare(db, "SELECT r.thread_no,r.first_lsn,s.thread_id AS st,s.driver_instance AS d,s.native_session AS n FROM memory_receipt_lines r LEFT JOIN memory_session_no s ON s.no=r.session_no WHERE r.bundle_id=?"));
  const row = start.get(bundleId);
  if (!row) return null;
  const threadId = threadIdOf(db, Number(row.thread_no));
  if (threadId === null) return null;
  const session = typeof row.d === "string" && typeof row.n === "string" ? sessionKeyOf(String(row.st), row.d, row.n) : null;
  return { threadId, firstLsn: Number(row.first_lsn), session };
}

/** Most flips one drain commits: one drain is one audience bulk revoke (revoke-commit.ts drainFlipsIntoBulk), so 122 flips from one
 * install-wide revoke are one walk, not 122 (1.0.3 revoke storm, M5). */
export const FLIP_DRAIN_MAX = 1024;
/** Commits up to `limit` queued flips as receipt roots (the caller's transaction), oldest first, stopping at the first flip `fits` says the
 * slice's write budget has no room for (`first`: nothing was committed yet). Each flip row is deleted in the transaction that committed
 * it, so a crash replays it. Returns how many it committed. */
export function drainReceiptFlips(db: DatabaseSync, commit: (bundleId: string) => void, limit = 64, fits: (bundleId: string, first: boolean) => boolean = () => true): number {
  let done = 0;
  for (const row of accountedPrepare(db, "SELECT thread_no,first_lsn,bundle_id FROM memory_receipt_flips LIMIT ?").all(limit)) {
    if (!fits(String(row.bundle_id), done === 0)) break;
    commit(String(row.bundle_id));
    accountedPrepare(db, "DELETE FROM memory_receipt_flips WHERE thread_no=? AND first_lsn=? AND bundle_id=?").run(Number(row.thread_no), Number(row.first_lsn), String(row.bundle_id));
    done++;
  }
  return done;
}

/** Wakes the marker after a flip (memory-revocation.ts sets it while its module is evaluated). A `var` with no initializer, as revoke-marker.ts
 * drainFlips: a process that enters this module first evaluates memory-revocation.ts inside its import cycle, so the set lands before this
 * line runs, when a `let` is still in its temporal dead zone (ReferenceError at load) and an initializer would later drop the value. */
// eslint-disable-next-line no-var
var wake: (() => void) | undefined;
export function setFlipWake(next: () => void): void { wake = next; }
export function wakeFlipMarker(): void { wake?.(); }
