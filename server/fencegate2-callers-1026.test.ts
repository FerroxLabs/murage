// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the gate's own callers (REVIEW-FENCEG3-OPUS-1216 finding 1c; REVIEW-FENCEG3-ASTRA-1216 High 1 and item 4). Owners: these
// witnesses and the note's phrase check (project-notes.ts releaseNote) = MC63 (cl-fencegate2); the gate's Forget read = MC63 (cl-fencegate1);
// the Forget record and the forgotten-phrase list = q1025-memraw-forget. OPEN NO-OWNER: none.
// Real Store, real messages.db, the project tables and the card/review flow as handoff-r10 drives it, the gate wired from the server's own
// callbacks (testing/server-result-gate.ts), and the word Forget's messages.db step as forget-one.ts runs it (its transaction aside): every bot's
// forgotten-phrase list (noteForgottenPhrases), then the chat-line pass with its record (Store.forgetWordsInChats).
//   SUMMARY      a member's saved card summary (card-summary.ts releasedCardSummary, the next card's prompt) after a Forget recorded the result it
//                was made from: left out (control: quoted before)
//   NOTE-ANSWER  Astra High 1: the reviewer's answer holds the word; the lead's whole wake prompt (leadNextStep -> continuationResultsPrompt)
//                never quotes the review note or the answer
//   NOTE-TOOL    Astra High 1: a tool verdict's note holds the word, its review answer does not (the gate's walk has nothing recorded): the wake
//                prompt says the notes are held, never the words
//   WAKE-PROMPT  Astra item 4: two answers, one read from the member's desk and one from the room (two identities, two threads), through the
//                whole wake prompt: neither is quoted after the Forget (control: both are before)
// Mutants: gatecheck (the gate's Forget read dropped) kills SUMMARY, NOTE-ANSWER and WAKE-PROMPT; notephrase (the note's phrase check dropped)
// kills NOTE-TOOL. Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { boundaryStore } from "./boundary-ports.ts";
import { releasedCardSummary } from "./card-summary.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { continuationOutcome } from "./handoff-boundary.ts";
import { noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { configureStatusRoster, outboundWords } from "./murage-status.ts";
import { applyCardRunDispatched, applyReviewVerdict, enqueueCardRun } from "./project-cards.ts";
import { continuationResultsPrompt } from "./project-prompt.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { applyCardRunEffect, cardGenerationCurrent, leadNextStep, reviewWakeTarget } from "./project-turn-engine.ts";
import { configureResultEgress } from "./result-egress.ts";
import { completeRequest, finishRequestTurn, insertRoomRequest, markRequestDispatched, roomRequest, type RoomRequest } from "./room-requests.ts";
import { Store, type Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serverResultGate } from "./testing/server-result-gate.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Ombrevale";
const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
afterAll(async () => { await closeAll(); configureResultEgress(undefined); configureStatusRoster(undefined); });

let store: Store, group: ReturnType<Store["createGroup"]>, lead: { id: string; threadId: string }, jax: { id: string; threadId: string }, reed: { id: string; threadId: string };
let jaxDesk = "", reedDesk = "", clock = 1000;
const tick = () => (clock += 10);
const MEMBERS = () => [lead.id, jax.id, reed.id];
const db = () => database();
const insert = (table: string, row: Record<string, unknown>) =>
  db().prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row) as Array<string | number | null>);
const say = (threadId: string, text: string, requestId?: string): Message => store.appendMessage(threadId, { role: "bot", kind: "text", text, ...(requestId ? { requestId } : {}) });

beforeEach(async () => {
  await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  initializeProjectTables(database());
  store = new Store(selection);
  const bot = (name: string) => store.createBot({ name }, { seedMessages: false });
  lead = bot("Nova"); jax = bot("Jax"); reed = bot("Reed");
  group = store.createGroup("Launch", [lead.id, jax.id, reed.id]);
  jaxDesk = store.createTask(jax.id, "Pricing sheet", false, { groupId: group.id })!.threadId;
  reedDesk = store.createTask(reed.id, "Review", false, { groupId: group.id })!.threadId;
  clock = 1000;
  configureStatusRoster(name => store.bots.some(b => b.name === name));
  configureResultEgress(serverResultGate(store));
  insert("project_settings", { group_id: group.id, mode: "conversation", lead_bot_id: lead.id, parts: "{}", parallel_cards: 3, work_roots: "[]", work_profile: "ask", run_state: "running", updated_at: 1 });
  insert("project_goals", { id: "goal", group_id: group.id, title: "Ship", state: "working", review: 1, created_at: 1, criteria: "[]" });
});

/** The word Forget's messages.db step (forget-one.ts step 2, owner reach): every bot's phrase list, then the chat lines with their record. */
function forget(recorded: Array<[string, string]>, words = [WORD]): void {
  for (const bot of store.bots) noteForgottenPhrases(db(), bot.id, words);
  const done = store.forgetWordsInChats(words, null);
  expect({ ran: done.messages > 0, recorded: recorded.map(([thread, id]) => forgottenForEngine(db(), thread).message(id)) }, "setup: the Forget ran and recorded the lines")
    .toEqual({ ran: true, recorded: recorded.map(() => true) });
}

const hooks = () => ({
  cardGenerationCurrent,
  cardEffect: (tx: import("node:sqlite").DatabaseSync, request: RoomRequest) => applyCardRunEffect(tx, request, { memberIds: MEMBERS(), now: tick() }),
  returnThread: () => group.threadId,
  reviewWake: (tx: import("node:sqlite").DatabaseSync, request: RoomRequest) => reviewWakeTarget(tx, request, { memberIds: MEMBERS(), roomThreadId: group.threadId }),
});
/** Jax's card runs and its result (`resultText`) is stored on Jax's desk; Reed's review of it is dispatched on Reed's desk. */
function inReview(resultText: string) {
  insert("project_work_items", { id: "c1", group_id: group.id, goal_id: "goal", number: 1, title: "Pricing sheet", state: "todo", position: 1, created_by: lead.id, created_at: 1, updated_at: 1, assignee_bot_id: jax.id });
  const queued = enqueueCardRun(db(), { cardId: "c1", actor: { kind: "server" }, now: tick() });
  if (!queued.ok) throw new Error(queued.reason);
  db().prepare("UPDATE room_requests SET return_bot_id=?, root_thread_id=? WHERE id=?").run(lead.id, group.threadId, queued.requestId);
  expect(applyCardRunDispatched(db(), { cardId: "c1", requestId: queued.requestId, deskThreadId: jaxDesk, now: tick() }).ok).toBe(true);
  const result = say(jaxDesk, resultText, queued.requestId);
  completeRequest(db(), queued.requestId, { state: "done", now: tick(), resultMessageId: result.id }, hooks());
  const review = db().prepare("SELECT id FROM room_requests WHERE verb='review' AND work_item_id='c1' ORDER BY created_at DESC LIMIT 1").get() as { id: string };
  db().prepare("UPDATE room_requests SET root_thread_id=? WHERE id=?").run(group.threadId, review.id);
  markRequestDispatched(db(), review.id, { now: tick(), targetThreadId: reedDesk });
  return { reviewId: review.id, result, runId: queued.requestId };
}
const finishReview = (reviewId: string, answer: string) => {
  const final = say(reedDesk, answer, reviewId);
  completeRequest(db(), reviewId, { state: "done", now: tick(), resultMessageId: final.id }, hooks());
  return final;
};
/** The lead's whole wake prompt for the review (the answer line through continuationOutcome, the next step through leadNextStep). */
const wakePrompt = (reviewId: string) => {
  const review = roomRequest(db(), reviewId)!;
  const wake = { id: "wake-review", verb: "wake", groupId: group.id, toBotId: lead.id, targetThreadId: group.threadId, notOwnerAudience: false } as unknown as RoomRequest;
  const outcome = continuationOutcome({ store: boundaryStore(store) }, wake, group.threadId, { requestId: reviewId, botId: reed.id, state: "done", messageId: review.resultMessageId ?? undefined });
  const next = leadNextStep(db(), review, { memberIds: MEMBERS(), name: id => store.bot(id)?.name ?? "a member", viewer: { botId: lead.id, threadId: group.threadId }, notOwnerAudience: false });
  expect(next?.step, "setup: the lead's next step is the send-back").toBe("send_back");
  return continuationResultsPrompt(true, [{ botName: "Reed", state: "done", review: { verdict: "changes", cardNumber: 1 }, next, ...(outcome?.answer ? { answer: outcome.answer } : {}) }]);
};

it("SUMMARY a member's saved card summary is left out of the next card's prompt once a Forget recorded the result it was made from; control: quoted before", () => {
  const { result } = inReview(`Draft pricing sheet: ${WORD} launch, list price 40.`);
  const summary = () => releasedCardSummary(db(), store, { groupId: group.id, botId: jax.id, request: { fromBotId: lead.id }, threadId: jaxDesk, ownerAudience: true,
    prior: { last_card_summary: `Summary: the ${WORD} launch sheet is drafted.`, last_card_summary_sources: JSON.stringify([result.id]) } });
  const before = summary();
  expect(before ? outboundWords(before) : "", "control: the gate releases the saved summary").toContain(WORD);
  forget([[jaxDesk, result.id]]);
  const after = summary();
  console.info("SUMMARY", after ? outboundWords(after) : "(left out)");
  expect(after).toBeUndefined();
});

it("NOTE-ANSWER the lead's wake prompt never quotes a review note or answer whose words a Forget recorded; control: both are quoted before", () => {
  const { reviewId } = inReview("Draft pricing sheet: launch on 14 Nov, list price 40.");
  expect(applyReviewVerdict(db(), { cardId: "c1", requestId: reviewId, reviewerBotId: reed.id, verdict: "changes", notes: `Remove ${WORD} from the sheet`, now: tick() }).ok).toBe(true);
  const answer = finishReview(reviewId, `Changes: remove ${WORD} from the sheet.`);
  const before = wakePrompt(reviewId);
  expect(before.split(WORD).length - 1, "control: the note and the answer are both quoted").toBeGreaterThanOrEqual(2);
  forget([[reedDesk, answer.id]]);
  const after = wakePrompt(reviewId);
  console.info("NOTE-ANSWER", after);
  expect({ word: after.includes(WORD), sendBack: /needs changes\. Use .*delegate_bot.* and say what to change\./.test(after) }).toEqual({ word: false, sendBack: true });
});

it.each([" ", "\\n"])("NOTE-TOOL a tool verdict's note holding forgotten words is held in the lead's wake prompt even though its review answer holds none; control: quoted before (%#)", gap => {
  const { reviewId } = inReview("Draft pricing sheet: launch on 14 Nov, list price 40.");
  expect(applyReviewVerdict(db(), { cardId: "c1", requestId: reviewId, reviewerBotId: reed.id, verdict: "changes", notes: `Remove${gap}${WORD} from the sheet`, now: tick() }).ok).toBe(true);
  finishReview(reviewId, "Review recorded.");
  // the Forget's own chat line (the owner's line naming the word) is what it records; the review answer holds no word
  const owner = store.appendMessage(group.threadId, { role: "user", kind: "text", text: `Please forget ${WORD}` } as never);
  const before = wakePrompt(reviewId);
  expect(before, "control: the gate releases the note").toContain(JSON.stringify(`Remove${gap}${WORD}`).slice(1, -1));
  forget([[group.threadId, owner.id]]);
  const after = wakePrompt(reviewId);
  console.info("NOTE-TOOL", after);
  expect({ word: after.includes(WORD), held: after.includes("notes on") && after.includes("are not available to you now") }).toEqual({ word: false, held: true });
});

it("WAKE-PROMPT two answers, one read from the member's desk and one from the room, are never quoted in the whole wake prompt after a Forget; control: both before", () => {
  const room = group.threadId;
  const ask = (key: string, toBot: { id: string }, target: string, answerThread: string, text: string) => {
    const request = insertRoomRequest(db(), { groupId: group.id, verb: "ask", fromKind: "bot", fromBotId: lead.id, toBotId: toBot.id, admissionKey: `ask:${key}`, now: 1,
      lineage: { rootThreadId: room, origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false },
      payloadText: "can you check the gate?", returnThreadId: room, returnBotId: lead.id, targetThreadId: target, state: "running" }).request;
    const reply = say(answerThread, text, request.id);
    finishRequestTurn(db(), request.id, { ok: true, now: 2, resultMessageId: reply.id });
    return { request: roomRequest(db(), request.id)!, reply, bot: toBot };
  };
  // Jax answers on its own desk (the request's own thread); Reed's answer is read from the room (its request's thread holds none)
  const desk = ask("desk", jax, jaxDesk, jaxDesk, `Desk answer: the gate word is ${WORD}.`);
  const inRoom = ask("room", reed, reedDesk, room, `Room answer: ${WORD} it is.`);
  const wake = { id: "wake-two", verb: "wake", groupId: group.id, toBotId: lead.id, targetThreadId: room, notOwnerAudience: false } as unknown as RoomRequest;
  const prompt = () => continuationResultsPrompt(true, [desk, inRoom].map(({ request, reply, bot }) => {
    const got = continuationOutcome({ store: boundaryStore(store) }, wake, room, { requestId: request.id, botId: bot.id, state: "done", messageId: reply.id });
    return { botName: store.bot(bot.id)!.name, state: "done" as const, ...(got?.answer ? { answer: got.answer } : {}) };
  }));
  const before = prompt();
  expect({ desk: before.includes("Desk answer"), room: before.includes("Room answer") }, "control: both answers are quoted").toEqual({ desk: true, room: true });
  forget([[jaxDesk, desk.reply.id], [room, inRoom.reply.id]]);
  const after = prompt();
  console.info("WAKE-PROMPT", after);
  expect({ word: after.includes(WORD), neutral: after.split("(that result is no longer available)").length - 1 }).toEqual({ word: false, neutral: 2 });
});
