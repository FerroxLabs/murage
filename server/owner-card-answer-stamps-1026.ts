// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 F5 upgrade repair (MAIN r177(7), as reviewed on fix/1026-withheldc 340101a0d7). Owners: the F5 lane (q1026-withheldc, or q1026-withheldd per MAIN r182(2)) owns this repair and its boot call (index.ts); the stored note's
// writer stays index.ts syncOwnerWithheldNotes, its reader deny-read.ts (own-flag).
// Up to 1.0.26's fix, a card answer queued as a room send (sendId ask-<card>) was shown to the bot in its own turn as withheld, because
// its send was not submitted yet, and syncOwnerWithheldNotes stored withheldFromBots=true on the owner's row; the stored note then kept
// the line withheld in every later turn. This clears ONLY such notes. A note is this bug's when ALL hold: the row is the owner's own
// line (not a copy) in a room; it carries the plain true note (never "forgotten" or "checking"); the send store links it to a card-answer
// send that was submitted or arrived in the room, so no send exclusion stands, and that send is proven a card answer, not a client id that only starts with ask-:
// the card message ask-<card id> names is in the same room and records that send as its answer (index.ts answerAsSendReply card.sendId); no Forget of the line, its source or its chat; and the deny read with
// the stored note left out shows the line. Every other note, a stopped or refused send's, a deny's and every Forget's, stays as stored.
import type { DatabaseSync } from "node:sqlite";
import { denyLookup } from "./memory/deny-read.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { messageSourceForgotten } from "./memory/replay-lineage.ts";

export interface StampRepairDeps {
  db: DatabaseSync;
  isRoomThread: (threadId: string) => boolean;
  clear: (threadId: string, messageId: string) => void;
  /** send-attempt-state.ts arrivedInRoom */
  arrived: (attemptId: string) => void;
}

/** A card answer already written into its room while its send still waits for a bot (busy, engine off, limit) reads as any line of the room.
 * New lines get that from the commit that writes them; this gives it to the ones an earlier build stored. Left out as stored: a send that
 * ended or is stopping, a line stopped at a restart (its stop row restart-stop-<root>, index.ts writeRoomStopLine, found by the root the line
 * itself keeps: the request row is pruned after 30 days), a line that names no root, and every Forget. */
function readWaitingAnswers({ db, isRoomThread, arrived }: StampRepairDeps): void {
  try {
    const rows = db.prepare(`SELECT a.attempt_id AS attemptId, a.thread_id AS threadId, a.message_id AS messageId FROM send_attempts a
    JOIN messages m ON m.thread_id=a.thread_id AND m.id=a.message_id
    WHERE a.send_id LIKE 'ask-%' AND a.phase NOT IN ('terminal','stopping') AND a.delivery<>'submitted' AND a.replay_policy<>'allow'
      AND m.role='user' AND json_valid(m.json) AND json_extract(m.json,'$.copyOf') IS NULL AND json_extract(m.json,'$.sendId')=a.send_id
      AND EXISTS (SELECT 1 FROM messages c WHERE c.thread_id=a.thread_id AND c.id=substr(a.send_id,5) AND c.role<>'user' AND json_valid(c.json)
        AND json_extract(c.json,'$.card.sendId')=a.send_id)
      AND json_type(m.json,'$.requestId')='text' AND NOT EXISTS (SELECT 1 FROM messages s WHERE s.thread_id=a.thread_id
        AND s.id=substr('restart-stop-'||json_extract(m.json,'$.requestId'),1,160))`).all() as Array<{ attemptId: string; threadId: string; messageId: string }>;
    for (const { attemptId, threadId, messageId } of rows) {
      if (!isRoomThread(threadId) || forgottenForEngine(db, threadId).message(messageId) || messageSourceForgotten(threadId, messageId)) continue;
      arrived(attemptId);
    }
  } catch (error) {
    console.warn(`[owner-stamps] waiting card answers left as stored: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Returns how many notes were cleared. Bounded by the card-answer sends on record, each joined to its row by primary key. Never throws:
 * a row that cannot be read or judged keeps its note as stored (fail closed), and a failed scan clears nothing, so a start never stops here. */
export function clearCardAnswerSendStamps(deps: StampRepairDeps): number {
  readWaitingAnswers(deps);
  const { db, isRoomThread, clear } = deps;
  let rows: Array<{ threadId: string; messageId: string }>;
  try {
    rows = db.prepare(`SELECT a.thread_id AS threadId, a.message_id AS messageId FROM send_attempts a
    JOIN messages m ON m.thread_id=a.thread_id AND m.id=a.message_id
    WHERE a.message_id IS NOT NULL AND a.send_id LIKE 'ask-%' AND (a.delivery='submitted' OR a.replay_policy='allow') AND m.role='user' AND json_valid(m.json)
      AND json_type(m.json,'$.withheldFromBots')='true' AND json_extract(m.json,'$.copyOf') IS NULL
      AND json_extract(m.json,'$.sendId')=a.send_id
      AND EXISTS (SELECT 1 FROM messages c WHERE c.thread_id=a.thread_id AND c.id=substr(a.send_id,5) AND c.role<>'user' AND json_valid(c.json)
        AND json_extract(c.json,'$.card.sendId')=a.send_id)
      AND NOT EXISTS (SELECT 1 FROM send_replay_exclusions e WHERE e.thread_id=a.thread_id AND e.message_id=a.message_id)`).all() as Array<{ threadId: string; messageId: string }>;
  } catch (error) {
    console.warn(`[owner-stamps] card-answer notes left as stored: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
  let cleared = 0;
  for (const { threadId, messageId } of rows) {
    try {
      if (!isRoomThread(threadId)) continue;
      const forgotten = forgottenForEngine(db, threadId);
      if (forgotten.message(messageId) || messageSourceForgotten(threadId, messageId)) continue;
      const verdict = denyLookup(db, { threadId, lines: [{ messageId, author: "owner", withheldFromBots: false }] }, { audience: null, ownFlag: false }).get(messageId);
      if (verdict?.state !== "shown") continue;
      clear(threadId, messageId);
      cleared++;
    } catch (error) {
      console.warn(`[owner-stamps] a card-answer note left as stored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return cleared;
}
