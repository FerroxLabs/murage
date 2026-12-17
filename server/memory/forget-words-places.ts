// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// WORDS_FORGET_PLACES (DESIGN-liveforget.md, M15): every place the owner's words can be kept, and what the live word Forget does there.
// Owners: this list and the `owner-sends` place = cl-liveforget (MC63); its reader, the owner restore's carry and tripwire =
// cl-restoreemail1o-r3b; chat names (`chat-names`) = q1026-portmem-r6 (fix/1026-port-fwrows); the live word Forget itself
// (memory/forget-one.ts, message-db.ts forgetSpansInMessages) = q1025-memraw-forget; rulings = MAIN. OPEN NO-OWNER: none.
// A place with `carry` lives in messages.db beside the chat lines: the live Forget runs it from this list inside its messages.db transaction,
// with the same `line` as the chat lines (message-db.ts forgetSpansInMessages), and a restore's carry calls the same function on its own
// connection. The places without `carry` are run where `live` names them. `built: false` = listed by the design, not built yet (stage 2):
// a reader must treat such a place as not carried.
import type { DatabaseSync } from "node:sqlite";
import { forgetInOwnerSends } from "../send-store.ts";
import { forgetInRoomRequests } from "../room-requests.ts";
import { forgetInDelegations } from "../pending-delegations-schema.ts";

/** What the chat-line pass already did when a carry runs: the rewritten lines (thread id + "\n" + message id -> the rewritten said text) and
 *  the owner_sends rows the question rule kept (forgetInQuestionSends). */
export interface WordsForgetDone { lines: ReadonlyMap<string, string>; questionSends: ReadonlySet<number>; questionChanged?: ReadonlySet<number> }

export interface WordsForgetPlace {
  id: string;
  /** where the words are: a messages.db table, a file or folder outside it */
  table: string;
  /** messages-db: rewritten in the Forget's messages.db transaction; live-only: kept until the next start purges it; outside: not in messages.db */
  scope: "messages-db" | "live-only" | "outside";
  /** the function the live word Forget runs for this place */
  live: string;
  /** the lane that owns the place's code */
  owner: string;
  built: boolean;
  carry?: (db: DatabaseSync, line: (text: string) => string, threadIds: readonly string[] | null, done: WordsForgetDone) => unknown;
}

export const WORDS_FORGET_PLACES: ReadonlyArray<WordsForgetPlace> = [
  { id: "messages", table: "messages", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (recorded by id in forget-refs.ts, never rewritten)", owner: "q1025-memraw-forget", built: true },
  { id: "card-answers", table: "messages", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (card row recorded by id, answers never rewritten)", owner: "q1026-forgetresend", built: true },
  { id: "approval-answers", table: "approval_records", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (question message recorded by id; only answer.nextPrompt, engine input, scrubbed)", owner: "q1026-forgetresend", built: true },
  { id: "question-sends", table: "owner_sends", scope: "messages-db", live: "message-db.ts forgetInQuestionSends", owner: "q1026-forgetresend", built: true },
  // a line waiting to be sent, its prompt, and the fingerprint that names it (in owner_sends and in its receipt, send_attempts)
  { id: "owner-sends", table: "owner_sends", scope: "messages-db", live: "send-store.ts forgetInOwnerSends", owner: "cl-liveforget", built: true,
    carry: (db, line, threadIds, done) => forgetInOwnerSends(db, line, threadIds, done.lines, done.questionSends, done.questionChanged) },
  // a room request's engine-bound payload (owner send, deferred room turn, ask, shared hand-off): scrubbed and held, never run (FORGET FENCE W7/W1)
  { id: "room-requests", table: "room_requests", scope: "messages-db", live: "room-requests.ts forgetInRoomRequests", owner: "MC63 (cl-fencebuild3)", built: true,
    carry: (db, line, threadIds) => forgetInRoomRequests(db, line, threadIds) },
  // a hand-off's message, reason and done-when line as its sender wrote them, waiting for its teammate (busy, an approval, a spend check): scrubbed
  // and held in its item, closed by the dispatch with no words and no resend (FORGET FENCE W2, ARB-FENCE6 ONE-BUILD)
  { id: "delegations", table: "pending_delegations", scope: "messages-db", live: "pending-delegations-schema.ts forgetInDelegations", owner: "MC63 (cl-fencebuild7)", built: true,
    carry: (db, line, threadIds) => forgetInDelegations(db, line, threadIds) },
  { id: "chat-names", table: "bots.json, groups.json", scope: "outside", live: "store.ts forgetWordsInChats (title MATCH recorded by chat id; titles never renamed, engines read a neutral label)", owner: "q1026-portmem-r6 (fwrows)", built: false },
  { id: "legacy-copy", table: "1.0.24 source payload", scope: "live-only", live: "purged at the next start", owner: "q1026-portmem-r6 (fwrows)", built: true },
  { id: "chat-windows", table: "memcore chat windows", scope: "outside", live: "memcore/chat-windows.ts chatWindowsRepurged", owner: "q1025-memraw-forget", built: true },
  { id: "core-notes", table: "memcore notes", scope: "outside", live: "memory/forget-one.ts forgetInCore", owner: "q1025-memraw-forget", built: true },
  { id: "notebook", table: "notebook files and stored copies", scope: "outside", live: "memory/forget-one.ts notebookPass", owner: "q1025-memraw-forget", built: true },
  { id: "kept-source-payload", table: "kept fact source payload", scope: "messages-db", live: "", owner: "cl-liveforget (stage 2)", built: false },
  { id: "restore-previous", table: "installation restore set-aside original", scope: "outside", live: "", owner: "cl-liveforget (stage 2)", built: false },
];
