// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (Sean, board :19883 and :20686 (D); MAIN r322, r466): the owner deletes a chat. A reply in a KEPT chat or room that was made with the deleted
// chat's words stays for the owner, who sees and finds it as before. No bot is handed it, the one that wrote it included, as on 1.0.25.
//
// The deletion's own transaction writes one point row per such reply under an audience-only revoke (revoke-commit.ts writeDeletedChatReplies),
// with the reason below. Audience readers refuse it like any audience mark. Content readers skip audience marks, and memory recall reads
// every bot as a content reader, so the reads that hand a stored line to a bot ask for this reason here.
//
// A chat deleted on 1.0.25 or older has no such row: its walk left full marks (a point, and a range over the later replies), which the kept-chat
// repair moved to the audience-only id -2 (s2rest-repair.ts). They count here as well (MOVED_MARK), so every bot
// keeps the verdict it had on 1.0.25.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { AUDIENCE_COALESCED } from "./lineage-types.ts";
import { accountedPrepare } from "./release-budget.ts";

/** The reason of the point row. */
export const DELETED_CHAT_REPLY = "deleted-chat-reply";

/** The reason of the row the merge of audience-only ranges leaves under AUDIENCE_COALESCED (revoke-marker.ts coalesceRanges). */
export const COALESCED_AUDIENCE = "coalesced-audience";
/** The cause of the revoke the step back writes the marks under (fullMarksForStepBack). An older build's own marks under it carry it as their reason. */
export const STEP_BACK = "deleted-chat-step-back";
/** Its revoke id (SQL), NULL when this file was never stepped back. */
export const STEP_BACK_REVOKE_SQL = `(SELECT revoke_id FROM memory_revoke_jobs WHERE kind='bulk' AND root='${JSON.stringify({ kind: "bulk", cause: STEP_BACK })}' LIMIT 1)`;
/** A point or range row the kept-chat repair moved. Every build writes a point or range under AUDIENCE_COALESCED for the merge above alone,
 * so any other reason there is a moved mark, one that bound every bot before the repair. */
export const MOVED_MARK = `revoke_id=${AUDIENCE_COALESCED} AND reason<>'${COALESCED_AUDIENCE}'`;

/** NULL when the line `thread`, `message` (SQL expressions) has no such mark, else the bot that wrote it ('' when the line names none).
 * A moved mark binds a generated line by the line test of deny-read.ts lookupPage; a line the owner or a person wrote it never bound. */
export const deletedChatReplyAuthorSql = (thread: string, message: string) => `(SELECT coalesce((SELECT json_extract(dcm.json,'$.from.botId') FROM messages dcm WHERE dcm.thread_id=${thread} AND dcm.id=${message}),'')
  FROM memory_thread_no dct CROSS JOIN memory_line_lineage dcl INDEXED BY memory_line_lineage_msg ON dcl.thread_no=dct.no AND dcl.message_id=${message}
  WHERE dct.thread_id=${thread} AND (EXISTS (SELECT 1 FROM memory_deny_point WHERE thread_id=${thread} AND lsn=dcl.lsn AND reason='${DELETED_CHAT_REPLY}')
    OR ((EXISTS (SELECT 1 FROM memory_deny_point WHERE thread_id=${thread} AND lsn=dcl.lsn AND ${MOVED_MARK})
        OR EXISTS (SELECT 1 FROM memory_deny_range WHERE thread_id=${thread} AND from_lsn<dcl.lsn AND until_turn_lsn>coalesce(dcl.turn_lsn,0) AND ${MOVED_MARK}))
      AND (dcl.turn_lsn IS NOT NULL OR NOT EXISTS (SELECT 1 FROM messages dcu WHERE dcu.thread_id=${thread} AND dcu.id=${message} AND dcu.role='user')))) LIMIT 1)`;

/** Whether `author` (deletedChatReplyAuthorSql) says the line is kept from a bot that reads: every marked line is, whoever wrote it. This is
 * the one place that decides it. The reading bot and the chat are passed by the readers; the rule does not look at them. */
export function deletedChatReplyKeptFrom(_ownBotId: string | null, _threadId: string, author: unknown): boolean {
  return author !== null && author !== undefined;
}

/** The step back to memory format 15 or lower (schema.ts downgradeMemorySchema 16 -> 15, inside its transaction). An older build shows a bot
 * every line that only an audience mark holds, so these marks bind every reader again there, as the marks an older build writes for a deleted
 * chat do: under one finished revoke of their own that is no audience revoke, one per file, so a second round trip adds nothing. The two reasons only this build writes take the older
 * build's, so the repair after the next update (s2rest-repair.ts MOVABLE, stepBack) moves them for the owner again. */
export function fullMarksForStepBack(db: DatabaseSync): number {
  const point = `reason='${DELETED_CHAT_REPLY}' OR (${MOVED_MARK})`, reason = `CASE WHEN reason IN ('${DELETED_CHAT_REPLY}','coalesced') THEN 'delete-conversation' ELSE reason END`;
  if (!db.prepare(`SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM memory_deny_point WHERE ${point}) OR EXISTS (SELECT 1 FROM memory_deny_range WHERE ${MOVED_MARK})`).get()) return 0;
  const root = JSON.stringify({ kind: "bulk", cause: STEP_BACK }), held = db.prepare(`SELECT ${STEP_BACK_REVOKE_SQL} AS r`).get()!.r;
  const R = Number(held ?? db.prepare("SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  if (!held) db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) SELECT ?,'bulk',?,next-1,next-1,'done','','done' FROM memory_lsn WHERE id=1").run(R, root);
  let moved = 0;
  for (const [table, columns, values, which, met] of [
    ["memory_deny_point", "thread_id,lsn,revoke_id,mark_lsn,reason", `thread_id,lsn,${R},mark_lsn,${reason}`, point, "NOTHING"],
    ["memory_deny_range", "thread_id,from_lsn,until_turn_lsn,revoke_id,reason", `thread_id,from_lsn,until_turn_lsn,${R},${reason}`, MOVED_MARK, "UPDATE SET until_turn_lsn=max(until_turn_lsn,excluded.until_turn_lsn)"],
  ] as const) {
    db.exec(`INSERT INTO ${table}(${columns}) SELECT ${values} FROM ${table} WHERE ${which} ON CONFLICT DO ${met}`);
    moved += Number(db.prepare(`DELETE FROM ${table} WHERE (${which}) AND revoke_id<>${R}`).run().changes);
  }
  return moved;
}

const reads = new WeakMap<DatabaseSync, StatementSync>(), seeks = new WeakMap<DatabaseSync, StatementSync>();
/** A memory file from before the marks (memory set aside: no such table, or one without the reason) holds none. */
const holdsMarks = (db: DatabaseSync) => Boolean(accountedPrepare(db, "SELECT 1 AS x FROM pragma_table_info('memory_deny_point') WHERE name='reason'").get());
/** Of these lines of one chat or room, the ones kept from a bot. */
export function deletedChatRepliesKeptFrom(db: DatabaseSync, ownBotId: string | null, threadId: string, messageIds: readonly string[]): Set<string> {
  if (!messageIds.length) return new Set();
  let read = reads.get(db);
  if (!read) { if (!holdsMarks(db)) return new Set(); reads.set(db, read = accountedPrepare(db, `SELECT j.value AS id,${deletedChatReplyAuthorSql("?1", "j.value")} AS author FROM json_each(?2) j`)); }
  return new Set(read.all(threadId, JSON.stringify(messageIds)).filter(row => deletedChatReplyKeptFrom(ownBotId, threadId, row.author)).map(row => String(row.id)));
}

/** A stored line as the callers below hold it. */
type ChatLine = { readonly id: string; readonly role: string; readonly copyOf?: unknown; readonly handoffFrom?: unknown; readonly handoffOf?: unknown; readonly actorKind?: string; readonly automation?: { readonly kind?: string } };
/** Not the words of the owner or of a person: a bot row, a copy, or a prompt another bot or Murage wrote (message-db.ts lineAuthor). */
const generated = (line: ChatLine) => line.role !== "user" || Boolean(line.copyOf || line.handoffFrom || line.handoffOf) || line.actorKind === "bot" || line.actorKind === "murage"
  || (line.actorKind === undefined && ["delegation", "ask", "card", "message"].includes(line.automation?.kind ?? ""));
/** Of these lines, the ones kept from the engine that runs in their chat. Never a line the owner wrote. A chat with no mark at all costs one
 * seek. When the read fails, every generated line is kept from it, and the turn goes on. */
export function repliesKeptFromChat(db: DatabaseSync, threadId: string, lines: readonly ChatLine[]): Set<string> {
  return keptFromChat(db, threadId, lines).kept;
}
/** The same rule for one line, with why: `unproven` when the read failed, so the line says it is still being checked and never that something was
 * deleted. Null when the line may be handed over. */
export function replyKeptFromChat(db: DatabaseSync, threadId: string, line: ChatLine): { withheld: true; unproven: boolean } | null {
  const { kept, unproven } = keptFromChat(db, threadId, [line]);
  return kept.size ? { withheld: true, unproven } : null;
}
function keptFromChat(db: DatabaseSync, threadId: string, lines: readonly ChatLine[]): { kept: Set<string>; unproven: boolean } {
  const ids = lines.filter(generated).map(line => line.id), none = { kept: new Set<string>(), unproven: false };
  if (!ids.length) return none;
  try {
    let seek = seeks.get(db);
    if (!seek) { if (!holdsMarks(db)) return none; seeks.set(db, seek = accountedPrepare(db, "SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM memory_deny_point WHERE thread_id=?1) OR EXISTS (SELECT 1 FROM memory_deny_range WHERE thread_id=?1)")); }
    return seek.get(threadId) ? { kept: deletedChatRepliesKeptFrom(db, null, threadId, ids), unproven: false } : none;
  } catch {
    return { kept: new Set(ids), unproven: true };
  }
}
