// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 24, the deferred room prefix (Astra DESIGN-FENCE 1216 "Deferred and cross-chat copies lose the original identity": index.ts
// queueRoomMemberTurn stores a room source id and the first 2,000 characters of its text; the Forget's room_requests place matched only that
// payload). Owners: these witnesses and the source check (room-requests.ts forgetInRoomRequests, the recorded-source pass) = MC63 (cl-fenceg5);
// the message record (message-db.ts forgetSpansInMessages) = q1025-memraw-forget; the room request store = its module owner. OPEN NO-OWNER: none.
//   PREFIX-LONG   a deferred room turn on a long message whose forgotten word sits past the stored 2,000 characters (its first 600 characters
//                 recognisable and clean): after the Forget it is held and not runnable, also after a reopen (base: it stays queued and runs the prefix)
//   PREFIX-CLEAN  control: a deferred turn on a clean message of the same room still runs; a Forget scoped to another chat holds nothing
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import type { Message } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { forgetHeldRequest } from "./forget-refs.ts";
import { appendMessage, forgetWordsInMessages } from "./message-db.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { runnableRoomRequestIds } from "./room-requests.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Brackenhollow";
const ROOM = "room-thread-prefix";
async function reopen() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await reopen(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await reopen(); });

let n = 0;
/** A deferred room turn as queueRoomMemberTurn stores it: its source message id and the first 2,000 characters of that message. */
function deferred(messageId: string, text: string): string {
  const db = database();
  initializeProjectTables(db);
  const id = `rq-prefix-${++n}`;
  db.prepare(`INSERT INTO room_requests(id, root_id, group_id, verb, from_kind, to_bot_id, payload_text, origin, root_thread_id, target_thread_id, source_message_id,
    audience_fingerprint, not_owner_audience, unattended, admission_key, state, created_at) VALUES (?, ?, 'grp-prefix', 'room_turn', 'owner', 'bot-b', ?, 'desktop', ?, ?, ?, 'aud', 0, 0, ?, 'queued', ?)`)
    .run(id, id, text.slice(0, 2_000), ROOM, ROOM, messageId, `room_turn:${messageId}:bot-b:${n}`, n);
  return id;
}
const say = (id: string, text: string) => appendMessage(ROOM, { id, at: ++n, role: "user", kind: "text", text } as unknown as Message);
const longText = () => `Fixture plan for the orchard crew: ${"prune the old pear rows and stack the cuttings by the wall. ".repeat(10)}`.slice(0, 600)
  + " ".concat("Then sweep the yard. ".repeat(80)).slice(0, 1_500) + ` Finally ask ${WORD} for the ladder.`;

it("PREFIX-LONG a deferred room turn whose forgotten word sits past the stored 2,000 characters is held and never runnable, also after a reopen", async () => {
  const text = longText();
  expect({ long: text.length > 2_000, prefixClean: !text.slice(0, 2_000).includes(WORD), holds: text.includes(WORD) }, "setup").toEqual({ long: true, prefixClean: true, holds: true });
  say("m-long", text);
  const id = deferred("m-long", text);
  expect(runnableRoomRequestIds(database()), "setup: runnable before the Forget").toContain(id);
  forgetWordsInMessages([WORD], [ROOM], []);
  const now = { runnable: runnableRoomRequestIds(database()).includes(id), held: forgetHeldRequest(database(), ROOM, id) };
  await reopen();
  const after = { runnable: runnableRoomRequestIds(database()).includes(id), held: forgetHeldRequest(database(), ROOM, id),
    state: (database().prepare("SELECT state FROM room_requests WHERE id=?").get(id) as { state: string }).state };
  console.info("FENCE24-PREFIX-LONG", JSON.stringify({ now, after }));
  expect({ now, after }).toEqual({ now: { runnable: false, held: true }, after: { runnable: false, held: true, state: "cancelled" } });
});

it("PREFIX-CLEAN control: a deferred turn on a clean message still runs; a Forget scoped to another chat holds nothing", () => {
  const text = longText();
  say("m-long-2", text);
  say("m-clean", "Fixture plan: rake the gravel path.");
  const long = deferred("m-long-2", text), clean = deferred("m-clean", "Fixture plan: rake the gravel path.");
  forgetWordsInMessages([WORD], ["another-chat"], []);
  expect(runnableRoomRequestIds(database()).filter(id => id === long || id === clean).sort(), "another chat's Forget").toEqual([clean, long].sort());
  forgetWordsInMessages([WORD], [ROOM], []);
  expect({ runnable: runnableRoomRequestIds(database()).filter(id => id === long || id === clean), held: [long, clean].filter(id => forgetHeldRequest(database(), ROOM, id)) })
    .toEqual({ runnable: [clean], held: [long] });
});
