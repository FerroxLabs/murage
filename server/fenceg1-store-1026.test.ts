// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, joint Fable+Astra table (DESIGN-FENCE-FABLE-1216 as corrected by DESIGN-FENCE-ASTRA-1216), the send store's guards G1/G2.
// Owners: these witnesses and the guards = MC63 (cl-fenceg1); the send store = q1026-typedstop; the word Forget = q1025-memraw-forget.
// OPEN NO-OWNER: none. Each case runs unchanged on 9ff438e691 (RED there) and on the tip (GREEN).
//   G2-MARK      (rows 9/17) a dispatched row whose words the Forget changes keeps its state but carries the Forget's durable mark
//   STEER-CROSS  (row 9) the line a steer writes after the Forget committed, from the words read before it, is recorded in the same commit
//   QUEUE-CROSS  (row 10) a refused steer falling back to the queue after the Forget: the row is held, never queued with its words
//   REQUEUE-DELIVERED (row 8) a delivered steer whose line the Forget recorded is never put back with the line's words: it is held
//   FROM-LINE    (row 2) a queued row run from a line the Forget recorded is never dispatched (startFromLine): held, nothing started
//   QUESTION-HOLD (row 22) a waiting question send the question rule rewrote is held like any other send (no exemption)
//   CLEAN        control: the same steps with no Forget keep the ordinary behaviour
// Made-up words only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import * as sends from "./send-store.ts";
import { SendStore, forgetInOwnerSends } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { forgottenForEngine, recordForgetRefs } from "./forget-refs.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "[forgotten]";
const WORD = "Velmorrow";
const dirs: string[] = [];
const handles: DatabaseSync[] = [];
function openDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "fenceg1-store-"));
  dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  handles.push(db);
  return db;
}
afterEach(() => { for (const h of handles.splice(0)) { try { h.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) removeTempDirSync(d); });

const accept = (store: SendStore, text: string, sendId: string) =>
  store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, fingerprint: sendFingerprint(text), sendId }).row;
const line = (text: string) => text.split(WORD).join(MARK);
// fencefix1 item 5: a hold names its row by queue_id (send-store.ts sendHoldKey)
const heldOf = (db: DatabaseSync, row: { threadId: string; queueId: string }) => (sends as { forgetHeld?: (db: DatabaseSync, row: { threadId: string; queueId: string }) => boolean }).forgetHeld?.(db, row) ?? false;
const forgetQuestion = forgetInOwnerSends as unknown as (db: DatabaseSync, line: (text: string) => string, threads: null, lines: Map<string, string>, skip: Set<number>, changed: Set<number>) => unknown;

it("G2-MARK and STEER-CROSS: a dispatched row the Forget crossed is marked, and the steer's late line is recorded in the same commit", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = accept(store, `Tell ${WORD} about the barge`, "fenceg1-steer-a");
  store.markDispatched(row.seq);
  forgetInOwnerSends(db, line, null);
  const marked = { status: store.bySeq(row.seq)!.status, held: heldOf(db, row) };
  // the steer's await ends after the commit: its line is written from the words read before it (index.ts admitDirectSend)
  store.settleWithLine(row.seq, "unconfirmed", "fenceg1-line-a", () => ({ id: "fenceg1-line-a" }));
  expect({ marked, recorded: forgottenForEngine(db, "t1").message("fenceg1-line-a") }).toEqual({ marked: { status: "dispatched", held: true }, recorded: true });
});

it("QUEUE-CROSS: a refused steer falling back to the queue after the Forget leaves the row held, never queued", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = accept(store, `Ask ${WORD} for the map`, "fenceg1-queue-a");
  store.markDispatched(row.seq);
  forgetInOwnerSends(db, line, null);
  store.queue(row.seq);
  const now = store.bySeq(row.seq)!;
  expect({ status: now.status, held: heldOf(db, row), words: now.text.includes(WORD) }).toEqual({ status: "refused", held: true, words: false });
});

it("REQUEUE-DELIVERED: a delivered steer whose line the Forget recorded is held, never put back with the line's words", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = accept(store, `Bring ${WORD} the ledger`, "fenceg1-requeue-a");
  store.markDispatched(row.seq);
  store.settleWithLine(row.seq, "delivered", "fenceg1-line-b", () => ({ id: "fenceg1-line-b" }));
  // the Forget records the delivered line (the lines map: the line holds the words; the chat keeps them)
  forgetInOwnerSends(db, line, null, new Map([["t1\nfenceg1-line-b", line(`Bring ${WORD} the ledger`)]]));
  recordForgetRefs(db, [{ kind: "message", threadId: "t1", id: "fenceg1-line-b" }]);
  // the running turn then ends before the engine answered it (index.ts requeueSteers)
  store.requeueDelivered(row.seq, "fenceg1-line-b", `Bring ${WORD} the ledger`);
  const now = store.bySeq(row.seq)!;
  expect({ status: now.status, words: now.text.includes(WORD) }).toEqual({ status: "refused", words: false });
});

it("FROM-LINE: a queued row run from a line the Forget recorded is never dispatched", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = accept(store, `Send ${WORD} the plans`, "fenceg1-fromline-a");
  store.queue(row.seq, "fenceg1-line-c");
  recordForgetRefs(db, [{ kind: "message", threadId: "t1", id: "fenceg1-line-c" }]);
  let threw: unknown;
  try { store.startFromLine(row.seq, "fenceg1-line-c"); } catch (error) { threw = (error as { code?: unknown }).code ?? "error"; }
  expect({ status: store.bySeq(row.seq)!.status, threw }).toEqual({ status: "refused", threw: "forget_held" });
});

it("QUESTION-HOLD: a waiting question send the question rule rewrote is held like any other send", () => {
  const db = openDb(), store = new SendStore(() => db);
  const row = accept(store, `Answer: ${WORD}`, `ask-fenceg1-question-a`);
  store.queue(row.seq);
  // the question rule (message-db.ts forgetInQuestionSends) already rewrote its words and hands the row over as skipped and changed
  db.prepare("UPDATE owner_sends SET text=? WHERE seq=?").run(line(`Answer: ${WORD}`), row.seq);
  forgetQuestion(db, line, null, new Map(), new Set([row.seq]), new Set([row.seq]));
  expect({ status: store.bySeq(row.seq)!.status, held: heldOf(db, row) }).toEqual({ status: "refused", held: true });
});

it("CLEAN control: with no Forget, the steer's line is not recorded, the fallback queues, the delivered steer and the from-line row run", () => {
  const db = openDb(), store = new SendStore(() => db);
  const a = accept(store, "Plain steer line", "fenceg1-clean-a");
  store.markDispatched(a.seq);
  store.settleWithLine(a.seq, "delivered", "fenceg1-line-d", () => ({ id: "fenceg1-line-d" }));
  expect(store.requeueDelivered(a.seq, "fenceg1-line-d", "Plain steer line")).toBe(true);
  const b = accept(store, "Plain queued line", "fenceg1-clean-b");
  store.markDispatched(b.seq);
  store.queue(b.seq);
  const c = accept(store, "Plain from-line", "fenceg1-clean-c");
  store.queue(c.seq, "fenceg1-line-e");
  store.startFromLine(c.seq, "fenceg1-line-e");
  expect({ recorded: forgottenForEngine(db, "t1").message("fenceg1-line-d"), a: store.bySeq(a.seq)!.status, b: store.bySeq(b.seq)!.status, c: store.bySeq(c.seq)!.status })
    .toEqual({ recorded: false, a: "queued", b: "queued", c: "started" });
});
