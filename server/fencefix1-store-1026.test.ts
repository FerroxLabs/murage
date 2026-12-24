// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the send store after Astra's BLOCK on fix/fenceg1 (_small/REVIEW-FENCEG1-ASTRA-1216.md items 2, 4 and 5). Owners: these
// witnesses and the fixes (send-store.ts queue, settleRow, sendHoldKey + initializeOwnerSends; forget-refs.ts forgetHeldSend,
// rekeySeqSendHolds) = MC63 (cl-fencefix1); the send store = q1026-typedstop; the word Forget = q1025-memraw-forget; the late-steer
// reconciliation = steer-late.ts (unchanged). OPEN NO-OWNER: none. Each case runs unchanged on 7cac094cc7 (RED there) and on the tip (GREEN).
//   QUOTE-QUEUE   (item 2) "Yes" replying to a line a Forget recorded while it waited: put in line (index.ts queueIt), it is held with no
//                 prompt, never queued with the cached quote, even though its own words are clean. Control: an unrecorded quote queues.
//   LATE-REQUEUE  (item 4) an unconfirmed steer the Forget marked gets a definitive late rejection (steer-late.ts requeue, then release):
//                 the refused chip under its hold, listed in pending sends, never a scrubbed unconfirmed row
//   LATE-PASSED   (item 4) the same rejection after a later send passed it (steer-late.ts fail): the refused chip too, never a hidden failure
//   PRUNE-REUSE   (item 5) the Forget-marked newest delivered row is pruned; the next clean send gets its seq number: no hold on it, it is
//                 dispatched. A hold an earlier build keyed by seq is re-keyed for the row it held, dropped on a reused number.
// Made-up words only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { SendStore, forgetHeld, forgetInOwnerSends } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { reconcileLateSteer } from "./steer-late.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "[forgotten]";
const WORD = "Velmorrow";
const dirs: string[] = [];
const handles: DatabaseSync[] = [];
function openDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "fencefix1-store-"));
  dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  handles.push(db);
  return db;
}
afterEach(() => { for (const h of handles.splice(0)) { try { h.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) removeTempDirSync(d); });

const accept = (store: SendStore, text: string, sendId: string, replyToId?: string) =>
  store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, fingerprint: sendFingerprint(text, replyToId), sendId, ...(replyToId ? { replyToId } : {}) }).row;
const line = (text: string) => text.split(WORD).join(MARK);

it("QUOTE-QUEUE: a clean reply whose quoted line a Forget recorded is held with no prompt when it is put in line; an unrecorded quote queues", () => {
  const db = openDb(), store = new SendStore(() => db);
  const quoted = accept(store, "Yes", "fencefix1-quote-a", "fencefix1-quote-line");
  const clean = accept(store, "Yes", "fencefix1-quote-b", "fencefix1-other-line");
  // the Forget records the quoted line while the reply waits behind an earlier send (index.ts: the S2 import's await)
  recordForgetRefs(db, [{ kind: "message", threadId: "t1", id: "fencefix1-quote-line" }]);
  store.queue(quoted.seq, undefined, `Yes\n> Pack ${WORD} the tents`);
  store.queue(clean.seq, undefined, "Yes\n> Pack the tents");
  const now = store.bySeq(quoted.seq)!, other = store.bySeq(clean.seq)!;
  expect({
    quoted: { status: now.status, prompt: now.prompt, held: forgetHeld(db, now) },
    clean: { status: other.status, prompt: other.prompt, held: forgetHeld(db, other) },
  }).toEqual({ quoted: { status: "refused", prompt: null, held: true }, clean: { status: "queued", prompt: "Yes\n> Pack the tents", held: false } });
});

/** An unconfirmed steer (its line written, its late answer awaited) whose words the Forget then changed (the G2 crossing mark). */
function markedUnconfirmed(db: DatabaseSync, store: SendStore, sendId: string, lineId: string) {
  const row = accept(store, `Tell ${WORD} the route`, sendId);
  store.markDispatched(row.seq);
  store.settleWithLine(row.seq, "unconfirmed", lineId, () => ({ id: lineId }));
  store.holdForLateAnswer(row.seq);
  forgetInOwnerSends(db, line, null);
  return row;
}
/** steer-late.ts with the deps index.ts gives it for an owner send (index.ts reconcileLateSteer), the transcript patch aside. */
const lateRejection = (store: SendStore, seq: number, messageId: string, passed: boolean) => reconcileLateSteer({
  botExists: () => true, patchMessage: () => undefined, delivered: (s, id) => store.settle(s, "delivered", id), passedByLater: () => passed,
  requeue: (s, id) => store.queue(s, id), fail: (s, _thread, id) => store.settle(s, "failed", id, "lateRefused"),
  release: s => store.releaseLateAnswer(s), drain: () => {},
}, { botId: "bot-1", threadId: "t1", seq, messageId }, "rejected");
const chipOf = (db: DatabaseSync, store: SendStore, seq: number) => {
  const row = store.bySeq(seq)!;
  return { status: row.status, held: forgetHeld(db, row), listed: store.pending("t1").some(item => item.seq === seq), words: row.text.includes(WORD), kept: row.text.includes("the route") };
};

it("LATE-REQUEUE: a definitive late rejection of a Forget-marked unconfirmed steer leaves the refused chip, never a scrubbed row", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = markedUnconfirmed(db, store, "fencefix1-late-a", "fencefix1-late-line-a");
  expect(forgetHeld(db, store.bySeq(row.seq)!), "setup: the Forget marked the unconfirmed row").toBe(true);
  lateRejection(store, row.seq, "fencefix1-late-line-a", false);
  expect(chipOf(db, store, row.seq)).toEqual({ status: "refused", held: true, listed: true, words: false, kept: true });
});

it("LATE-PASSED: the same rejection after a later send passed it leaves the refused chip too, never a hidden failure", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = markedUnconfirmed(db, store, "fencefix1-passed-a", "fencefix1-passed-line-a");
  lateRejection(store, row.seq, "fencefix1-passed-line-a", true);
  expect(chipOf(db, store, row.seq)).toEqual({ status: "refused", held: true, listed: true, words: false, kept: true });
});

it("PRUNE-REUSE: a pruned Forget-marked row's seq number never carries its hold to the next send; an earlier build's seq-keyed hold is re-keyed or dropped", async () => {
  const db = openDb(), store = new SendStore(() => db);
  const marked = accept(store, `Bring ${WORD} the ledger`, "fencefix1-prune-a");
  store.markDispatched(marked.seq);
  forgetInOwnerSends(db, line, null);
  store.settleWithLine(marked.seq, "delivered", "fencefix1-prune-line-a", () => ({ id: "fencefix1-prune-line-a" }));
  expect(forgetHeld(db, store.bySeq(marked.seq)!), "setup: the delivered row carries the Forget's mark").toBe(true);
  // the pruner keeps a Forget-held row (fenceg3 High 3, merged from nbounds1), so the number is freed here as any other removal frees it
  expect(await store.pruneResolved(0, Date.now() + 60_000, 0), "the pruner keeps the Forget-held row").toBe(0);
  db.prepare("DELETE FROM owner_sends WHERE seq=?").run(marked.seq);
  const next = accept(store, "Bring the clean ledger", "fencefix1-prune-b");
  expect(next.seq, "setup: SQLite reused the number").toBe(marked.seq);
  const reused = { held: forgetHeld(db, next), dispatched: store.markDispatched(next.seq), status: store.bySeq(next.seq)!.status };

  // an earlier build's holds, keyed by seq: one on a row that was there when it was recorded, one on a number reused after it
  const legacy = accept(store, `Fetch ${WORD} the map`, "fencefix1-prune-c");
  db.prepare("UPDATE owner_sends SET status='refused', notice='refused', created_at=? WHERE seq=?").run(1_000, legacy.seq);
  const ref = (seq: number) => `forget_ref:t1\u0001send\u0001${seq}`;
  const put = db.prepare("INSERT OR IGNORE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, ?, 0)");
  put.run(ref(legacy.seq), 2_000);
  put.run(ref(next.seq), 2_000);
  const reopened = new SendStore(() => db);
  const after = { legacy: forgetHeld(db, reopened.bySeq(legacy.seq)!), next: forgetHeld(db, reopened.bySeq(next.seq)!),
    seqRefs: (db.prepare("SELECT COUNT(*) AS n FROM transcript_index_state WHERE name IN (?, ?)").get(ref(legacy.seq), ref(next.seq)) as { n: number }).n };
  expect({ reused, after }).toEqual({ reused: { held: false, dispatched: true, status: "dispatched" }, after: { legacy: true, next: false, seqRefs: 0 } });
});
