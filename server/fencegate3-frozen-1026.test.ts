// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the frozen-reply boot recovery (REVIEW-FENCEG3-OPUS-1216 finding 1c; cl-fencegate2 SELFCHECK "OPEN, with a plan"). Owners: these
// witnesses = MC63 (cl-fencegate3); the gate's Forget read = MC63 (cl-fencegate1); the recovery (frozen-replies.ts) = its module owner; the
// Forget record = q1025-memraw-forget. OPEN NO-OWNER: none.
// A reply an earlier build froze as withheld is judged again at boot and, when its worker's turn still reads shown, restored beside the frozen row
// with the worker's words (frozen-replies.test.ts S10). The release port is wired as index.ts wires it (releaseStoredResult), through the gate built
// from the server's own callbacks (testing/server-result-gate.ts), and the word Forget's messages.db step runs as forget-one.ts runs it.
//   FROZEN-FORGET  the worker's answer holds a word a Forget took since: the recovery writes no restored row, and no line of the owner's chat
//                  holds the word (the frozen row is left as it was)
//   FROZEN-CLEAN   control: no Forget, the same row is restored with the worker's words
// Mutant gatecheck (the gate's Forget read dropped, result-egress.ts) kills FROZEN-FORGET. Made-up words only.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RowSink, configureBotEgress } from "./bot-egress.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { _loadPending } from "./delegations.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { recoverFrozenRepliesSlice, restoredReplyId, type FrozenReplyPorts } from "./frozen-replies.ts";
import { retireHeldRow, type HeldRetirePorts } from "./held-replies.ts";
import { handoffReplyId } from "./handoff-reply.ts";
import { isWorkspaceOwner, threadHumanPrincipal } from "./human-principals.ts";
import { closeMessageDb } from "./message-db.ts";
import { noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { closeTurnLineage, openTurnLineage } from "./memory/lineage-write.ts";
import { configureStatusRoster } from "./murage-status.ts";
import { delegationTurnKey } from "./pending-delegations-schema.ts";
import { configureResultEgress, releaseStoredResult } from "./result-egress.ts";
import { ROOM_REPLY_WITHHELD } from "./room-context.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serverResultGate } from "./testing/server-result-gate.ts";

const WORD = "Brindlecove";
const WORDS = `The supplier we settled on is ${WORD}, signed last week`;
const FROZEN = `[${ROOM_REPLY_WITHHELD}]`;

beforeEach(() => {
  closeMessageDb(); closeDatabase();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  _loadPending();
});
afterEach(() => {
  configureResultEgress(undefined); configureBotEgress(undefined); configureStatusRoster(undefined);
  closeMessageDb(); closeDatabase(); vi.restoreAllMocks();
});

const cursorDone = () => (JSON.parse(readFileSync(join(DATA_DIR, "frozen-replies-recovery.json"), "utf8")) as { done?: boolean }).done === true;

/** A 1.0.2 hand-off as frozen-replies.test.ts builds it: the worker's prompt row and turn, then the frozen row in the leader's (owner) chat. */
function world() {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const leader = store.createBot({ name: "Team Leader", section: "Research" }, { seedMessages: false });
  const worker = store.createBot({ name: "Researcher A", section: "Research" }, { seedMessages: false });
  configureResultEgress(serverResultGate(store));
  configureStatusRoster(name => store.bots.some(bot => bot.name === name));
  const retirePorts: HeldRetirePorts = { store, complete: () => {} };
  const ports: FrozenReplyPorts = {
    store, db: database, rows: new RowSink(store), restored: () => {},
    retire: (hold, messageId) => { retireHeldRow(retirePorts, hold, messageId); },
    ownerThread: threadId => isWorkspaceOwner(threadHumanPrincipal(threadId)),
    // index.ts frozenReplyPorts.release
    release: (origin, w, sourceThreadId, fromBotId, requestId, text) => releaseStoredResult({ origin, ...(requestId ? { requestId } : {}) }, w, sourceThreadId, { fromBotId }, false, text),
  };
  const handoffId = "h-frozen";
  const db = database();
  db.prepare("INSERT INTO pending_delegations(id, source_thread_id, to_bot_id, from_bot_id, phase, retry_at, item, turn_key) VALUES(?,?,?,?,?,?,?,?)")
    .run(handoffId, leader.threadId, worker.id, leader.id, "fresh", null, JSON.stringify({ message: "Who is the supplier?", depth: 0, attempts: 0 }), delegationTurnKey(handoffId));
  store.appendMessage(worker.threadId, { role: "user", kind: "text", text: "Who is the supplier?", handoffFrom: leader.threadId }, delegationTurnKey(handoffId),
    () => { db.prepare("UPDATE pending_delegations SET phase='started' WHERE id=?").run(handoffId); });
  db.prepare("DELETE FROM pending_delegations WHERE id=?").run(handoffId);
  const turn = openTurnLineage(database(), { threadId: worker.threadId, turnId: `turn-${handoffId}` });
  const reply = store.appendMessage(worker.threadId, { role: "bot", kind: "text", text: WORDS, turnId: `turn-${handoffId}` });
  closeTurnLineage(turn);
  store.appendMessage(leader.threadId, { role: "bot", kind: "text", text: `@${worker.name} replied to the delegated task:\n\n${FROZEN}`, inboundKind: "action",
    from: { botId: worker.id, name: worker.name, color: worker.color } }, handoffReplyId(handoffId));
  const recover = () => recoverFrozenRepliesSlice(ports, { rowsPerSlice: 50, cursorFile: join(DATA_DIR, "frozen-replies-recovery.json") });
  return { store, leader, worker: worker as BotRecord, reply, handoffId, recover };
}

it("FROZEN-CLEAN (control): with no Forget the frozen reply is restored with the worker's words", () => {
  const w = world();
  const step = w.recover();
  expect({ ...step, done: cursorDone() }).toEqual({ more: false, scanned: 1, restored: 1, retired: 0, left: 0, done: true });
  expect(w.store.messageById(w.leader.threadId, restoredReplyId(w.handoffId))?.text ?? "").toContain(WORD);
});

it("FROZEN-FORGET: the worker's answer holds a word a Forget took: nothing is restored and no line of the owner's chat holds the word", () => {
  const w = world();
  // the word Forget's messages.db step (forget-one.ts step 2, owner reach): every bot's phrase list, then the chat lines with their record
  for (const bot of w.store.bots) noteForgottenPhrases(database(), bot.id, [WORD]);
  w.store.forgetWordsInChats([WORD], null);
  expect(forgottenForEngine(database(), w.worker.threadId).message(w.reply.id), "setup: the Forget recorded the worker's answer").toBe(true);
  const step = w.recover();
  // a completed recovery that judged the row and left it (cl-fenceg8, REVIEW-FENCEG7-ASTRA-1216 item 6): a deferral (waiting, the row judged
  // again later) or a slice that stopped short is no pass, as it writes no restored row either
  expect({ ...step, done: cursorDone() }, "the recovery completed and judged the row").toEqual({ more: false, scanned: 1, restored: 0, retired: 0, left: 1, done: true });
  expect({ restored: step.restored, row: w.store.messageById(w.leader.threadId, restoredReplyId(w.handoffId)) === null || w.store.messageById(w.leader.threadId, restoredReplyId(w.handoffId)) === undefined,
    word: w.store.messagesFor(w.leader.threadId).filter(m => JSON.stringify(m).includes(WORD)).length })
    .toEqual({ restored: 0, row: true, word: 0 });
  // the frozen row stays as it was
  expect(w.store.messageById(w.leader.threadId, handoffReplyId(w.handoffId))?.text ?? "").toContain(FROZEN);
});
