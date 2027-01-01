// SPDX-License-Identifier: AGPL-3.0-or-later
// A counter for "the messages table changed". The Inbox answer is memoised
// against it (inbox.ts), and the live-events stream announces it so the
// sidebar and tray stop asking every 5 s. Bumped by every writer in
// message-db.ts and by the Inbox's own read/snooze/clear marks.
import type { DatabaseSync } from "node:sqlite";
import type { Message } from "./store.ts";

let version = 0;
const listeners = new Set<() => void>();

export const messagesVersion = () => version;

export function bumpMessagesVersion(): void {
  version++;
  for (const listener of listeners) { try { listener(); } catch { /* a listener never blocks a write */ } }
}

/** Returns an unsubscribe function. Listeners run synchronously inside the write path: keep them to scheduling a timer. */
export function onMessagesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const INBOX_KINDS = new Set(["options", "secret", "connector", "mcpSignIn", "routine.run", "goal.run", "activity"]);
// A room summary has no sender. Its member and the provider turn together identify the reply.
// Keep the indexed turn expression identical to messages_turn, including the partial predicate.
export const replyMember = (alias: string) => `coalesce(json_extract(${alias}.json,'$.from.botId'),json_extract(${alias}.json,'$.roomReplyFailedBy'))`;
export const SAME_MEMBER = `${replyMember("c")} IS ${replyMember("m")}`;
export const SAME_REPLY = `c.thread_id=m.thread_id AND json_valid(c.json)
    AND json_extract(c.json,'$.turnId')=json_extract(m.json,'$.turnId') AND ${SAME_MEMBER}`;

// Seek user text in the covering index, then check the stored origin and turn markers by rowid.
export const OWNER_SEND = `c.role='user' AND c.kind='text' AND EXISTS (
  SELECT 1 FROM messages WHERE rowid=c.rowid AND json_valid(json)
    AND json_extract(json,'$.origin') IN ('desktop','companion')
    AND json_extract(json,'$.notTurnInput') IS NOT 1 AND json_extract(json,'$.automated') IS NOT 1
    AND json_extract(json,'$.automation') IS NULL AND json_extract(json,'$.routineRunPrompt') IS NULL
    AND json_extract(json,'$.calendarSeed') IS NOT 1 AND json_extract(json,'$.copyOf') IS NULL)`;

/** A send starts a new round. Within it, compare original row order even when settlement patches earlier text. */
export function bumpForMessage(db: DatabaseSync, threadId: string, message: Message): void {
  const { role, kind, tool, turnId } = message;
  const activity = role === "bot" && kind === "activity";
  // The projection has already decided whether this was a failed reply, a duplicate or just a tool step.
  const failed = activity && tool?.ok === false && db.prepare(
    "SELECT 1 FROM inbox_raw WHERE thread_id=? AND message_id=? AND status='failed'"
  ).get(threadId, message.id);
  const answered = role === "bot" && kind === "text" && message.turnSucceeded && turnId;
  if (role === "user" || answered || failed) {
    // A sign-in retry answers the same line under a new turn. Only that member's finished answer clears the connection.
    const settled = answered ? `(${SAME_REPLY} OR (i.kind_segment='connection' AND ${SAME_MEMBER}))` : SAME_REPLY;
    const removed = db.prepare(`DELETE FROM inbox_raw WHERE source_key IN (
      SELECT i.source_key FROM inbox_items i JOIN messages m ON m.rowid=i.source_row
      JOIN messages c ON c.thread_id=i.thread_id AND c.id=?
      WHERE i.thread_id=? AND i.kind='activity' AND i.status='failed' AND m.rowid<c.rowid
      AND ${role === "user" ? OWNER_SEND : settled}
    )`).run(message.id, threadId);
    if (removed.changes || failed) return bumpMessagesVersion();
  }
  if (role !== "bot") return;
  if (activity) {
    if (message.actorKind === "murage" && message.murage?.kind === "status" && typeof message.murage.digestDay === "string") bumpMessagesVersion();
    return;
  }
  if (INBOX_KINDS.has(kind) || (kind === "text" && message.artifactIds?.length)) bumpMessagesVersion();
}

/** Frames whose change moves an Inbox number without touching a message.
 *  Routine run RECORDS feed the roll-ups and the "connection to restore" rows,
 *  and those count in `decisions` (inbox.ts), so the badge must hear of them. */
export function frameChangesInbox(payload: Record<string, unknown>): boolean {
  return payload.kind === "routine.run" || payload.kind === "routine.deleted" || payload.kind === "routine.run.deleted";
}
