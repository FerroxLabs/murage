// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, HOLDS GROUP (DESIGN-FORGET-FENCE-1216 B and ADDENDUM 2 items 2 and 5; liveforget ledger L27-MC-LF-A1). Owners: these witnesses and
// the hold record (forget-refs.ts kind "send", send-store.ts forgetHeld) = MC63 (cl-fencebuild2); the send store = q1026-typedstop; the word
// Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   HOLD-L27   a send waiting behind another is held by a Forget; its waiting callback queues it: it stays held, and the chat is not blocked,
//              also after a restart (base: re-queued, the later send waits behind it for good)
//   HOLD-DURABLE the hold is a record, not a reading of the words: it survives a restart, and a Send again on the held row runs nothing
//   HOLD-RESEND a Send again through the held row's receipt answers forget_held (its own code) and queues nothing
//   W6         a quit or crash before or after the Forget commit, two restarts: committed holds stay held, clean siblings drain once in order
//   M6-LINKED  (MC63 cl-fencepost1, DESIGN-FENCEPOST-1216 B) a failed send linked to its transcript line (failFromLine empties its own words)
//              whose line the Forget records through the lines map is held AT ONCE, before any drain: refused, in `held`, the scrubbed line
//              kept, the hold after a reopen, a repeat of its id runs nothing; a queued row run from a line (its own words clean) is held the
//              same way. Controls: a clean linked failure stays failed and retryable. GREEN on base; RED only on the mutant that drops
//              `rewrittenLine !== undefined` from the hold (send-store.ts forgetInOwnerSends)
//   HOLD-LITERAL (W5 control) an owner line that itself says "[forgotten]" and was never forgotten is no hold: it queues, and its chip has no
//              Forget notice
// Made-up words only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import * as sends from "./send-store.ts";
import { SendStore, forgetInOwnerSends, pendingItem } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { initializeSendAttempts } from "./send-attempt-state.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "[forgotten]";
const dirs: string[] = [];
const handles: DatabaseSync[] = [];
function fileDb(): () => () => DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "fence-holds-"));
  dirs.push(dir);
  const file = join(dir, "messages.db");
  return () => { const db = new DatabaseSync(file); handles.push(db); return () => db; };
}
afterEach(() => { for (const h of handles.splice(0)) { try { h.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) removeTempDirSync(d); });

const accept = (store: SendStore, text: string, sendId: string) =>
  store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, fingerprint: sendFingerprint(text), sendId }).row;
const forget = (db: DatabaseSync, word: string) => forgetInOwnerSends(db, (text) => text.split(word).join(MARK), null);
// the hold read through an optional export, so this file runs unchanged on the base (no hold record there)
// fencefix1 item 5: a hold names its row by queue_id (send-store.ts sendHoldKey)
const heldOf = (db: DatabaseSync, row: { threadId: string; queueId: string }) => (sends as { forgetHeld?: (db: DatabaseSync, row: { threadId: string; queueId: string }) => boolean }).forgetHeld?.(db, row) ?? false;

it("HOLD-L27 a waiting send held by a Forget is never re-queued by its waiting callback, and never blocks the chat, also after a restart", () => {
  const open = fileDb();
  const conn = open();
  const store = new SendStore(conn);
  const first = accept(store, "Plain first line", "fence-l27-a");
  store.markDispatched(first.seq);
  const waiting = accept(store, "Ask Brindlewharf for the key", "fence-l27-b");
  store.queue(waiting.seq);
  forget(conn(), "Brindlewharf");
  const heldStatus = store.bySeq(waiting.seq)!.status;
  // the waiting send's own callback (index.ts queueIt -> steer-queue.ts queueSteeredMessage) puts its row in line after its await
  store.queue(waiting.seq);
  store.settle(first.seq, "delivered", "line-1");
  const later = accept(store, "A later clean line", "fence-l27-c");
  const now = { status: store.bySeq(waiting.seq)!.status, blocked: store.blockedByEarlier("t1", later.seq) };
  store.settle(later.seq, "delivered", "line-2"); // the later line ran: only the held row is left before the next one
  // ---- the app dies here; a new run opens the same file ----
  const second = new SendStore(open());
  second.recover();
  const later2 = accept(second, "Another clean line", "fence-l27-d");
  const restarted = { status: second.bySeq(waiting.seq)!.status, blocked: second.blockedByEarlier("t1", later2.seq) };
  expect({ heldStatus, now, restarted }).toEqual({ heldStatus: "refused", now: { status: "refused", blocked: false }, restarted: { status: "refused", blocked: false } });
});

it("HOLD-DURABLE the Forget hold is a record that survives a restart, its chip says so, and a Send again on it runs nothing", () => {
  const open = fileDb();
  const conn = open();
  const store = new SendStore(conn);
  const row = accept(store, "Call Quarrelmoss at noon", "fence-durable-a");
  store.queue(row.seq);
  forget(conn(), "Quarrelmoss");
  // ---- restart ----
  const db = open();
  const second = new SendStore(db);
  second.recover();
  const held = second.bySeq(row.seq)!;
  const chip = pendingItem(held, heldOf(db(), held));
  const pressed = second.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text: held.text, fingerprint: sendFingerprint(held.text), sendId: row.sendId!,
    resend: true, actionId: "fence-durable-press", ...(held.stopGen ? { stopGen: held.stopGen } : {}) });
  const queued = (db().prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id='t1' AND status IN ('sending','queued','dispatched','started')").get() as { n: number }).n;
  expect({ held: heldOf(db(), held), detail: chip.noticeDetail, words: chip.text.includes("Quarrelmoss"), pressed: pressed.kind, queued })
    .toEqual({ held: true, detail: "forgotten", words: false, pressed: "existing", queued: 0 });
});

it("HOLD-LITERAL (W5 control) a line that says the literal mark and was never forgotten is no hold: it queues and its chip has no Forget notice", () => {
  const open = fileDb();
  const conn = open();
  const store = new SendStore(conn);
  const row = accept(store, `Please keep the ${MARK} label on the box`, "fence-literal-a");
  store.queue(row.seq);
  store.settle(row.seq, "refused", undefined, "refused");
  const refused = store.bySeq(row.seq)!;
  const chip = pendingItem(refused, heldOf(conn(), refused));
  store.queue(row.seq);
  expect({ detail: chip.noticeDetail ?? null, held: heldOf(conn(), refused), status: store.bySeq(row.seq)!.status })
    .toEqual({ detail: null, held: false, status: "queued" });
});

// W6 (DESIGN-FORGET-FENCE-1216 E; ADDENDUM 2 item 8 cut the second restart for the build, kept here at unit level). This Forget's owner_sends
// pass runs inside the messages.db Forget transaction (message-db.ts forgetSpansInMessages -> WORDS_FORGET_PLACES carry), so "the app dies
// before the commit" is the transaction rolled back with it, and "after the commit" is a plain close. Each side restarts twice.
it("W6 a quit or crash on either side of the Forget commit, then two restarts: a committed hold stays held, clean siblings drain once and in order", () => {
  const lines = ["Plain first line", "Ask Quillmarsh for the ledger", "Plain third line"];
  const side = (commit: boolean) => {
    const open = fileDb();
    const store = new SendStore(open());
    const rows = lines.map((text, i) => { const row = accept(store, text, `fence-w6-${commit ? "c" : "r"}-${i}`); store.queue(row.seq); return row; });
    const db = store.database();
    db.exec("SAVEPOINT forget_w6");
    forget(db, "Quillmarsh");
    if (commit) db.exec("RELEASE forget_w6"); else { db.exec("ROLLBACK TO forget_w6"); db.exec("RELEASE forget_w6"); }
    // ---- the app quits or dies; a new run opens the same file and drains what waits ----
    const first = new SendStore(open());
    first.recover();
    const drained = first.drainable("t1", "bot").map(row => row.text);
    for (const row of first.drainable("t1", "bot")) first.settle(row.seq, "delivered", `line-${row.seq}`);
    // ---- a second restart: nothing runs again, and the held row is still held ----
    const second = new SendStore(open());
    second.recover();
    return { drained, again: second.drainable("t1", "bot").length, held: heldOf(second.database(), rows[1]), status: second.bySeq(rows[1].seq)!.status };
  };
  expect({ committed: side(true), rolledBack: side(false) }).toEqual({
    // after the commit: the held line never runs, the clean ones run once in their order around it
    committed: { drained: ["Plain first line", "Plain third line"], again: 0, held: true, status: "refused" },
    // before the commit: no Forget happened, so nothing is held and all three run once in order (the owner's Forget is reported failed)
    rolledBack: { drained: lines, again: 0, held: false, status: "delivered" },
  });
});

// HOLD-RESEND (cl-fencebuild3 mutant M3 survived HOLD-DURABLE: that case presses Send again through accept(), never the receipt's own path).
it("HOLD-RESEND a Send again through the held row's receipt answers forget_held, never an ordinary retryable refusal, and queues nothing", () => {
  const open = fileDb();
  const conn = open();
  const store = new SendStore(conn);
  const row = accept(store, "Wire Thistlegrove the deposit", "fence-resend-a");
  store.queue(row.seq);
  forget(conn(), "Thistlegrove");
  initializeSendAttempts(conn()); // the receipt schema, as the app registers it at start
  const second = new SendStore(open());
  second.recover();
  let code: string | undefined;
  try {
    second.resendAction({ ownerId: "bot-1", botId: "bot-1", threadId: "t1" } as never, { contract: 1, actionId: "fence-resend-press", threadId: "t1", sendId: row.sendId!,
      attemptId: "attempt-1", receiptRevision: 0, bindingEpoch: 0, kind: "resend", replacementSendId: "fence-resend-b", confirmDuplicate: false },
    () => { throw new Error("a held row's words were read for a replacement"); });
  } catch (error) { code = (error as { code?: string }).code ?? (error as Error).message; }
  const queued = (second.database().prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id='t1' AND status IN ('sending','queued','dispatched','started')").get() as { n: number }).n;
  expect({ code, queued }).toEqual({ code: "forget_held", queued: 0 });
});

it("M6-LINKED a linked failed send and a queued from-line send whose line the Forget recorded are held at once (refused, scrubbed, durable); a clean linked failure is not", () => {
  const open = fileDb();
  const conn = open();
  const store = new SendStore(conn);
  const failed = accept(store, "Ask Thrennick for the ladder", "fence-m6-failed");
  store.failFromLine(failed.seq, "line-m6-failed");
  const clean = accept(store, "Ask the porter for the ladder", "fence-m6-clean");
  store.failFromLine(clean.seq, "line-m6-clean");
  const fromLine = accept(store, "Run the earlier line again", "fence-m6-fromline");
  store.queue(fromLine.seq, "line-m6-source");
  const setup = { failedText: store.bySeq(failed.seq)!.text, failedStatus: store.bySeq(failed.seq)!.status, fromLineStatus: store.bySeq(fromLine.seq)!.status };
  const SCRUBBED = `Ask ${MARK} for the ladder`;
  const result = forgetInOwnerSends(conn(), text => text.split("Thrennick").join(MARK), null,
    new Map([["t1\nline-m6-failed", SCRUBBED], ["t1\nline-m6-source", `Fetch ${MARK} from the loft`]]));
  const look = (s: SendStore, db: DatabaseSync, seq: number) => { const row = s.bySeq(seq)!; return { status: row.status, held: heldOf(db, row), text: row.text, detail: pendingItem(row, heldOf(db, row)).noticeDetail ?? null }; };
  const now = { failed: look(store, conn(), failed.seq), fromLine: look(store, conn(), fromLine.seq), clean: look(store, conn(), clean.seq), held: [...result.held].sort((a, b) => a - b) };
  // ---- reopen ----
  const db = open();
  const second = new SendStore(db);
  second.recover();
  const again = second.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text: SCRUBBED, fingerprint: sendFingerprint(SCRUBBED), sendId: "fence-m6-failed", resend: true, actionId: "fence-m6-press" });
  const reopened = { failed: look(second, db(), failed.seq), fromLine: look(second, db(), fromLine.seq), pressed: again.kind };
  expect(setup, "setup: the linked failure emptied its own words; the from-line row waits").toEqual({ failedText: "", failedStatus: "failed", fromLineStatus: "queued" });
  expect({ now, reopened }).toEqual({
    now: { failed: { status: "refused", held: true, text: SCRUBBED, detail: "forgotten" }, fromLine: { status: "refused", held: true, text: "Run the earlier line again", detail: "forgotten" },
      clean: { status: "failed", held: false, text: "", detail: null }, held: [failed.seq, fromLine.seq].sort((a, b) => a - b) },
    reopened: { failed: { status: "refused", held: true, text: SCRUBBED, detail: "forgotten" }, fromLine: { status: "refused", held: true, text: "Run the earlier line again", detail: "forgotten" }, pressed: "existing" },
  });
});
