// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the result gate (REVIEW-FENCEG3-OPUS-1216 finding 1, High; findings 4 and 5). Owners: these witnesses and the gate's Forget-record
// read (result-egress.ts recordedByForget / forgetRecordRead, index.ts resultEgressDeps) = MC63 (cl-fencegate1); the gate's other rules = their
// module owners, unchanged; the Forget record = q1025-memraw-forget (message-db.ts forgetSpansInMessages records every said row holding the words,
// a member's reply included, and keeps it stored). OPEN NO-OWNER: none.
// A word Forget keeps the owner's rows as they were and records them by id. The gate's walk read only memory marks (messageSourceForgotten) and
// the door with keepForgotten, so a recorded reply still left as its words through every caller of the gate. Now the gate reads the record for
// every line of its walk (a copy's originals included) and the result leaves as Murage's neutral line, the one a deleted answer gets.
// Real Store, real messages.db, the real word Forget pass (Store.forgetWordsInChats: the chat-line pass with its record), and the gate wired from
// the server's own callbacks (lineage verdicts, partition walk, write-time lookup, reader door, and the Forget read as index.ts supplies it).
// Only the peer edge's authorization and the unshared-work proof are let through. On a tree without the gate's Forget read the server has
// none to supply, so the gate runs as it did there (the RED side).
//   GATE-SHARED   runDeliverSharedResult after the Forget, as the boot's owed-delivery replay runs it on a reopened store: no row, receipt or
//                 mirror with the words; the asker's line is the neutral one (control: an unforgotten reply is delivered as its words)
//   GATE-CARD     runDeliverCardResult after the Forget: no room copy and no card summary with the words
//   GATE-REPLAY   the other callers: replayHandoff's storedAnswerText, runReviewedCardResult, and the room wake (continuationOutcome)
//   GATE-COPY     a copy in the asker's chat of a reply the Forget recorded in the worker's chat only (two threads): the copy never leaves as words
// Mutants: gatecheck (the gate's Forget read dropped) turns every case RED; onethread (the read asks only the result's own thread) turns
// GATE-COPY RED. Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { boundaryStore } from "./boundary-ports.ts";
import { RowSink } from "./bot-egress.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { findDelegationReceipt } from "./delegations.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { continuationOutcome, runDeliverCardResult, runDeliverSharedResult, runReviewedCardResult } from "./handoff-boundary.ts";
import { storedAnswerText, type StoredAnswerDeps } from "./handoff-replay.ts";
import { configureStatusRoster, MurageStatus, outboundWords, type Outbound } from "./murage-status.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { ReleasedText } from "./released-text.ts";
import { configureResultEgress, releaseStoredResult } from "./result-egress.ts";
import { finishRequestTurn, insertRoomRequest, roomRequest, type RoomRequest } from "./room-requests.ts";
import { Store, type BotRecord, type Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serverResultGate } from "./testing/server-result-gate.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Quillmarsh", PLAIN = "Fixture answer: paint the fence green";
const NEUTRAL = "(that result is no longer available)";
const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); initializeProjectTables(database()); });
afterAll(async () => { await closeAll(); configureResultEgress(undefined); });

type World = { store: Store; asker: BotRecord; worker: BotRecord; deps: StoredAnswerDeps };
function world(previous?: World): World {
  const store = new Store(selection);
  const asker = previous ? store.bot(previous.asker.id)! : store.createBot({ name: "Asker" }, { seedMessages: false });
  const worker = previous ? store.bot(previous.worker.id)! : store.createBot({ name: "Worker" }, { seedMessages: false });
  const deps = serverResultGate(store);
  configureResultEgress(deps);
  configureStatusRoster(name => store.bots.some(bot => bot.name === name));
  return { store, asker, worker, deps };
}
/** A shared ask from the asker to the worker, finished with `text` as the worker's answer in its own chat. */
function answered(w: World, key: string, text: string): { request: RoomRequest; reply: Message } {
  const request = insertRoomRequest(database(), {
    groupId: "g", verb: "ask", fromKind: "bot", fromBotId: w.asker.id, toBotId: w.worker.id, targetThreadId: w.worker.threadId, admissionKey: key, now: 1, state: "running",
    returnThreadId: w.asker.threadId, lineage: { rootThreadId: w.asker.threadId, origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false },
  }).request;
  const reply = w.store.appendMessage(w.worker.threadId, { role: "bot", kind: "text", text, requestId: request.id } as never);
  finishRequestTurn(database(), request.id, { ok: true, now: 2, resultMessageId: reply.id });
  return { request: roomRequest(database(), request.id)!, reply };
}
/** The real word Forget (owner reach unless a bot is named), checked to have recorded `rowId` in `threadId`. */
function forget(w: World, threadId: string, rowId: string, botId: string | null = null): void {
  const done = w.store.forgetWordsInChats([WORD], botId);
  expect({ ran: done.messages > 0, recorded: forgottenForEngine(database(), threadId).message(rowId) }, "setup: the Forget ran and recorded the reply").toEqual({ ran: true, recorded: true });
}
const words = (line: unknown): string => line === null || line === undefined ? "" : ReleasedText.is(line) ? ReleasedText.words(line) : MurageStatus.is(line) ? MurageStatus.words(line) : outboundWords(line as Outbound);
const deliverShared = (w: World, request: RoomRequest) => runDeliverSharedResult({ store: boundaryStore(w.store), rows: new RowSink(w.store), comms: { reply: () => undefined, clearFinishing: () => undefined } as never }, roomRequest(database(), request.id)!);
const askerRows = (w: World, requestId: string) => w.store.messagesFor(w.asker.threadId).filter(row => row.requestId === requestId).map(row => JSON.stringify(row));

it("GATE-SHARED a shared result delivered after a word Forget (the boot's owed-delivery replay on a reopened store) never writes the words; control: an unforgotten one is delivered as its words", async () => {
  let w = world();
  const control = answered(w, "ask:control", PLAIN);
  deliverShared(w, control.request);
  expect(askerRows(w, control.request.id).join("\n"), "control: the server's gate releases an unforgotten reply").toContain(PLAIN);
  const { request, reply } = answered(w, "ask:forgot", `The gate word is ${WORD}, as you asked.`);
  forget(w, w.worker.threadId, reply.id);
  // the delivery was owed when the server stopped; the boot replays it on a reopened store
  await closeAll();
  w = world(w);
  deliverShared(w, request);
  const rows = askerRows(w, request.id), receipt = JSON.stringify(findDelegationReceipt(request.id) ?? null);
  console.info("GATE-SHARED", JSON.stringify({ rows, receipt }));
  // the asker's row is how the request ended (a withheld answer's own row); the receipt keeps the neutral line
  expect({ rows: rows.length, words: rows.some(row => row.includes(WORD)), receipt: receipt.includes(WORD), neutral: receipt.includes(NEUTRAL) })
    .toEqual({ rows: 1, words: false, receipt: false, neutral: true });
});

it("GATE-CARD a card's result after a word Forget puts no room copy and no card summary with the words; control: an unforgotten one does", () => {
  const w = world();
  const deliver = (request: RoomRequest, reply: Message) => {
    const written: string[] = [], lines: string[] = [], saved: string[] = [];
    const view = { ...boundaryStore(w.store), saveCardSummary: (...args: unknown[]) => { saved.push(JSON.stringify(args.map(arg => ReleasedText.is(arg) ? ReleasedText.words(arg) : arg))); }, projectCard: () => null, cardTitle: () => "'Card'" as never, leadName: () => "Lead" as never };
    runDeliverCardResult({ rows: new RowSink({ appendMessage: (_thread, message, id) => { written.push(JSON.stringify(message)); return { ...message, id: id ?? `row-${written.length}`, at: 1 } as Message; } }),
      roomMurageLine: (_thread, text: Outbound) => { lines.push(outboundWords(text)); return null; }, roomRequestStillOwnerAudience: () => true, store: view as never },
    { request, bot: w.worker as never, group: { id: "g", threadId: w.asker.threadId } as never, card: { id: `card-${request.id}` } as never, threadId: w.worker.threadId, resultId: reply.id, reviewRun: null });
    return [...written, ...lines, ...saved].join("\n");
  };
  const control = answered(w, "ask:card-control", PLAIN);
  expect(deliver(control.request, control.reply), "control: the room copy and the summary carry an unforgotten result").toContain(PLAIN);
  const { request, reply } = answered(w, "ask:card", `Card answer: ${WORD} is the gate word.`);
  forget(w, w.worker.threadId, reply.id);
  const out = deliver(request, reply);
  console.info("GATE-CARD", out);
  expect(out.includes(WORD)).toBe(false);
});

it("GATE-REPLAY replayHandoff's stored answer, runReviewedCardResult and the room wake read the neutral line (or nothing) after a word Forget; control: words before", () => {
  const w = world();
  const { request, reply } = answered(w, "ask:replay", `Replay answer: ${WORD} it is.`);
  const who = { fromBotId: w.asker.id, toBotId: w.worker.id, fromThreadId: w.asker.threadId };
  const read = () => ({
    replay: words(storedAnswerText(w.deps, { threadId: w.worker.threadId, messageId: reply.id, requestId: request.id }, who, false)),
    reviewed: words(runReviewedCardResult({ roomRequestStillOwnerAudience: () => true, store: boundaryStore(w.store) },
      { id: "card-r", resultMessageId: reply.id, deskThreadId: w.worker.threadId, requestId: request.id, assigneeBotId: w.worker.id } as never, { id: "g", threadId: w.asker.threadId } as never)),
    wake: words(continuationOutcome({ store: boundaryStore(w.store) }, { id: "wake-1", verb: "wake", toBotId: w.asker.id, notOwnerAudience: false } as unknown as RoomRequest,
      w.asker.threadId, { requestId: request.id, botId: w.worker.id, state: "done", messageId: reply.id })?.answer),
  });
  const before = read();
  expect(before, "control: every caller reads the unforgotten answer through the server's gate").toEqual({ replay: expect.stringContaining(WORD), reviewed: expect.stringContaining(WORD), wake: expect.stringContaining(WORD) });
  forget(w, w.worker.threadId, reply.id);
  const after = read();
  console.info("GATE-REPLAY", JSON.stringify(after));
  expect(after).toEqual({ replay: NEUTRAL, reviewed: "", wake: NEUTRAL });
});

it("GATE-COPY a copy in the asker's chat of a reply the Forget recorded in the worker's chat only (two threads) never leaves as words; control: before the Forget it does", () => {
  const w = world();
  const { reply } = answered(w, "ask:copy", `Copied answer: ${WORD} again.`);
  const copy = w.store.appendMessage(w.asker.threadId, { role: "bot", kind: "text", text: `Copied answer: ${WORD} again.`, copyOf: { threadId: w.worker.threadId, messageIds: [reply.id] } } as never);
  const release = () => releaseStoredResult({ origin: { threadId: w.asker.threadId, messageIds: [copy.id] } }, w.worker.id, w.asker.threadId, { fromBotId: w.asker.id }, false);
  const before = release();
  expect(before.kind === "text" ? ReleasedText.words(before.text) : before.kind, "control: the copy is released as its words").toContain(WORD);
  // the worker's reach only: its reply is recorded, the asker's copy row is not
  forget(w, w.worker.threadId, reply.id, w.worker.id);
  expect(forgottenForEngine(database(), w.asker.threadId).message(copy.id), "setup: the copy row itself is not recorded").toBe(false);
  const after = release();
  console.info("GATE-COPY", after.kind, after.kind === "text" ? ReleasedText.words(after.text) : "line" in after ? words(after.line) : "");
  expect({ kind: after.kind, line: "line" in after ? words(after.line) : "" }).toEqual({ kind: "withheld", line: NEUTRAL });
});
