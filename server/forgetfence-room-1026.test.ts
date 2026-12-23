// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, ROOM AND SHARED HAND-OFF (DESIGN-FORGET-FENCE-1216 A rows "Room owner send", "Deferred room_turn", "Shared hand-off and ask"; B;
// E W7 and W1, the store half). Owners: these witnesses and the room_requests Forget place (room-requests.ts forgetInRoomRequests) = MC63
// (cl-fencebuild3); the room request store = its module owner; the word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   ROOM-WAITING  an owner send, a deferred room_turn and a bot's ask waiting in a room, each carrying the words: after the Forget and a full
//                 reopen none is runnable, none keeps the words, and a clean sibling in the same room still runs (base: all three run the words)
//   ROOM-RUNNING  a request already running when the Forget commits keeps running (the Forget never stops a turn), but its Retry/requeue never
//                 puts the rewritten instruction back in line, also after a reopen (base: requeued with the words)
//   ROOM-CHIP     a closed owner send carrying the words stays owed with its words scrubbed and held (a word-free held chip, no Send again)
//   ROOM-SCOPE    a Forget scoped to another chat leaves this room's requests as they are
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { forgetHeldRequest } from "./forget-refs.ts";
import { forgetWordsInMessages } from "./message-db.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { ownerSendsOwingWords, requeueRequest, requeueRoomRequest, runnableRoomRequestIds } from "./room-requests.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORDS = "Orrowfen";
const ROOM = "room-thread-1";
async function reopen() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await reopen(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await reopen(); });

let n = 0;
function request(input: { verb: string; from: "owner" | "bot"; text: string; state?: string; thread?: string }): string {
  const db = database();
  initializeProjectTables(db);
  const id = `rq-${++n}`;
  db.prepare(`INSERT INTO room_requests(id, root_id, group_id, verb, from_kind, from_bot_id, to_bot_id, payload_text, origin, root_thread_id, audience_fingerprint,
    not_owner_audience, unattended, admission_key, state, created_at, dispatched_at, finished_at) VALUES (?, ?, 'grp-1', ?, ?, ?, 'bot-b', ?, 'desktop', ?, 'aud', 0, 0, ?, ?, ?, ?, ?)`)
    .run(id, id, input.verb, input.from, input.from === "bot" ? "bot-a" : null, input.text, input.thread ?? ROOM, `key-${id}`, input.state ?? "queued", n,
      input.state === "running" ? n : null, ["cancelled", "failed"].includes(input.state ?? "") ? n : null);
  return id;
}
const payloads = () => (database().prepare("SELECT payload_text AS p FROM room_requests WHERE payload_text IS NOT NULL").all() as Array<{ p: string }>).map(row => row.p);
const forget = (threads: string[] | null = null) => forgetWordsInMessages([WORDS], threads, []);

it("ROOM-WAITING a waiting owner send, deferred room turn and ask holding the words never run and keep no words; a clean sibling still runs", async () => {
  const owner = request({ verb: "owner_send", from: "owner", text: `Tell ${WORDS} the gate code` });
  const deferred = request({ verb: "room_turn", from: "owner", text: `Reply about ${WORDS} later` });
  const ask = request({ verb: "ask", from: "bot", text: `Ask ${WORDS} for the ledger` });
  const clean = request({ verb: "owner_send", from: "owner", text: "Paint the shed" });
  forget();
  await reopen();
  const runnable = runnableRoomRequestIds(database());
  expect({ held: [owner, deferred, ask].filter(id => runnable.includes(id)), cleanRuns: runnable.includes(clean), wordsKept: payloads().filter(p => p.includes(WORDS)) })
    .toEqual({ held: [], cleanRuns: true, wordsKept: [] });
});

it("ROOM-RUNNING a request running at the Forget keeps its turn, but no requeue or Retry puts the rewritten instruction back in line, also after a reopen", async () => {
  const running = request({ verb: "room_turn", from: "owner", text: `Summarise ${WORDS} for the room`, state: "running" });
  const handoff = request({ verb: "ask", from: "bot", text: `Hand ${WORDS} the shared work`, state: "running" });
  forget();
  const stateAfterForget = (database().prepare("SELECT state FROM room_requests WHERE id=?").get(running) as { state: string }).state;
  await reopen();
  const requeued = [requeueRoomRequest(database(), running, null), requeueRequest(database(), handoff, null)];
  const runnable = runnableRoomRequestIds(database());
  expect({ stateAfterForget, requeued, runnable: runnable.filter(id => id === running || id === handoff), wordsKept: payloads().filter(p => p.includes(WORDS)) })
    .toEqual({ stateAfterForget: "running", requeued: [false, false], runnable: [], wordsKept: [] });
});

it("ROOM-CHIP a closed owner send holding the words owes no chip of them, so no Send again can run them", async () => {
  const failed = request({ verb: "owner_send", from: "owner", text: `Pay ${WORDS} today`, state: "failed" });
  const cleanFailed = request({ verb: "owner_send", from: "owner", text: "Pay the plumber today", state: "failed" });
  const owedBefore = ownerSendsOwingWords(database()).map(row => row.id);
  forget();
  await reopen();
  const owed = ownerSendsOwingWords(database()).map(row => row.id);
  // FLIPPED (cl-fencebuild5, Astra fencebuild3 High 6): the closed send stays owed so the owner keeps a word-free notice: its chip is made
  // from the scrubbed payload under the Forget's hold (index.ts keepRefusedOwnerSend), which no Send again runs
  const payload = (database().prepare("SELECT payload_text AS p FROM room_requests WHERE id=?").get(failed) as { p: string }).p;
  expect({ owedBefore: owedBefore.includes(failed), owed: owed.includes(failed), words: payload.includes(WORDS), held: forgetHeldRequest(database(), ROOM, failed), clean: owed.includes(cleanFailed) })
    .toEqual({ owedBefore: true, owed: true, words: false, held: true, clean: true });
});

it("ROOM-SCOPE a Forget scoped to another chat leaves this room's requests as they are", async () => {
  const mine = request({ verb: "owner_send", from: "owner", text: `Tell ${WORDS} hello` });
  forget(["some-other-chat"]);
  await reopen();
  expect({ runs: runnableRoomRequestIds(database()).includes(mine), words: payloads().some(p => p.includes(WORDS)) }).toEqual({ runs: true, words: true });
});
