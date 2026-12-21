// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 20, live route 2 (REVIEW-LIVEFORGET-OPUS-1216: the room wake). Owners: this witness = MC63 (cl-fenceg3, rewritten by
// cl-fencegate1 for REVIEW-FENCEG3-OPUS-1216 findings 2, 3, 5 and 6); the guard is the result gate's own Forget read (result-egress.ts
// recordedByForget, cl-fencegate1); the Forget record = q1025-memraw-forget (message-db.ts forgetSpansInMessages records every said row holding
// the words, a member's reply included, and keeps it stored). OPEN NO-OWNER: none.
// A woken lead's prompt quotes each result that came back, read when the wake is written (index.ts wakeContinuationPrompt), through the gate.
// Real Store, the real word Forget pass (Store.forgetWordsInChats) and the gate as the server wires it (testing/server-result-gate.ts).
//   WAKE-READ        a member's answer a word Forget recorded after it came back is never quoted in the wake: Murage's neutral line instead, no
//                    word (control: the same answer, before the Forget, is quoted as stored through the same gate)
//   WAKE-TWO         the answer is read from the second thread the wake asks (the room, after the request's own thread has none): the same
//   WAKE-REFUSED     a result the gate refuses is left out of the wake (null), recorded or not: no "no longer available" line says it existed
//   WAKE-DBERROR     the Forget read throws (a database error): the wake is still built, with the no-answer line, never the words
//   WAKE-COPY        (fenceg4, on the real gate and Forget here) an answer that is a copy (copyOf) of a line in another chat, where the Forget
//                    recorded only that source line, is never quoted either (control: before the Forget, the copy is quoted as stored)
// Mutants: gatecheck (the gate's Forget read dropped) turns WAKE-READ, WAKE-TWO and WAKE-COPY RED; onethread (the read asks only the result's own
// thread) turns WAKE-COPY RED. Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { boundaryStore } from "./boundary-ports.ts";
import type { ModelSelection } from "./contracts.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { continuationOutcome } from "./handoff-boundary.ts";
import { configureStatusRoster, MurageStatus } from "./murage-status.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { ReleasedText } from "./released-text.ts";
import { configureResultEgress, type ResultEgressDeps } from "./result-egress.ts";
import { finishRequestTurn, insertRoomRequest, roomRequest, type RoomRequest } from "./room-requests.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serverResultGate } from "./testing/server-result-gate.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Ombrevale", NEUTRAL = "(that result is no longer available)";
const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); initializeProjectTables(database()); });
afterAll(async () => { await closeAll(); configureResultEgress(undefined); });

function world(gate: (deps: ResultEgressDeps) => ResultEgressDeps = deps => deps) {
  const store = new Store(selection);
  const lead = store.createBot({ name: "Lead" }, { seedMessages: false }), bea = store.createBot({ name: "Bea" }, { seedMessages: false });
  configureResultEgress(gate(serverResultGate(store)));
  configureStatusRoster(name => store.bots.some(bot => bot.name === name));
  return { store, lead, bea };
}
/** The lead's ask to Bea, answered in `answerThread` (the request's own thread, or the room it returns to when `targetThreadId` has none). */
function askAnswered(w: { store: Store; lead: BotRecord; bea: BotRecord }, room: string, targetThreadId: string, answerThread: string) {
  const ask = insertRoomRequest(database(), { groupId: "g1", verb: "ask", fromKind: "bot", fromBotId: w.lead.id, toBotId: w.bea.id, admissionKey: `ask:${targetThreadId}`, now: 1,
    lineage: { rootThreadId: room, origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false },
    payloadText: "can you check the gate?", returnThreadId: room, returnBotId: w.lead.id, targetThreadId, state: "running" }).request;
  const reply = w.store.appendMessage(answerThread, { role: "bot", kind: "text", text: `The gate word is ${WORD}, as you asked.`, requestId: ask.id } as never);
  finishRequestTurn(database(), ask.id, { ok: true, now: 2, resultMessageId: reply.id });
  const wake = { id: "wake-1", verb: "wake", groupId: "g1", toBotId: w.lead.id, targetThreadId: room, notOwnerAudience: false } as unknown as RoomRequest;
  return { ask: roomRequest(database(), ask.id)!, wake, reply };
}
/** The wake's line for the answer, as its prompt writes it; null when the result is left out. */
function outcome(w: { store: Store; bea: BotRecord }, ask: RoomRequest, wake: RoomRequest, room: string, messageId: string): string | null {
  const got = continuationOutcome({ store: boundaryStore(w.store) }, wake, room, { requestId: ask.id, botId: w.bea.id, state: "done", messageId });
  if (got === null) return null;
  const answer = got.answer;
  return ReleasedText.is(answer) ? ReleasedText.words(answer) : MurageStatus.is(answer) ? MurageStatus.words(answer) : String(answer);
}

it("WAKE-READ a member's answer a word Forget recorded is never quoted in the room wake; before the Forget it is quoted as stored", () => {
  const w = world(), room = w.lead.threadId;
  const { ask, wake, reply } = askAnswered(w, room, room, room);
  expect(outcome(w, ask, wake, room, reply.id), "control: the server's gate releases the stored answer").toContain(WORD);
  expect(w.store.forgetWordsInChats([WORD], null).messages, "setup: the Forget recorded the answer").toBeGreaterThan(0);
  expect(outcome(w, ask, wake, room, reply.id)).toBe(NEUTRAL);
});

it("WAKE-TWO the answer read from the room after the request's own thread has none: recorded there, it is never quoted", () => {
  const w = world(), room = w.lead.threadId;
  const { ask, wake, reply } = askAnswered(w, room, w.bea.threadId, room);
  expect(outcome(w, ask, wake, room, reply.id), "control: the wake reads the answer from the room").toContain(WORD);
  expect(w.store.forgetWordsInChats([WORD], null).messages).toBeGreaterThan(0);
  expect(outcome(w, ask, wake, room, reply.id)).toBe(NEUTRAL);
});

it("WAKE-REFUSED a result the gate refuses is left out of the wake whether or not a Forget recorded it", () => {
  const w = world(deps => ({ ...deps, authorize: () => ({ ok: false, code: "sharing_removed", line: "no longer shared" }) })), room = w.lead.threadId;
  const { ask, wake, reply } = askAnswered(w, room, room, room);
  expect(outcome(w, ask, wake, room, reply.id), "refused, nothing recorded").toBeNull();
  expect(w.store.forgetWordsInChats([WORD], null).messages).toBeGreaterThan(0);
  expect(outcome(w, ask, wake, room, reply.id), "refused and recorded: still left out, never the neutral line").toBeNull();
});

it("WAKE-DBERROR a Forget read that throws never throws out of the wake and never quotes the words", () => {
  const w = world(deps => ({ ...deps, recordedByForget: () => { throw Object.assign(new Error("database disk image is malformed"), { errcode: 11 }); } })), room = w.lead.threadId;
  const { ask, wake, reply } = askAnswered(w, room, room, room);
  let line: string | null = "";
  expect(() => { line = outcome(w, ask, wake, room, reply.id); }).not.toThrow();
  expect({ quoted: String(line).includes(WORD), noAnswer: String(line).length > 0 }).toEqual({ quoted: false, noAnswer: true });
});

it("WAKE-COPY an answer copied from a line a word Forget recorded in another chat is never quoted in the room wake", () => {
  const w = world(), room = w.lead.threadId;
  const { ask, wake, reply } = askAnswered(w, room, room, w.bea.threadId);
  const copy = w.store.appendMessage(room, { role: "bot", kind: "text", text: `Copied: the gate word is ${WORD}.`, requestId: ask.id, copyOf: { threadId: w.bea.threadId, messageIds: [reply.id] } } as never);
  expect(outcome(w, ask, wake, room, copy.id), "control: the gate releases the stored copy").toContain(WORD);
  // Bea's reach only: the source line is recorded, the copy in the lead's chat is not
  expect(w.store.forgetWordsInChats([WORD], w.bea.id).messages).toBeGreaterThan(0);
  expect(outcome(w, ask, wake, room, copy.id)).toBe(NEUTRAL);
});
