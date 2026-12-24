// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M15 unit witnesses for the live word Forget's owner_sends place (send-store.ts forgetInOwnerSends; DESIGN-liveforget.md place 2). Owners:
// these witnesses and forgetInOwnerSends = cl-liveforget (MC63); the send store = q1026-typedstop; rulings = MAIN. OPEN NO-OWNER: none.
//   (d) a row whose line may still be written (dispatched, unconfirmed) keeps its state with the rewritten words: the late confirmation
//       after a restart (recover() + completeUnresolved, through a fake RecoveryIo) writes the rewritten line, never the old one
//   (c) a held row keeps the notice an older app spells ("refused", which 1.0.25 shows); the new code travels only as noticeDetail
//   the fingerprint names the rewritten line, so a retry with the old words no longer matches the row
// Made-up words only.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SendStore, forgetHeld, forgetInOwnerSends, pendingItem, type RecoveryIo, type SendRow } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "[forgotten]";
const dirs: string[] = [];
const handles: DatabaseSync[] = [];
function fileDb(): () => () => DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "liveforget-sends-"));
  dirs.push(dir);
  const file = join(dir, "messages.db");
  return () => { const db = new DatabaseSync(file); handles.push(db); return () => db; };
}
afterEach(() => { for (const h of handles.splice(0)) { try { h.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) removeTempDirSync(d); });

const accept = (store: SendStore, text: string, sendId: string) =>
  store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, fingerprint: sendFingerprint(text), sendId }).row;
const forget = (db: DatabaseSync, word: string) => forgetInOwnerSends(db, (text) => text.split(word).join(MARK), null);
/** The transcript as recovery sees it: no line yet; the receipt appends the row's line. */
const io = (): RecoveryIo & { written: string[] } => {
  const written: string[] = [];
  return { written, landed: () => undefined, appendReceipt: (row: SendRow) => { written.push(row.text); } };
};

describe("M15 owner_sends: the live word Forget (unit)", () => {
  it("(d) a dispatched and an unconfirmed line at the Forget: the late confirmation after a restart writes the rewritten line, never the old one", () => {
    const open = fileDb();
    const conn = open();
    const first = new SendStore(conn);
    const a = accept(first, "Phone Vellacourt at nine", "liveforget-unit-d-a");
    first.markDispatched(a.seq);
    const b = accept(first, "Tell Vellacourt it moved", "liveforget-unit-d-b");
    first.markDispatched(b.seq);
    first.settle(b.seq, "unconfirmed");
    forget(conn(), "Vellacourt");
    const states = [first.bySeq(a.seq)!.status, first.bySeq(b.seq)!.status];
    // ---- the app dies here; a new run opens the same file ----
    const second = new SendStore(open());
    const recovery = io();
    const done = second.completeUnresolved(second.recover().unresolved, recovery);
    expect({ states, recorded: done.recorded, written: recovery.written })
      .toEqual({ states: ["dispatched", "unconfirmed"], recorded: 2, written: [`Phone ${MARK} at nine`, `Tell ${MARK} it moved`] });
  });

  it("(c) a held line keeps a notice an older app spells, and only noticeDetail carries the new code", () => {
    const open = fileDb();
    const conn = open();
    const store = new SendStore(conn);
    const row = accept(store, "Book Quillanmere for two", "liveforget-unit-c");
    forget(conn(), "Quillanmere");
    // the chip's Forget notice comes from the durable hold (send-store.ts forgetHeld), never from the mark in the words (cl-fencebuild2)
    const held = store.bySeq(row.seq)!;
    const item = pendingItem(held, forgetHeld(conn(), held));
    const en = JSON.parse(readFileSync(join(import.meta.dirname, "..", "src", "locales", "en.json"), "utf8")) as Record<string, string>;
    expect({ text: item.text, state: item.state, notice: item.notice, detail: item.noticeDetail, olderAppSpells: typeof en[`sendNotice.${item.notice}`] })
      .toEqual({ text: `Book ${MARK} for two`, state: "refused", notice: "refused", detail: "forgotten", olderAppSpells: "string" });
  });

  it("the fingerprint names the rewritten line: a retry with the old words no longer matches, the chip's words do", () => {
    const open = fileDb();
    const conn = open();
    const store = new SendStore(conn);
    const row = accept(store, "Ask Durnhollow first", "liveforget-unit-fp");
    forget(conn(), "Durnhollow");
    const after = store.bySeq(row.seq)!;
    expect({ old: store.matches(after, sendFingerprint("Ask Durnhollow first")), chip: store.matches(after, sendFingerprint(`Ask ${MARK} first`)) })
      .toEqual({ old: false, chip: true });
  });

  it("a line with no forgotten words is left as it was (state, words, fingerprint)", () => {
    const open = fileDb();
    const conn = open();
    const store = new SendStore(conn);
    const row = accept(store, "Water the ferns", "liveforget-unit-none");
    const before = store.bySeq(row.seq)!;
    forget(conn(), "Durnhollow");
    const after = store.bySeq(row.seq)!;
    expect([after.status, after.text, after.fingerprint]).toEqual([before.status, before.text, before.fingerprint]);
  });
});
