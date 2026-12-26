// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, the start of this version (recoverOwnerSends) with two sends the owner read as not sent, while the disk is still full: SQLite ends the
// whole transaction when a receipt cannot be saved, so neither chip is held yet. Neither message may then be queued, and what was noted beside the
// folder stays until a start could hold both. Before: the second receipt opened a new transaction, both rows went back in line and the notes went.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { recoverOwnerSends } from "./boot-recoveries.ts";
import { noteRefusedSend, openRefusedSends, refusedSends } from "./refused-sends.ts";
import { SendAttemptStore, initializeSendAttempts } from "./send-attempt-state.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { SendStore, sendStore } from "./send-store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let dir = "", db: DatabaseSync | undefined;
afterEach(() => { vi.restoreAllMocks(); sendStore.reset(); db?.close(); if (dir) removeTempDirSync(dir); });

it("a receipt that cannot be saved because the disk is full: no refused message goes back in line, and the next start holds each", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "refused-start-"));
  const data = join(dir, "data"); mkdirSync(data);
  const file = db = new DatabaseSync(join(data, "messages.db"));
  sendStore.use(() => file);
  sendStore.pending("t1"); initializeSendAttempts(file);
  openRefusedSends(data);
  for (const n of [1, 2]) {
    const text = `fixture words ${n}`;
    const { row } = sendStore.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, sendId: `refused-start-0${n}`, fingerprint: sendFingerprint(text) });
    expect({ noted: noteRefusedSend(row.queueId), receipt: sendStore.attemptFor(row)?.phase }, "setup: noted, with an open receipt").toEqual({ noted: true, receipt: "queued" });
  }
  const start = () => {
    openRefusedSends(data);
    recoverOwnerSends({ database: () => file, live: () => true, threadIsLive: () => true, broadcastSends: () => {}, io: { landed: () => undefined, appendReceipt: () => {} } });
    return { queued: sendStore.queuedCount("t1"), held: sendStore.pending("t1").filter(row => row.status === "refused").length, noted: refusedSends().ids.length };
  };
  file.exec("CREATE TRIGGER full_disk BEFORE UPDATE ON send_attempts WHEN NEW.phase='terminal' BEGIN SELECT RAISE(ROLLBACK,'database or disk is full'); END");
  expect(start(), "while the disk is full").toEqual({ queued: 0, held: 0, noted: 2 });
  file.exec("DROP TRIGGER full_disk");
  expect(start(), "once there is room").toEqual({ queued: 0, held: 2, noted: 0 });
});

it("a chat that cannot be given back because the disk is full: that start changes no waiting message, and the next one does all of it", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "unstarted-start-"));
  const file = db = new DatabaseSync(join(dir, "messages.db"));
  sendStore.use(() => file);
  sendStore.pending("t1"); initializeSendAttempts(file);
  const text = "fixture words a crash left waiting";
  const { row } = sendStore.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, sendId: "unstarted-start-01", fingerprint: sendFingerprint(text) });
  // another chat's turn ended with no engine, and the run died before it gave that chat back
  const attempts = new SendAttemptStore(file);
  const { attemptId } = attempts.create({ ownerId: "bot-2", botId: "bot-2", threadId: "t2", sendId: "ended-01", fingerprint: "f", isolated: false, queueOnly: false, queueId: "ended-queue-01" });
  for (const key of attempts.bind([attemptId], { generation: "ended", providerInstanceId: "engine" })) {
    const receipt = attempts.byId(key.attemptId)!; attempts.settleAttempt(key, receipt.revision, "failed", { binding: key, delivery: receipt.delivery });
  }
  const now = () => ({ message: sendStore.bySeq(row.seq)?.status, chatHeld: attempts.releaseOwed("t2") });
  expect(now(), "setup").toEqual({ message: "sending", chatHeld: true });
  file.exec("CREATE TRIGGER full_disk BEFORE UPDATE ON turn_cleanup_owed BEGIN SELECT RAISE(ROLLBACK,'database or disk is full'); END");
  expect(() => sendStore.recover()).toThrow();
  expect({ ...now(), open: file.isTransaction }, "while the disk is full").toEqual({ message: "sending", chatHeld: true, open: false });
  file.exec("DROP TRIGGER full_disk");
  expect(sendStore.recover().requeued.map(sent => sent.seq)).toEqual([row.seq]);
  expect(now(), "once there is room").toEqual({ message: "queued", chatHeld: false });
});

it("another program has the database at the start and after it: a chat with something left waiting starts nothing; once it lets go, that chat is recovered and what this run accepted, there or elsewhere, is not touched", () => {
  vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "busy-start-"));
  const data = join(dir, "data"); mkdirSync(data);
  const file = db = new DatabaseSync(join(data, "messages.db"));
  file.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=50");
  const put = (into: SendStore, threadId: string, text: string) => into.accept({ kind: "bot", ownerId: "bot-1", threadId, text, sendId: `busy-${threadId}-${text}`.replaceAll(" ", "-"), fingerprint: sendFingerprint(text) }).row;
  const earlier = new SendStore(); earlier.use(() => file); earlier.pending("t1"); initializeSendAttempts(file);
  const stopped = put(earlier, "t1", "under a Stop"); earlier.markStopped("t1");
  const undecided = put(earlier, "t1", "no answer yet"), handed = put(earlier, "t2", "handed over"); earlier.markDispatched(handed.seq);
  sendStore.use(() => file); sendStore.pending("t1"); openRefusedSends(data);
  const receipts: string[] = [], state = (row: { seq: number }) => sendStore.bySeq(row.seq)?.status;
  const other = new DatabaseSync(join(data, "messages.db")); other.exec("BEGIN IMMEDIATE");
  try {
    recoverOwnerSends({ database: () => file, live: () => true, threadIsLive: () => true, broadcastSends: () => {}, io: { landed: () => undefined, appendReceipt: row => { receipts.push(row.text); } } });
    for (let pass = 0; pass < 2; pass++) expect([sendStore.startHeld("t1"), sendStore.drainable("t1", "bot"), sendStore.startHeld("t2")], "while it is busy").toEqual([true, [], true]);
    expect(() => sendStore.holdLeftovers(["t1"], () => true), "nothing is sorted before it is recovered").toThrow();
    expect(sendStore.startHeld("t3"), "a chat with nothing left waiting").toBe(false);
  } finally { other.exec("ROLLBACK"); other.close(); }
  // this run's own sends, at every stage, before the chats are asked again
  const deciding = put(sendStore, "t1", "being decided"), running = put(sendStore, "t2", "running now"), elsewhere = put(sendStore, "t3", "running elsewhere");
  sendStore.markDispatched(running.seq); sendStore.markDispatched(elsewhere.seq); sendStore.holdForLateAnswer(elsewhere.seq, true);
  expect([sendStore.startHeld("t1"), sendStore.startHeld("t2"), sendStore.startHeld("t3")]).toEqual([false, false, false]);
  expect([stopped, undecided, handed].map(state), "left by the last run").toEqual(["refused", "queued", "unconfirmed"]);
  expect([deciding, running, elsewhere].map(state), "accepted by this run").toEqual(["sending", "dispatched", "dispatched"]);
  expect(sendStore.hasLateOpen("t3"), "an answer still to come elsewhere").toBe(true);
  expect(receipts).toEqual(["handed over"]);
  expect(sendStore.drainable("t1", "bot").map(row => row.text)).toEqual(["no answer yet"]);
});
