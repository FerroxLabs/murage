// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET RACE, THE STORE (MC63 cl-fencerace1; REVIEW-FENCECOPY1-OPUS-1216 "Race" row, MAIN-RULING 19:00Z). Owners: these witnesses and the
// marker's re-check (send-store.ts markDispatched) = MC63 (cl-fencerace1); the send store = q1026-typedstop; the word Forget =
// q1025-memraw-forget. OPEN NO-OWNER: none.
// The send path read a row's words, then awaited (index.ts admitDirectSend: the S2 import before a Claude steer, a refused steer before the
// start), then marked the row dispatched with an UNCONDITIONAL update and sent the words it had read. A Forget that commits in that await
// (here: forgetInOwnerSends, the Forget's owner_sends place, called between the read and the marker) must leave the row held and unmarked,
// and the marker must say so, so the caller asks no engine. The server-level witness is fencerace-dispatch-1026-api.test.ts.
//   RACE-HELD   a sending row the Forget held in the window: the marker refuses (false), the row stays held (refused, not dispatched)
//   RACE-STEER  a row already marked (its steer was refused) whose words the Forget rewrote in place: the marker refuses and holds it
//   RACE-QUOTE  a row whose quoted line the Forget recorded in the window: the marker refuses and holds it
//   CONTROL     a clean row is marked (true) with or without the read, as every caller had it
// RED on 9cd20b1c52 (the marker had no re-check: the held row became dispatched); RED on the mutant that drops the re-check. Made-up words only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import * as sends from "./send-store.ts";
import { SendStore, forgetInOwnerSends } from "./send-store.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "[forgotten]";
const dirs: string[] = [];
const handles: DatabaseSync[] = [];
afterEach(() => { for (const h of handles.splice(0)) { try { h.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) removeTempDirSync(d); });
function open(): { store: SendStore; db: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), "fence-race-"));
  dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  handles.push(db);
  return { store: new SendStore(() => db), db };
}
const accept = (store: SendStore, text: string, sendId: string) =>
  store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t1", text, fingerprint: sendFingerprint(text), sendId }).row;
const forget = (db: DatabaseSync, word: string) => forgetInOwnerSends(db, (text) => text.split(word).join(MARK), null);
const state = (store: SendStore, db: DatabaseSync, seq: number) => {
  const row = store.bySeq(seq)!;
  return { status: row.status, dispatched: Number((db.prepare("SELECT dispatched FROM owner_sends WHERE seq=?").get(seq) as { dispatched: number }).dispatched), held: sends.forgetHeld(db, row) };
};

it("RACE-HELD a Forget that held the sending row between the read and the marker: the marker refuses and the row stays held", () => {
  const { store, db } = open();
  const row = accept(store, "Tell Quillborrow the gate code", "fence-race-held");
  const read = { text: store.bySeq(row.seq)!.text };
  forget(db, "Quillborrow");
  const marked = store.markDispatched(row.seq, read);
  expect({ marked, ...state(store, db, row.seq) }).toEqual({ marked: false, status: "refused", dispatched: 0, held: true });
});

it("RACE-STEER a marked row (its steer refused) whose words the Forget rewrote in place: the marker refuses and holds it with the rewritten words", () => {
  const { store, db } = open();
  const row = accept(store, "Ask Marrowfen about the boat", "fence-race-steer");
  const read = { text: store.bySeq(row.seq)!.text };
  expect(store.markDispatched(row.seq, read)).not.toBe(false);
  forget(db, "Marrowfen");
  expect(store.bySeq(row.seq)!.status, "setup: the Forget keeps a dispatched row's state").toBe("dispatched");
  const marked = store.markDispatched(row.seq, read);
  expect({ marked, ...state(store, db, row.seq), text: store.bySeq(row.seq)!.text }).toEqual({ marked: false, status: "refused", dispatched: 0, held: true, text: `Ask ${MARK} about the boat` });
});

it("RACE-QUOTE a Forget that recorded the quoted line between the read and the marker: the marker refuses and holds the reply", () => {
  const { store, db } = open();
  const row = accept(store, "Yes, that one", "fence-race-quote");
  const read = { text: store.bySeq(row.seq)!.text, quoteId: "line-quoted" };
  recordForgetRefs(db, [{ kind: "message", threadId: "t1", id: "line-quoted" }]);
  const marked = store.markDispatched(row.seq, read);
  expect({ marked, ...state(store, db, row.seq) }).toEqual({ marked: false, status: "refused", dispatched: 0, held: true });
});

it("CONTROL a clean row is marked, with the read and without it; an unrelated recorded line changes nothing", () => {
  const { store, db } = open();
  const a = accept(store, "Plain line one", "fence-race-clean-a"), b = accept(store, "Plain line two", "fence-race-clean-b");
  recordForgetRefs(db, [{ kind: "message", threadId: "t1", id: "line-other" }]);
  // base's marker answered nothing (undefined): a control GREEN on both sides reads "not refused"
  expect(store.markDispatched(a.seq, { text: "Plain line one", quoteId: "line-quoted" })).not.toBe(false);
  expect(store.markDispatched(b.seq)).not.toBe(false);
  expect([state(store, db, a.seq), state(store, db, b.seq)]).toEqual([{ status: "dispatched", dispatched: 1, held: false }, { status: "dispatched", dispatched: 1, held: false }]);
});
