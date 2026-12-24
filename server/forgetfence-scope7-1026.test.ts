// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE W3 (ARB-FENCE6 RULING ONE-BUILD, item 2): a bot's word Forget reaches the requests that START in its chats, never one that only
// names one of its chats as the destination. Owners: these witnesses and the room_requests scope (room-requests.ts forgetInRoomRequests) = MC63
// (cl-fencebuild7); the word Forget = q1025-memraw-forget; the ruling = the arbiter (ARB-FENCE6-1216). OPEN NO-OWNER: none.
//   W3-SCOPE  bot B hands shared work to busy bot A (root B's chat, target A's chat stored). A's tool Forget (reach: A's chats) runs: B's request
//             keeps its text, state and Retry eligibility byte for byte (base: scrubbed, cancelled "held by a Forget", under a Forget hold)
//   W3-OWNER  control: the owner's Forget (null reach) still scrubs and holds the same request
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { forgetHeldRequest } from "./forget-refs.ts";
import { forgetWordsInMessages } from "./message-db.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { runnableRoomRequestIds } from "./room-requests.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORDS = "Quellibrand";
const B_CHAT = "chat-of-bot-b", A_CHAT = "chat-of-bot-a";
async function reopen() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await reopen(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await reopen(); });

/** B's shared hand-off to A: rooted in B's chat, its stored destination A's chat, waiting while A is busy. */
function handoff(): string {
  const db = database();
  initializeProjectTables(db);
  const id = "rq-w3-handoff";
  db.prepare(`INSERT INTO room_requests(id, root_id, group_id, verb, from_kind, from_bot_id, to_bot_id, payload_text, origin, root_thread_id, target_thread_id, audience_fingerprint,
    not_owner_audience, unattended, admission_key, state, created_at) VALUES (?, ?, 'grp-w3', 'ask', 'bot', 'bot-b', 'bot-a', ?, 'desktop', ?, ?, 'aud', 0, 0, ?, 'queued', 1)`)
    .run(id, id, `Ask ${WORDS} for the barn ledger`, B_CHAT, A_CHAT, `key-${id}`);
  return id;
}
const snapshot = (id: string) => {
  const db = database();
  const row = db.prepare("SELECT payload_text, state, outcome_note, root_thread_id, target_thread_id FROM room_requests WHERE id=?").get(id) as Record<string, unknown>;
  return { row: JSON.stringify(row), runnable: runnableRoomRequestIds(db).includes(id), held: forgetHeldRequest(db, B_CHAT, id) };
};

it("W3-SCOPE bot A's tool Forget leaves bot B's hand-off to A (its stored destination) as it was: text, state and Retry eligibility", async () => {
  const id = handoff();
  const before = snapshot(id);
  forgetWordsInMessages([WORDS], [A_CHAT], []);
  await reopen();
  const after = snapshot(id);
  console.info("FENCE7-W3-SCOPE", JSON.stringify({ before, after }));
  expect(before, "setup: the hand-off waits with the words, runnable, not held").toMatchObject({ runnable: true, held: false });
  expect(after).toEqual(before);
});

it("W3-OWNER control: the owner's Forget still scrubs and holds the same hand-off", async () => {
  const id = handoff();
  forgetWordsInMessages([WORDS], null, []);
  await reopen();
  const after = snapshot(id);
  const row = JSON.parse(after.row) as { payload_text: string; state: string };
  expect({ words: row.payload_text.includes(WORDS), state: row.state, runnable: after.runnable, held: after.held }).toEqual({ words: false, state: "cancelled", runnable: false, held: true });
});
