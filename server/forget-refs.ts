// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE FORGET FENCE'S RECORD AND ITS ONE READ FILTER (DESIGN-FORGET-FENCE-1216, ADDENDUM 3-4 as ruled by cl-arb-fence).
// Owners: this module, its record and its filter = MC63 (cl-fencebuild1); the word Forget that writes the record = q1025-memraw-forget
// (message-db.ts forgetSpansInMessages); the engine readers that call the filter = their own modules' owners (named at each call).
// OPEN NO-OWNER: none.
//
// A word Forget never rewrites what the owner sees: the chat lines, card answers, summary and titles stay byte-identical (Sean's locked
// sentence: "Your chats are not changed: delete a chat to remove its messages"). What it does instead is record, by id only, every row the
// old rewrite touched and every chat or card whose title it matched; every reader that builds engine or bot input leaves a recorded row
// out whole and gives a recorded title as a neutral label. No word is stored here.
//
// Where: rows of messages.db's transcript_index_state (name, done, cursor, skipped), the table 1.0.25 already carries. A new table would be
// refused by 1.0.25's restore inspection (installation-database-snapshot.ts inspectInstallationSchema: every object must be one the harness
// creates), so a step back to 1.0.25 and forward again would lose the record or refuse the backup (ADDENDUM 4 item 5, MAIN 11:20Z).
// Each ref is one row: name = "forget_ref:" + thread id + U+0001 + kind + U+0001 + id, done = 1, cursor = when it was recorded, skipped = 0.
// The rows are written in the Forget's own messages.db transaction and removed only with the chat they belong to (deleteThread).
import type { DatabaseSync } from "node:sqlite";

// "send": an owner_sends row (id = "q:" + its queue_id, never its reusable seq: fencefix1 item 5) the Forget held for the owner: the durable Forget hold (DESIGN ADDENDUM 2 item 2). It is never
// sent, re-queued or counted as waiting again; a Send again on it runs nothing (send-store.ts forgetHeld).
export type ForgetRefKind = "message" | "chat" | "card" | "send" | "request";
export interface ForgetRef { kind: ForgetRefKind; threadId: string; id: string }

const PREFIX = "forget_ref:";
const SEP = "\u0001";
/** The neutral label an engine reads for a recorded chat or card title (ADDENDUM 3 item 2). */
export const NEUTRAL_LABEL: Readonly<Record<Exclude<ForgetRefKind, "message" | "send" | "request">, string>> = { chat: "a chat", card: "a card" };

const nameOf = (ref: ForgetRef) => `${PREFIX}${ref.threadId}${SEP}${ref.kind}${SEP}${ref.id}`;
const threadLow = (threadId: string) => `${PREFIX}${threadId}${SEP}`;
const threadHigh = (threadId: string) => `${PREFIX}${threadId}\u0002`;
const ALL_HIGH = "forget_ref;"; // the first name after every "forget_ref:" name
/** A database without transcript_index_state has recorded nothing; any other failure is thrown to the reader, which fails closed. */
function absentAsNone<T>(read: () => T[]): T[] {
  try { return read(); } catch (error) { if (/no such table: transcript_index_state/.test(String((error as Error)?.message))) return []; throw error; }
}
const hasTable = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transcript_index_state'").get());

/** Record `refs` (inside the caller's transaction: the Forget's own). Idempotent. */
export function recordForgetRefs(db: DatabaseSync, refs: readonly ForgetRef[], now = Date.now()): number {
  if (!refs.length) return 0;
  // the table exactly as every build since 1.0.2 makes it (message-tables.ts): a handle that has not made it yet (a send store's own file)
  db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID");
  const add = db.prepare("INSERT OR IGNORE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, ?, 0)");
  let added = 0;
  for (const ref of refs) if (ref.threadId && ref.id) added += Number(add.run(nameOf(ref), now).changes);
  return added;
}

/** Remove every ref of a deleted chat. Called only inside the delete's own transaction (message-db.ts deleteThread, the one transaction that
 * deletes message rows: a single message or card is never deleted on its own). */
export function dropForgetRefs(db: DatabaseSync, threadId: string): void {
  if (!hasTable(db)) return;
  db.prepare("DELETE FROM transcript_index_state WHERE name >= ? AND name < ?").run(threadLow(threadId), threadHigh(threadId));
}

/** What a chat's engine readers must leave out: its recorded message ids, card ids, and whether its own title was named. */
export interface ForgottenForEngine {
  readonly any: boolean;
  /** a recorded row: left out of engine and bot input whole */
  message(id: string): boolean;
  /** a recorded card: its title reads as the neutral label */
  card(id: string): boolean;
  /** the chat's own title was named */
  readonly chat: boolean;
  /** an owner_sends row (by its hold key, send-store.ts sendHoldKey) under a Forget hold */
  send(key: string): boolean;
}
const NOTHING: ForgottenForEngine = { any: false, message: () => false, card: () => false, chat: false, send: () => false };

/** Owner display only. Match the engine's exact message refs and deny-read's point and open turn range.
 * A policy change, deleted chat or other denial is not an owner Forget. */
export function forgottenReplies(db: DatabaseSync, threadId: string, ids: string[]): Set<string> {
  const prefix = nameOf({ kind: "message", threadId, id: "" });
  // Sweep starts and replies in LSN order. At equal LSN the reply comes first (the range is open).
  const rows = db.prepare(`SELECT j.value AS id, l.lsn AS position, coalesce(l.turn_lsn,0) AS turn,
      EXISTS (SELECT 1 FROM transcript_index_state WHERE name=?||j.value)
      OR EXISTS (SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?||j.value
                   AND reason IN ('owner-forget','forgotten-supporting-source'))
      OR EXISTS (SELECT 1 FROM memory_deny_point WHERE thread_id=? AND lsn=l.lsn AND reason GLOB 'forget*') AS marked
    FROM json_each(?) j
    LEFT JOIN memory_line_lineage l INDEXED BY memory_line_lineage_msg
      ON l.thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND l.message_id=j.value
    UNION ALL
    SELECT NULL, from_lsn, until_turn_lsn, 0 FROM memory_deny_range
      WHERE thread_id=? AND (reason GLOB 'forget*' OR reason GLOB 'kept:forget*')
    ORDER BY position, id DESC`)
    .all(prefix, `message:${threadId}:`, threadId, JSON.stringify(ids), threadId, threadId);
  const forgotten = new Set<string>();
  let until = -Infinity;
  for (const row of rows) {
    if (row.id === null) until = Math.max(until, Number(row.turn));
    else if (row.marked || Number(row.turn) < until) forgotten.add(String(row.id));
  }
  return forgotten;
}

/** THE read filter (ADDENDUM 3 item 3): every engine and bot reader of a chat asks it. One indexed range read of the chat's refs (no schema
 * probe first: a missing table answers "nothing recorded", any other failure is thrown to the reader, which fails closed). */
export function forgottenForEngine(db: DatabaseSync, threadId: string): ForgottenForEngine {
  if (!threadId) return NOTHING;
  const rows = absentAsNone(() => db.prepare("SELECT name FROM transcript_index_state WHERE name >= ? AND name < ?").all(threadLow(threadId), threadHigh(threadId)) as Array<{ name: string }>);
  if (!rows.length) return NOTHING;
  const messages = new Set<string>(), cards = new Set<string>(), sends = new Set<string>();
  let chat = false;
  const low = threadLow(threadId).length;
  for (const { name } of rows) {
    const rest = String(name).slice(low), cut = rest.indexOf(SEP);
    if (cut < 0) continue;
    const kind = rest.slice(0, cut), id = rest.slice(cut + 1);
    if (kind === "message") messages.add(id);
    else if (kind === "card") cards.add(id);
    else if (kind === "chat") chat = true;
    else if (kind === "send") sends.add(id);
  }
  return { any: true, message: id => messages.has(id), card: id => cards.has(id), chat, send: key => sends.has(key) };
}

/** SQL for "this row is under a Forget hold", for a pruner's keep list (Astra fenceg3 High 3): a held owner_sends row or room request is never
 * pruned, so a stale Send again of its send id still finds the hold. `threadExpr`/`idExpr` are column expressions of the row (a send's id is
 * its hold key, send-store.ts sendHoldKey); the caller checks the table exists (forgetRefsTable). Rows held this way have no words left. */
export function forgetHeldSql(kind: "send" | "request", threadExpr: string, idExpr: string): string {
  return `EXISTS (SELECT 1 FROM transcript_index_state WHERE name = '${PREFIX}' || ${threadExpr} || char(1) || '${kind}' || char(1) || ${idExpr})`;
}
export const forgetRefsTable = hasTable;

/** Whether the owner_sends row with hold key `key` (send-store.ts sendHoldKey) of `threadId` is under a Forget hold (one indexed point read). */
export function forgetHeldSend(db: DatabaseSync, threadId: string, key: string): boolean {
  return Boolean(threadId && key) && absentAsNone(() => db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").all(nameOf({ kind: "send", threadId, id: key }))).length > 0;
}

/** fencefix1 item 5: a hold an earlier build keyed by seq is re-keyed (`keyOf`: the hold key of the row that holds that seq now, or null when
 * that row cannot be the one it held: none, or one created after the hold was recorded at `at`, a reused number). The old ref goes either
 * way. Runs once per database handle (send-store.ts initializeOwnerSends), in its schema step. */
export function rekeySeqSendHolds(db: DatabaseSync, keyOf: (threadId: string, seq: number, at: number) => string | null): void {
  const rows = absentAsNone(() => db.prepare("SELECT name, cursor FROM transcript_index_state WHERE name >= ? AND name < ?").all(PREFIX, ALL_HIGH) as Array<{ name: string; cursor: number }>);
  for (const { name, cursor } of rows) {
    const parts = String(name).slice(PREFIX.length).split(SEP);
    if (parts.length !== 3 || parts[1] !== "send" || !/^\d+$/.test(parts[2]!)) continue;
    const key = keyOf(parts[0]!, Number(parts[2]), Number(cursor));
    db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(name);
    if (key) db.prepare("INSERT OR IGNORE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, ?, 0)").run(nameOf({ kind: "send", threadId: parts[0]!, id: key }), Number(cursor));
  }
}


/** Whether the room_requests row `id` (recorded under its root chat `threadId`) is under a Forget hold (one indexed point read). */
export function forgetHeldRequest(db: DatabaseSync, threadId: string, id: string): boolean {
  return Boolean(threadId && id) && absentAsNone(() => db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").all(nameOf({ kind: "request", threadId, id }))).length > 0;
}

/** One engine build's view of the record (working-context: a block names many chats, each line and label asks): a single indexed probe for
 * any ref at all, asked only when a reader first asks, then at most one range read per chat. A build with nothing recorded costs one read;
 * a build that never asks costs none (a scheduled run). The scope lives for one synchronous build only: a Forget committing later is read
 * by the next build. */
export function forgetRefsScope(db: DatabaseSync): (threadId: string) => ForgottenForEngine {
  let any: boolean | undefined;
  const seen = new Map<string, ForgottenForEngine>();
  return threadId => {
    if (!threadId) return NOTHING;
    any ??= absentAsNone(() => db.prepare("SELECT name FROM transcript_index_state WHERE name >= ? AND name < ? LIMIT 1").all(PREFIX, ALL_HIGH)).length > 0;
    if (!any) return NOTHING;
    let found = seen.get(threadId);
    if (!found) seen.set(threadId, found = forgottenForEngine(db, threadId));
    return found;
  };
}

/** The rows of one chat an engine may read: the recorded ones left out whole, the rest in order. */
export function withoutForgotten<T extends { id?: string }>(db: DatabaseSync, threadId: string, rows: readonly T[]): T[] {
  const forgotten = forgottenForEngine(db, threadId);
  return forgotten.any ? rows.filter(row => typeof row.id !== "string" || !forgotten.message(row.id)) : [...rows];
}

/** A chat's or card's title as an engine reads it: the neutral label when it was named by a Forget, or when it is the chat's automatic title
 * cut from a recorded first line (ADDENDUM 4 item 2); otherwise the title. The owner always sees the real title. */
export function engineTitle(db: DatabaseSync, threadId: string, kind: "chat" | "card", title: string, options: { cardId?: string; firstLineId?: string } = {}): string {
  return engineTitleOf(forgottenForEngine(db, threadId), kind, title, options);
}
/** The same rule on a chat's refs already read (a scoped reader, forgetRefsScope). */
export function engineTitleOf(forgotten: ForgottenForEngine, kind: "chat" | "card", title: string, options: { cardId?: string; firstLineId?: string } = {}): string {
  if (!forgotten.any) return title;
  if (kind === "chat" && (forgotten.chat || (options.firstLineId !== undefined && forgotten.message(options.firstLineId)))) return NEUTRAL_LABEL.chat;
  if (kind === "card" && options.cardId !== undefined && forgotten.card(options.cardId)) return NEUTRAL_LABEL.card;
  return title;
}
