// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A second message that went into a running turn (send-store.ts FollowUp): the row says which turn has it, and one transaction settles it, once,
// whoever comes first: the end of the turn, a late answer, a Stop, a start.
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { type FollowUpIo, type FollowUpKey, forgetHeld, forgetInOwnerSends, initializeOwnerSends, neutralizeRestoredSends, SendStore } from "./send-store.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { initializeSendAttempts } from "./send-attempt-state.ts";
import { openSqlite, type DatabaseSync } from "./sqlite-open.ts";

let db: DatabaseSync, sends: SendStore, lines: Map<string, { text: string; uncertain: boolean }>, notices: number;
const io: FollowUpIo = {
  line: row => lines.get(row.messageId!),
  markUncertain: (_row, id) => { lines.get(id)!.uncertain = true; notices++; },
  appendLine: (row, id, uncertain) => { lines.set(id, { text: row.text, uncertain }); if (uncertain) notices++; },
};
beforeEach(() => {
  db = openSqlite(":memory:"); sends = new SendStore(() => db); lines = new Map(); notices = 0;
  initializeSendAttempts(db);
});
const GENERATION = "turn-1";
/** A message handed to the running turn; `line`: the engine took it and its line is in the chat. */
function handed(line: boolean, threadId = "chat", text = "second message"): { seq: number; key: FollowUpKey; lineId?: string } {
  const { row } = sends.accept({ kind: "bot", ownerId: "bot", threadId, sendId: randomUUID(), text, fingerprint: text });
  sends.markDispatched(row.seq, undefined, true);
  const key = { ownerId: "bot", threadId, queueId: row.queueId, generation: GENERATION };
  sends.openFollowUp(key, "steer-1");
  if (!line) return { seq: row.seq, key };
  const lineId = randomUUID();
  sends.settleWithLine(row.seq, "delivered", lineId, () => { lines.set(lineId, { text, uncertain: false }); });
  return { seq: row.seq, key, lineId };
}
const now = (seq: number) => { const row = sends.bySeq(seq)!; return [row.status, row.followUp?.state]; };

it.each([true, false])("one settlement only: every later one changes nothing (its line is there: %s)", line => {
  for (const [to, status] of [["ready", "queued"], ["review", "unconfirmed"], ["cancelled", "delivered"], ["done", "delivered"]] as const) {
    const { seq, key } = handed(line, `chat-${to}`);
    expect(sends.settleFollowUp(key, to, io)).toBe(true);
    expect(now(seq)).toEqual([status, to]);
    if (to === "done") expect(lines.get(sends.bySeq(seq)!.messageId!)).toEqual({ text: "second message", uncertain: false });
    const count = lines.size, said = notices;
    expect(sends.settleFollowUp(key, to, io)).toBe(false);
    expect(sends.settleFollowUp(key, "review", io)).toBe(false);
    expect([now(seq), lines.size, notices]).toEqual([[status, to], count, said]);
  }
});

it("only the turn, chat, bot and message it names", () => {
  const { seq, key } = handed(true);
  for (const other of [{ generation: "turn-2" }, { threadId: "other" }, { ownerId: "other" }, { queueId: "other" }]) expect(sends.settleFollowUp({ ...key, ...other }, "ready", io)).toBe(false);
  expect(now(seq)).toEqual(["delivered", "open"]);
});

it("a deleted chat's message never writes into the one that got its row number", () => {
  const { seq, key } = handed(true);
  db.prepare("DELETE FROM owner_sends WHERE seq=?").run(seq);
  const next = handed(true, "new chat", "other words");
  expect(next.seq).toBe(seq);
  for (const to of ["ready", "review", "cancelled", "done"] as const) expect(sends.settleFollowUp(key, to, io)).toBe(false);
  expect([now(seq), sends.bySeq(seq)!.text, lines.get(next.lineId!)!.uncertain]).toEqual([["delivered", "open"], "", false]);
});

it.each(["taken", "uncertain", "reviewed", "no line"] as const)("a Forget of its words before its turn failed: held for the owner without them, never put back in line (%s)", kind => {
  const { seq, key, lineId } = handed(kind === "taken" || kind === "reviewed", "chat", "the juniper code");
  let line = lineId;
  if (kind === "uncertain") { line = randomUUID(); sends.settleWithLine(seq, "unconfirmed", line, () => { lines.set(line!, { text: "the juniper code", uncertain: true }); }); }
  if (kind === "reviewed") sends.settleFollowUp(key, "review", io);
  // the line stays the owner's; what the Forget recorded of it, and what it rewrites in the send's own row
  if (line) recordForgetRefs(db, [{ kind: "message", threadId: "chat", id: line }]);
  forgetInOwnerSends(db, text => text.replaceAll("juniper", "[forgotten]"), null);
  sends.settleFollowUp(key, "ready", io);
  if (kind === "reviewed") expect(() => sends.startFromLine(seq, line!)).toThrow("held by a Forget"); // its own row had no words left to mark: the start holds it
  const row = sends.bySeq(seq)!;
  expect([row.status, row.text.includes("juniper"), forgetHeld(db, row)]).toEqual(["refused", false, true]);
  for (const to of ["ready", "review", "cancelled", "done"] as const) expect(() => sends.settleFollowUp(key, to, io)).not.toThrow();
  sends.recoverFollowUps(io); sends.recover();
  expect([sends.bySeq(seq)!.status, sends.bySeq(seq)!.text.includes("juniper")]).toEqual(["refused", false]);
});

it("restored from a backup: neither the restore nor two starts put it back in line", () => {
  const open = handed(true), waits = handed(true, "other chat");
  sends.settleFollowUp(waits.key, "ready", io);
  neutralizeRestoredSends(db, "restore-1");
  for (let start = 0; start < 2; start++) {
    sends.recoverFollowUps(io); sends.recover();
    expect([open, waits].map(one => sends.bySeq(one.seq)!.status)).toEqual(["unconfirmed", "refused"]);
  }
});

it("put back: from the line it has, or with its words when it has none; the queue takes it once", () => {
  for (const line of [true, false]) {
    const { seq, key, lineId } = handed(line, `chat-${line}`);
    sends.settleFollowUp(key, "ready", io);
    const row = sends.bySeq(seq)!;
    expect([row.text, row.existingMessageId]).toEqual(["second message", lineId ?? null]);
    sends.markDispatchedMany([seq]);
    expect(() => sends.markDispatchedMany([seq])).toThrow("not waiting");
    expect(now(seq)).toEqual(["dispatched", "claimed"]);
    // the turn that had it ends once more, late: the one that runs it now keeps it
    for (const to of ["ready", "review"] as const) expect(sends.settleFollowUp(key, to, io)).toBe(false);
    expect(now(seq)).toEqual(["dispatched", "claimed"]);
  }
});

it("a failing line takes the whole settlement back", () => {
  const { seq, key } = handed(false);
  expect(() => sends.settleFollowUp(key, "review", { ...io, appendLine: () => { throw new Error("database or disk is full"); } })).toThrow("full");
  expect(now(seq)).toEqual(["dispatched", "open"]);
  expect(sends.settleFollowUp(key, "review", io)).toBe(true);
  expect([lines.size, notices]).toEqual([1, 1]);
});

it("without the record the words are not handed over, and an older row owes nothing", () => {
  const { row } = sends.accept({ kind: "bot", ownerId: "bot", threadId: "chat", sendId: "a", text: "x", fingerprint: "x" });
  const key = { ownerId: "bot", threadId: "chat", queueId: row.queueId, generation: GENERATION };
  expect(() => sends.openFollowUp(key, "steer-1")).toThrow("moved on");
  sends.markDispatched(row.seq, undefined, true);
  expect(sends.settleFollowUp(key, "ready", io)).toBe(false);
  expect(now(row.seq)).toEqual(["dispatched", undefined]);
});

it("ended for good: neither a late refusal nor the queue puts it back", () => {
  const { seq, key } = handed(false);
  sends.settleFollowUp(key, "cancelled", io);
  sends.queue(seq);
  expect(sends.requeueDelivered(seq, sends.bySeq(seq)!.messageId!, "second message")).toBe(false);
  expect([now(seq), lines.size, notices]).toEqual([["delivered", "cancelled"], 1, 0]);
});

it("the record is kept beside the table 1.0.26 knows, and leaves once its message is gone", () => {
  const { seq } = handed(true), kept = handed(true, "other chat");
  expect((db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).at(-1)!.name).toBe("late_refused");
  db.prepare("DELETE FROM owner_sends WHERE seq=?").run(seq);
  initializeOwnerSends(db);
  expect(db.prepare("SELECT name FROM transcript_index_state WHERE name LIKE 'follow_up_1029:%'").all().map(row => String(row.name).split("\n")[0])).toEqual([`follow_up_1029:${kept.key.queueId}`]);
  expect(now(kept.seq)).toEqual(["delivered", "open"]);
});

/** Bound to a turn of its own, as the queue does when it takes the message. */
const taken = (seq: number, claim = "turn-2") => { sends.markDispatchedMany([seq]); return sends.bindBatch([seq], claim, "engine")[0]!; };

it("the owner's Stop finds what the chat still owes: in the stopped turn, back in line, or running as its own turn; no other chat's", () => {
  const open = handed(true), back = handed(false), other = handed(true, "other chat");
  sends.settleFollowUp(back.key, "ready", io);
  expect(sends.followUpsOf("chat", GENERATION, true).map(row => row.seq)).toEqual([open.seq, back.seq]);
  expect(sends.followUpsOf("chat", GENERATION).map(row => row.seq)).toEqual([open.seq]);
  taken(back.seq);
  expect(sends.followUpsOf("chat", "turn-2", true).map(row => row.seq)).toEqual([back.seq]);
  for (const key of [open.key, { ...back.key, generation: "turn-2" }]) expect(sends.settleFollowUp(key, "cancelled", io)).toBe(true);
  expect([now(open.seq)[1], now(back.seq)[1], now(other.seq)[1]]).toEqual(["cancelled", "cancelled", "open"]);
});

it("a start: the turn that had it finished, it was stopped, or nobody can say; twice changes nothing more", () => {
  const settled = handed(true, "finished"), stopped = handed(true, "stopped"), unsure = handed(true, "unsure"), noLine = handed(false, "no line");
  const { row } = sends.accept({ kind: "bot", ownerId: "bot", threadId: "finished", sendId: randomUUID(), text: "first", fingerprint: "first", status: "queued" });
  const binding = taken(row.seq, GENERATION), attempts = sends.attempts()!;
  db.prepare("UPDATE send_attempts SET delivery='submitted' WHERE attempt_id=?").run(binding.attemptId);
  expect(attempts.settleAttempt(binding, attempts.byId(binding.attemptId)!.revision, "completed", { binding, delivery: "submitted" }).kind).toBe("committed");
  sends.markStopped("stopped");
  for (let start = 0; start < 2; start++) {
    sends.recoverFollowUps(io); sends.recover();
    expect([settled, stopped, unsure, noLine].map(one => now(one.seq))).toEqual([["delivered", "done"], ["refused", "ready"], ["unconfirmed", "review"], ["unconfirmed", "review"]]);
    expect([...lines.values()].map(line => line.uncertain)).toEqual([false, false, true, true]);
    expect(notices).toBe(2);
  }
});

it("a start: taken for its own turn, it waits again once unless an engine may have it", () => {
  const unsent = handed(false, "unsent"), sent = handed(false, "sent");
  for (const { key } of [unsent, sent]) sends.settleFollowUp(key, "ready", io);
  taken(unsent.seq);
  const binding = taken(sent.seq), attempts = sends.attempts()!;
  db.prepare("UPDATE send_attempt_bindings SET invocation_released=1 WHERE attempt_id=?").run(binding.attemptId);
  expect(attempts.handBackUnsent(binding.attemptId)).toBe(false);
  sends.recoverFollowUps(io);
  expect([now(unsent.seq), now(sent.seq)]).toEqual([["queued", "ready"], ["dispatched", "claimed"]]);
  sends.recoverFollowUps(io);
  expect(now(unsent.seq)).toEqual(["queued", "ready"]);
  expect(taken(unsent.seq, "turn-3").generation).toBe("turn-3");
});

it("a step back holds what waits, marks what nobody can say, and takes the record away; a failing write changes nothing", () => {
  const waits = handed(true, "waits"), unsure = handed(true, "unsure"), noLine = handed(false, "no line");
  sends.settleFollowUp(waits.key, "ready", io);
  const all = () => db.prepare("SELECT * FROM owner_sends ORDER BY seq").all();
  const records = () => db.prepare("SELECT name FROM transcript_index_state WHERE name LIKE 'follow_up_1029:%' ORDER BY name").all();
  const before = [all(), records()];
  expect(() => sends.holdForStepBack([], { ...io, markUncertain: () => { throw new Error("disk I/O error"); } })).toThrow("disk I/O");
  expect([all(), records()]).toEqual(before);
  sends.holdForStepBack([], io);
  expect(all().map(row => [row.seq, row.status, row.notice, row.text])).toEqual([
    [waits.seq, "refused", "refused", "second message"], [unsure.seq, "unconfirmed", "notConfirmed", ""], [noLine.seq, "unconfirmed", "notConfirmed", "second message"]]);
  expect(records()).toEqual([]);
  expect(lines.get(unsure.lineId!)!.uncertain).toBe(true);
});

it("a late end or Stop of the original turn cannot settle a claimed continuation", () => {
  const { key, seq } = handed(true);
  sends.settleFollowUp(key, "ready", io);
  taken(seq);
  for (const to of ["done", "cancelled"] as const) expect(sends.settleFollowUp(key, to, io)).toBe(false);
  expect(sends.settleFollowUp({ ...key, generation: "turn-2" }, "cancelled", io)).toBe(true);
});

it("a delayed refusal from before Restore cannot requeue an open message", () => {
  const { key, seq } = handed(true);
  neutralizeRestoredSends(db, "restored");
  expect(sends.settleFollowUp(key, "ready", io)).toBe(false);
  sends.recoverFollowUps(io);
  expect(now(seq)).toEqual(["unconfirmed", "review"]);
});

it("a second fence cannot replace the receiving turn", () => {
  const { key, seq } = handed(false);
  sends.openFollowUp(key, "steer-1");
  expect(() => sends.openFollowUp({ ...key, generation: "turn-2" }, "steer-2")).toThrow();
  expect(sends.bySeq(seq)?.followUp?.generation).toBe(GENERATION);
});

it("the close of an earlier turn cannot cancel a later turn's waiting message", () => {
  const { key, seq } = handed(true);
  sends.settleFollowUp(key, "ready", io);
  expect(sends.followUpsOf(key.threadId, "earlier", true)).toEqual([]);
  expect(sends.followUpsOf(key.threadId, GENERATION, true).map(row => row.seq)).toEqual([seq]);
});

it("an unstamped follow-up with a held Stop after Restore cannot suppress the older warning", () => {
  const { seq, lineId } = handed(true);
  sends.markStopped("chat");
  neutralizeRestoredSends(db);
  for (let start = 0; start < 2; start++) {
    sends.recoverFollowUps(io); sends.recover();
    sends.recoverUnboundSteers((row, id) => { io.markUncertain(row, id); return true; });
    expect([now(seq), lines.get(lineId!)?.uncertain, notices]).toEqual([["unconfirmed", "review"], true, 1]);
  }
});

it("an undecided open record leaves the unstamped steer warning available", () => {
  const { seq, lineId } = handed(true);
  sends.recoverUnboundSteers((row, id) => { io.markUncertain(row, id); return true; });
  expect([sends.bySeq(seq)!.status, lines.get(lineId!)?.uncertain, notices]).toEqual(["unconfirmed", true, 1]);
});
