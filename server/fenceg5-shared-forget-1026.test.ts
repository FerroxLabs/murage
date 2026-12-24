// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 19, shared work (Astra DESIGN-FENCE 1216 row 19, "done-when-only and source-only crossings"). Owners: these witnesses and the
// fix (handoff-dispatch.ts decide()'s shared Forget hold, launch's) = MC63 (cl-fenceg5); the Forget's delegations place (pending-delegations-schema.ts
// forgetInDelegations) = MC63; the room request store = its module owner; the word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
// A hand-off queued as shared work keeps the teammate's brief (doneWhen, reason) in its own row, apart from the request's payload. A Forget that hits
// only the brief marks the row but leaves the request as it was, so nothing held the request.
//   SHARED-DONEWHEN  the words are only in the done-when: the hand-off ends with a word-free cancelled receipt, its request ends cancelled and
//                    is not runnable, nothing starts (base: the request stays queued with the rewritten brief, still runnable)
//   SHARED-REASON    the same with the words only in the reason
//   SHARED-CLEAN     control: a Forget of other words leaves the shared hand-off and its request waiting as they were
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import type { CommsBus } from "./comms-visibility.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { _resetPending, findDelegationReceipt, queueDelegation } from "./delegations.ts";
import { forgetWordsInMessages } from "./message-db.ts";
import { serviceQueue } from "./narrow-denials.ts";
import type { ApprovalBus } from "./peer-approval.ts";
import { insertRoomRequest, roomRequest, runnableRoomRequestIds } from "./room-requests.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { serviceQueueFixture } from "./testing/service-queue-fixture.ts";
import { drainDelegations, heldNotices } from "./testing/handoff-turn.ts";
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
  store.patchBot(target.id, { name: "Fence19 mate" });
  commsBus = { store, broadcast: () => {} };
  const producer = serviceQueueFixture(store);
  producer.queue(serviceQueue("peer"));
  approvalBus = { store, broadcast: () => {}, authorityFor: producer.authorityFor };
});
afterAll(async () => { await reopen(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const forget = (word: string) => forgetWordsInMessages([word], [from.threadId], []);
const rows = () => database().prepare("SELECT id, item FROM pending_delegations WHERE source_thread_id=?").all(from.threadId) as Array<{ id: string; item: string }>;

/** A hand-off queued as shared work (delegations.test.ts "already queued as shared work"): its request carries the message only, as the shared start reads it. */
function queueShared(input: { message: string; doneWhen?: string; reason?: string }): string {
  const queued = queueDelegation(commsBus, from, { toBotId: target.id, depth: 0, ...input }, 1);
  expect(queued.result, "setup: queued").toBe("ok");
  const db = database();
  const row = insertRoomRequest(db, { id: queued.id!, groupId: "g", verb: "ask", fromKind: "bot", toBotId: target.id, targetThreadId: "task-shared-1", admissionKey: `ask:delegation:${queued.id}`, now: 1,
    payloadText: input.message, lineage: { rootThreadId: from.threadId, origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false } }).request;
  db.prepare("INSERT INTO shared_request_provenance(request_id, origin) VALUES(?, 'none')").run(row.id);
  return queued.id!;
}
async function crossing(id: string, word: string) {
  const heldBefore = rows().map(row => JSON.parse(row.item).forgetHeld === true);
  drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
  for (let waited = 0; waited < 3_000 && !findDelegationReceipt(id); waited += 50) await sleep(50);
  await sleep(200);
  const receipt = findDelegationReceipt(id);
  const db = database();
  return {
    heldBefore, engine: engine.length, receipt: receipt?.status ?? null, receiptWords: JSON.stringify(receipt ?? {}).includes(word),
    request: roomRequest(db, id)?.state ?? null, runnable: runnableRoomRequestIds(db).includes(id), rowsLeft: rows().length,
  };
}
const CLOSED = { heldBefore: [true], engine: 0, receipt: "cancelled", receiptWords: false, request: "cancelled", runnable: false, rowsLeft: 0 };

it("SHARED-DONEWHEN a Forget that hits only the done-when of shared work: the hand-off and its request end cancelled, nothing runs the rewritten brief", async () => {
  const word = "Tamblewick";
  const id = queueShared({ message: "Fixture: tidy the seed shelf", doneWhen: `${word} has the seed list` });
  forget(word);
  const result = await crossing(id, word);
  console.info("FENCE19-SHARED-DONEWHEN", JSON.stringify(result));
  expect(result).toEqual(CLOSED);
});

it("SHARED-REASON a Forget that hits only the reason of shared work: the hand-off and its request end cancelled", async () => {
  const word = "Corvellane";
  const id = queueShared({ message: "Fixture: count the fence posts", reason: `${word} asked for it` });
  forget(word);
  const result = await crossing(id, word);
  console.info("FENCE19-SHARED-REASON", JSON.stringify(result));
  expect(result).toEqual(CLOSED);
});

it("SHARED-CLEAN control: a Forget of other words leaves shared work and its request waiting", async () => {
  const id = queueShared({ message: "Fixture: oil the barn hinge", doneWhen: "the hinge is quiet" });
  forget("Wendlesorrow");
  const result = await crossing(id, "Wendlesorrow");
  console.info("FENCE19-SHARED-CLEAN", JSON.stringify(result));
  expect({ heldBefore: result.heldBefore, receipt: result.receipt, request: result.request, rowsLeft: result.rowsLeft }).toEqual({ heldBefore: [false], receipt: null, request: "queued", rowsLeft: 1 });
});
