// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A restore fences a `done` owner send whose transcript line is committed but whose room turns were never
// created. Startup recovery does not fan such a root out: its words come back once as a restore-held chip,
// and only an explicit Send again (with the current restore generation) runs them.
import type { DatabaseSync } from "node:sqlite";

import { markOwnerWordsKept, OWNER_WORDS_KEPT, RESTORE_FANOUT_HELD } from "./room-requests.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import type { SendStore } from "./send-store.ts";

export interface FencedFanoutLine { id: string; role: string; kind?: string; text?: string | null; replyToId?: string | null; origin?: string; senderSubject?: string }

/** Makes the restore-held chip of every fenced root that has none yet. Returns how many chips were made.
 * A root whose chip was made is recorded as kept, so a chip the owner dismissed is never made again. */
export function holdFencedFanouts(db: DatabaseSync, sends: SendStore, linesOf: (threadId: string) => FencedFanoutLine[]): number {
  const rows = db.prepare(`SELECT id, group_id, COALESCE(target_thread_id, root_thread_id) AS thread, result_message_id, to_bot_id AS pin
    FROM room_requests WHERE verb='owner_send' AND state='done' AND outcome_note='${RESTORE_FANOUT_HELD}' AND COALESCE(refusal,'')<>'${OWNER_WORDS_KEPT}' ORDER BY created_at, id`)
    .all() as Array<{ id: string; group_id: string; thread: string; result_message_id: string | null; pin: string | null }>;
  let made = 0;
  for (const row of rows) {
    // fd-roomclose6-ARB S6: linesOf gives the rows from the thread's newest person line on (no row window). The owner line, found by its
    // id, is unanswered when it is that line and nothing after it is a reply: a Murage notice its fan-out wrote may follow it.
    const lines = linesOf(row.thread);
    const at = lines.findIndex((line) => line.id === row.result_message_id);
    const message = at < 0 ? undefined : lines[at];
    if (!message || message.role !== "user" || !message.text) continue;
    if (lines.slice(at + 1).some((line) => line.role === "user" || (line.kind ?? "text") === "text")) continue;
    try {
      sends.accept({
        kind: "group", ownerId: row.group_id, threadId: row.thread, text: message.text, status: "refused", notice: "refused", queueId: row.id,
        fingerprint: sendFingerprint(message.text, message.replyToId ?? undefined, "chat", row.pin ?? undefined),
        ...(message.replyToId ? { replyToId: message.replyToId } : {}), mode: "chat",
        // who typed the line: without it the Send again runs as a line of unknown origin, whose words the room then hides from its owner
        ...(message.origin ? { origin: message.origin } : {}),
        // q1026-h122-transcript: the held chip keeps its line's sender context, so Send again writes it in that context
        ...(typeof message.senderSubject === "string" ? { senderSubject: message.senderSubject } : {}),
        ...(row.pin ? { responderId: row.pin } : {}), restoreHeld: true, fromLine: message.id,
      });
      markOwnerWordsKept(db, row.id);
      made += 1;
    } catch (error) {
      console.error("could not hold a restored send", error);
    }
  }
  return made;
}
