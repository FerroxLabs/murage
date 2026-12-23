// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (Sean, board :19883 and :20686 (D); MAIN r322): the owner deletes a chat. A reply in a KEPT chat or room that was made with the deleted
// chat's words stays for the owner, and for the bot that wrote it in its own direct chat with the owner. Every other bot, and every bot in a room
// (its own writer too: MAIN r324), is not handed it.
//
// The deletion's own transaction writes one point row per such reply under an audience-only revoke (revoke-commit.ts writeDeletedChatReplies),
// with the reason below. Audience readers refuse it like any audience mark. Content readers skip audience marks, and memory recall reads
// every bot as a content reader, so the reads that hand a stored line to a bot ask for this reason here.
//
// A chat deleted on 1.0.25 or older has no such row: its walk left full marks (a point, and a range over the later replies), which the kept-chat
// repair moved to the audience-only id -2 (s2rest-repair.ts). They count here as well (MOVED_MARK), so another bot, and every bot in a room,
// keeps the verdict it had on 1.0.25.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { memoryCaptureRoster } from "./capture-scope.ts";
import { AUDIENCE_COALESCED } from "./lineage-types.ts";
import { accountedPrepare } from "./release-budget.ts";

/** The reason of the point row. */
export const DELETED_CHAT_REPLY = "deleted-chat-reply";

/** The reason of the row the merge of audience-only ranges leaves under AUDIENCE_COALESCED (revoke-marker.ts coalesceRanges). */
export const COALESCED_AUDIENCE = "coalesced-audience";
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

/** Whether `author` (deletedChatReplyAuthorSql) says the line is kept from the reader: marked, and not its own reply. `ownBotId`: the reading bot
 * when the turn is its own direct chat with the owner, else null (kept from it whoever wrote it). A line that names no bot is the reply of the bot whose own chat it is in; when that is not known, it is kept from every bot. */
export function deletedChatReplyKeptFrom(ownBotId: string | null, threadId: string, author: unknown): boolean {
  if (author === null || author === undefined) return false;
  if (ownBotId === null) return true;
  if (author !== "") return author !== ownBotId;
  const roster = memoryCaptureRoster(), holder = roster.threadHolder?.(threadId);
  if (holder) return !(holder.kind === "bot" && holder.id === ownBotId);
  const own = roster.bots.find(bot => bot.id === ownBotId);
  return !(own && (own.threadId === threadId || own.tasks?.some(task => task.threadId === threadId)));
}

const reads = new WeakMap<DatabaseSync, StatementSync>();
/** Of these lines of one chat or room, the ones kept from the reader (`ownBotId` as above). */
export function deletedChatRepliesKeptFrom(db: DatabaseSync, ownBotId: string | null, threadId: string, messageIds: readonly string[]): Set<string> {
  if (!messageIds.length) return new Set();
  let read = reads.get(db);
  if (!read) reads.set(db, read = accountedPrepare(db, `SELECT j.value AS id,${deletedChatReplyAuthorSql("?1", "j.value")} AS author FROM json_each(?2) j`));
  return new Set(read.all(threadId, JSON.stringify(messageIds)).filter(row => deletedChatReplyKeptFrom(ownBotId, threadId, row.author)).map(row => String(row.id)));
}
