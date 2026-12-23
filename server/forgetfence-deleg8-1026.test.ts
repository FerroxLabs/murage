// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE W2, the Astra BLOCK on fencebuild7 (items 1, 2 and 4): a hand-off whose sender's word Forget committed while it waited never
// starts and never comes back through Send again. Owners: these witnesses and the fixes (handoff-dispatch.ts startDelegation's Forget hold and
// decide()'s, delegations.ts resendHeldDelegation's) = MC63 (cl-fencebuild8); the Forget's delegations place (pending-delegations-schema.ts
// forgetInDelegations) = MC63 (cl-fencebuild7); the word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
// Real Store, queue and dispatch; the server's startTurn is the test host (testing/handoff-turn.ts), the Forget is the chat-line pass
// (message-db.ts forgetWordsInMessages, with the sender's chat as its reach), which carries every messages.db place in its transaction.
//   W2-SPEND     the start waits in its spend check (inside startTurn, after the dispatch's own Forget check) while the Forget commits: no
//                prompt is written, the engine gets nothing, the hand-off ends with a word-free cancelled receipt (base: it starts)
//   W2-BUSY      the teammate stays busy through every attempt after the Forget: the hand-off is closed, never held for the owner, and Send
//                again has nothing to send (base: held as busy, and Send again queues a replacement with the words)
//   W2-HELD      a hand-off already held when the Forget commits: Send again sends nothing and closes it (base: a replacement is queued)
//   W2-APPROVAL  the owner's approval card is open while the Forget commits; the owner allows (the answer is accepted): the hand-off never starts and
//                ends with a word-free cancelled receipt; a failed answer or a row still waiting fails the case (base: it starts after the allow)
//   (fenceg4, Astra "W2-APPROVAL ... Add busy-after-Allow and spend-after-Allow variants")
//   W2-BUSY-ALLOW   the owner allows first; the teammate is busy, so the allowed hand-off waits for it; the Forget commits; the teammate frees:
//                   it never starts, a word-free cancelled receipt (mutant: w2launch)
//   W2-SPEND-ALLOW  the owner allows first; the allowed start waits in its spend check while the Forget commits: no start, a word-free
//                   cancelled receipt (mutant: w2start)
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import type { CommsBus } from "./comms-visibility.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { MAX_BUSY_ATTEMPTS, _resetPending, findDelegationReceipt, queueDelegation, releaseDelegationsWaitingOn, resendHeldDelegation } from "./delegations.ts";
import type { HandoffTurnOptions } from "./handoff-dispatch.ts";
import { forgetWordsInMessages } from "./message-db.ts";
import { serviceQueue } from "./narrow-denials.ts";
import { resolvePeerComms, type ApprovalBus } from "./peer-approval.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serviceQueueFixture } from "./testing/service-queue-fixture.ts";
import { drainDelegations, drainDelegationsRaw, heldNotices, writePrompt } from "./testing/handoff-turn.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });
let store: Store, from: BotRecord, target: BotRecord, commsBus: CommsBus, approvalBus: ApprovalBus;
const engine: string[] = [];
const runTarget = (_to: string, message: string) => { engine.push(message); };

async function reopen() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => {
  await reopen();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  _resetPending();
  heldNotices.length = 0;
  engine.length = 0;
  store = new Store(selection);
  from = store.createBot();
  target = store.createBot();
  store.patchBot(target.id, { name: "Fence8 mate" });
  commsBus = { store, broadcast: () => {} };
  // peer approvals through the server's authenticated producer and durable queue (delegations.test.ts setupBuses)
  const producer = serviceQueueFixture(store);
  producer.queue(serviceQueue("peer"));
  approvalBus = { store, broadcast: () => {}, authorityFor: producer.authorityFor };
});
afterAll(async () => { await reopen(); });

async function waitFor<T>(predicate: () => T | undefined | false, timeout = 5_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The sender's word Forget, its reach the sender's chat (the tool's reach), as forgetOne runs it: one messages.db transaction. */
const forget = (word: string) => forgetWordsInMessages([word], [from.threadId], []);
const rows = () => database().prepare("SELECT id, phase, started_at, item FROM pending_delegations WHERE source_thread_id=?").all(from.threadId) as Array<{ id: string; phase: string; started_at: number | null; item: string }>;
/** Every stored chat line that holds `word`, outside the sender's own chat (the teammate's prompt, the mirror). */
const linesElsewhere = (word: string) => (database().prepare("SELECT thread_id AS t FROM messages WHERE thread_id<>? AND (instr(COALESCE(text,''), ?) > 0 OR instr(CAST(json AS TEXT), ?) > 0)").all(from.threadId, word, word) as Array<{ t: string }>).map(row => row.t);
const outcome = (id: string, word: string) => {
  const receipt = findDelegationReceipt(id);
  return {
    // every prompt the test engine got (one hand-off per case): a start with the words masked is still a start
    engine: engine.length, words: engine.filter(text => text.includes(word)).length, lines: linesElsewhere(word), receipt: receipt?.status ?? null,
    receiptWords: JSON.stringify(receipt ?? {}).includes(word), held: heldNotices.length, rowsLeft: rows().length,
  };
};
const CLOSED = { engine: 0, words: 0, lines: [], receipt: "cancelled", receiptWords: false, held: 0, rowsLeft: 0 };

it("W2-SPEND a Forget that commits while the hand-off's start waits in its spend check: no start, a word-free cancelled receipt", async () => {
  const word = "Gloverwintle";
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the hay loft`, depth: 0 }, 1);
  expect(queued.result, "setup: queued").toBe("ok");
  let parked = false, admitted!: () => void;
  const spendWait = new Promise<void>(resolve => { admitted = resolve; });
  // the server's startTurn: its one wait (spendGate.admitStart) comes first, then the prompt and the start commit together (the run's `within`)
  drainDelegationsRaw(commsBus, approvalBus, from.threadId, runTarget, {
    startTurn: async (_botId: string, text: string, turn: HandoffTurnOptions) => {
      parked = true;
      await spendWait;
      writePrompt(commsBus, turn.delegationRun, turn.threadId, text);
      engine.push(text);
    },
  });
  await waitFor(() => parked);
  // the mirror row of the hand-off is written before the start's wait, so before the Forget: a line said before a Forget stays as it was
  // (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1); what counts is that nothing holding the words is written after it
  const linesBefore = linesElsewhere(word);
  forget(word);
  const stored = rows().map(row => row.item.includes(word));
  admitted();
  await waitFor(() => findDelegationReceipt(queued.id!) || engine.length > 0);
  await sleep(200);
  const result = { stored, linesBefore, ...outcome(queued.id!, word) };
  console.info("FENCE8-W2-SPEND", JSON.stringify(result));
  expect({ stored, ...outcome(queued.id!, word), lines: linesElsewhere(word).filter(thread => !linesBefore.includes(thread)).length }).toEqual({ stored: [false], ...CLOSED, lines: 0 });
});

it("W2-BUSY a teammate busy through every attempt after the Forget: the hand-off is closed, never held, and Send again sends nothing", async () => {
  const word = "Harrowmeadle";
  store.patchBot(target.id, { busy: true });
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the gate hinge`, depth: 0 }, 1);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  // parked on the busy teammate: its first attempt is counted
  await waitFor(() => (rows()[0] && JSON.parse(rows()[0]!.item).attempts === 1) || undefined);
  forget(word);
  // each busy period ends and the teammate is busy again, past the last attempt
  for (let attempt = 0; attempt <= MAX_BUSY_ATTEMPTS && !findDelegationReceipt(queued.id!); attempt++) {
    releaseDelegationsWaitingOn(target.id);
    drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
    await sleep(100);
  }
  await waitFor(() => findDelegationReceipt(queued.id!));
  const again = resendHeldDelegation(commsBus, queued.id!);
  await sleep(200);
  const result = { ...outcome(queued.id!, word), again: again.result, notices: heldNotices.map(held => held.text) };
  console.info("FENCE8-W2-BUSY", JSON.stringify(result));
  expect({ ...outcome(queued.id!, word), again: again.result }).toEqual({ ...CLOSED, again: "not_held" });
});

it("W2-HELD a hand-off already held for the owner when the Forget commits: Send again sends nothing and closes it", async () => {
  const word = "Pellingstowe";
  store.patchBot(target.id, { busy: true });
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the cider press`, depth: 0 }, 1);
  for (let attempt = 1; attempt <= MAX_BUSY_ATTEMPTS && heldNotices.length === 0; attempt++) {
    releaseDelegationsWaitingOn(target.id);
    drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
    await waitFor(() => heldNotices.length > 0 || (rows()[0] && JSON.parse(rows()[0]!.item).attempts === attempt) || undefined);
  }
  expect({ held: heldNotices.length, rows: rows().length }, "setup: held for the owner before the Forget").toEqual({ held: 1, rows: 1 });
  forget(word);
  heldNotices.length = 0;
  store.patchBot(target.id, { busy: false });
  const again = resendHeldDelegation(commsBus, queued.id!);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  await sleep(300);
  const result = { ...outcome(queued.id!, word), again: again.result, replacement: again.id ?? null };
  console.info("FENCE8-W2-HELD", JSON.stringify(result));
  expect({ ...outcome(queued.id!, word), again: again.result, replacement: again.id ?? null }).toEqual({ ...CLOSED, again: "not_held", replacement: null });
});

it("W2-APPROVAL the owner allows a hand-off whose sender's Forget committed while the card was open: it never starts, a word-free cancelled receipt", async () => {
  const word = "Quindlebarrow";
  store.patchBot(from.id, { approvePeerComms: true });
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the mill race`, depth: 0 }, 1);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  const card = await waitFor(() => store.messagesFor(from.threadId).find(message => message.card?.requestId));
  expect({ engine: engine.length, tool: card.card?.tool }, "setup: the card waits, nothing started").toEqual({ engine: 0, tool: "delegate_bot" });
  forget(word);
  const allowed = resolvePeerComms(approvalBus, card.card!.requestId!, "allow");
  await waitFor(() => findDelegationReceipt(queued.id!) || engine.length > 0).catch(() => undefined);
  await sleep(200);
  const result = { allowed, ...outcome(queued.id!, word), rows: rows() };
  console.info("FENCE8-W2-APPROVAL", JSON.stringify(result));
  // the owner's answer must be accepted, and the row must end (a still-waiting row has no receipt: rowsLeft 1, receipt null)
  expect({ allowed, ...outcome(queued.id!, word) }).toEqual({ allowed: true, ...CLOSED });
});

/** The owner allows the hand-off's approval card (the answer must be accepted). */
async function allowCard(): Promise<boolean> {
  const card = await waitFor(() => store.messagesFor(from.threadId).find(message => message.card?.requestId));
  expect({ engine: engine.length, tool: card.card?.tool }, "setup: the card waits, nothing started").toEqual({ engine: 0, tool: "delegate_bot" });
  return resolvePeerComms(approvalBus, card.card!.requestId!, "allow");
}

it("W2-BUSY-ALLOW the owner allowed, the teammate was busy, then the Forget committed: when the teammate frees, the hand-off never starts", async () => {
  const word = "Tollerbriddle";
  store.patchBot(from.id, { approvePeerComms: true });
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the wool store`, depth: 0 }, 1);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  // the teammate turns busy while the card is open, so the allowed hand-off parks on it
  store.patchBot(target.id, { busy: true });
  const allowed = await allowCard();
  await waitFor(() => (rows()[0] && JSON.parse(rows()[0]!.item).attempts >= 1) || undefined);
  expect({ engine: engine.length, rows: rows().length }, "setup: allowed, waiting on the busy teammate").toEqual({ engine: 0, rows: 1 });
  forget(word);
  store.patchBot(target.id, { busy: false });
  releaseDelegationsWaitingOn(target.id);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  await waitFor(() => findDelegationReceipt(queued.id!) || engine.length > 0).catch(() => undefined);
  await sleep(200);
  console.info("FENCE8-W2-BUSY-ALLOW", JSON.stringify({ allowed, ...outcome(queued.id!, word), rows: rows() }));
  expect({ allowed, ...outcome(queued.id!, word) }).toEqual({ allowed: true, ...CLOSED });
});

it("W2-SPEND-ALLOW the owner allowed, then the Forget committed while the allowed start waited in its spend check: no start", async () => {
  const word = "Wimblestave";
  store.patchBot(from.id, { approvePeerComms: true });
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: `Fixture: ask ${word} about the dovecote`, depth: 0 }, 1);
  let parked = false, admitted!: () => void;
  const spendWait = new Promise<void>(resolve => { admitted = resolve; });
  drainDelegationsRaw(commsBus, approvalBus, from.threadId, runTarget, {
    startTurn: async (_botId: string, text: string, turn: HandoffTurnOptions) => {
      parked = true;
      await spendWait;
      writePrompt(commsBus, turn.delegationRun, turn.threadId, text);
      engine.push(text);
    },
  });
  const allowed = await allowCard();
  await waitFor(() => parked);
  const linesBefore = linesElsewhere(word);
  forget(word);
  admitted();
  await waitFor(() => findDelegationReceipt(queued.id!) || engine.length > 0).catch(() => undefined);
  await sleep(200);
  console.info("FENCE8-W2-SPEND-ALLOW", JSON.stringify({ allowed, linesBefore, ...outcome(queued.id!, word) }));
  expect({ allowed, ...outcome(queued.id!, word), lines: linesElsewhere(word).filter(thread => !linesBefore.includes(thread)).length }).toEqual({ allowed: true, ...CLOSED, lines: 0 });
});
