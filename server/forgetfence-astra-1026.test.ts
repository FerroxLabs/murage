// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the Astra review of fencebuild3 (BLOCK 12-16), unit witnesses. Owners: these witnesses and the fixes (room-requests.ts
// forgetInRoomRequests/closeIfForgetHeld, send-store.ts forgetInOwnerSends/requeueStarted) = MC63 (cl-fencebuild5); the room request store
// and the send store = their module owners; the word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   AST-H1 a room request whose payload is stored as JSON (an escaped newline before the word) is matched on its decoded prose: scrubbed,
//          still JSON, held (base: the matcher reads "nOrrowfen" and misses the word)
//   AST-H2 a drained line a Forget recorded while its start waited (spend refusal, Murage closing) is held by the late requeue, never put
//          back with the words cached before the wait (base: queued again with the old words)
//   AST-H4 a second Forget of only one word never brings back a word an earlier Forget took from a held chip, and a delivered row keeps its
//          emptied text (prunable) (base: the chip takes the line masked for the latest call, a delivered row is refilled)
//   AST-H5 a clean waiting parent whose last queued ask a Forget closes is woken, as any closure of its last ask wakes it (base: waits forever)
//   AST-H7 a running owner send a Forget held ends failed: its words are owed as a chip under the Forget's hold (the chip index.ts
//          keepRefusedOwnerSend makes is held, AST API witness), never a closure that leaves the owner nothing (base: marked kept, no chip)
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { forgetHeldRequest } from "./forget-refs.ts";
import { forgetWordsInMessages } from "./message-db.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { completeRequest, ownerSendsOwingWords, roomRequest, roomRequestByKey, runnableRoomRequestIds } from "./room-requests.ts";
import { SendStore, forgetHeld, forgetInOwnerSends } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const ROOM = "room-thread-astra";
const MARK = "[forgotten]";
async function reopen() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await reopen(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await reopen(); });

let n = 0;
function request(input: { verb: string; from: "owner" | "bot"; text: string; state?: string; parent?: string; toBot?: string; target?: string }): string {
  const db = database();
  initializeProjectTables(db);
  const id = `rqa-${++n}`;
  db.prepare(`INSERT INTO room_requests(id, root_id, parent_id, group_id, verb, from_kind, from_bot_id, to_bot_id, payload_text, origin, root_thread_id, target_thread_id,
    audience_fingerprint, not_owner_audience, unattended, admission_key, state, created_at, dispatched_at, finished_at)
    VALUES (?, ?, ?, 'grp-a', ?, ?, ?, ?, ?, 'desktop', ?, ?, 'aud', 0, 0, ?, ?, ?, ?, NULL)`)
    .run(id, input.parent ?? id, input.parent ?? null, input.verb, input.from, input.from === "bot" ? "bot-a" : null, input.toBot ?? "bot-b", input.text, ROOM,
      input.target ?? null, `key-${id}`, input.state ?? "queued", n, input.state === "running" ? n : null);
  return id;
}
const refName = (threadId: string, kind: string, id: string) => `forget_ref:${threadId}\u0001${kind}\u0001${id}`;
const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";

it("AST-H1 a JSON payload with an escaped newline before the word is matched on its prose: scrubbed, still JSON, never runnable", () => {
  const word = "Orrowfen";
  const redirect = request({ verb: "room_turn", from: "owner", text: JSON.stringify({ text: `Check stock\n${word}`, mode: "chat" }) });
  forgetWordsInMessages([word], null, []);
  const row = database().prepare("SELECT payload_text AS p FROM room_requests WHERE id=?").get(redirect) as { p: string };
  let decoded: unknown = null;
  try { decoded = JSON.parse(row.p); } catch { /* not JSON */ }
  expect({ words: row.p.includes(word), json: decoded !== null, held: forgetHeldRequest(database(), ROOM, redirect), runs: runnableRoomRequestIds(database()).includes(redirect) })
    .toEqual({ words: false, json: true, held: true, runs: false });
});

it("a wake is Murage's own record: a flag no bot reads never holds it, a note a bot reads does, and it stays readable", () => {
  const word = "Quillandry";
  const clean = request({ verb: "wake", from: "bot", text: JSON.stringify([{ requestId: "r-1", botId: null, state: "completed", stopped: true }]) });
  const noted = request({ verb: "wake", from: "bot", text: JSON.stringify({ goal: "change_plan", note: `Skip\n${word}` }) });
  forgetWordsInMessages(["true", word], null, []);
  const held = (id: string) => forgetHeldRequest(database(), ROOM, id);
  expect({ clean: held(clean), noted: held(noted) }).toEqual({ clean: false, noted: true });
  expect(JSON.parse(roomRequest(database(), clean)!.payloadText!)[0].stopped).toBe(true);
  expect(JSON.parse(roomRequest(database(), noted)!.payloadText!)).toEqual({ goal: "change_plan", note: `Skip\n${MARK}` });
});

it.each([
  ["a number in a teammate's ask", "ask", '{"account":482731}', "482731"],
  ["a quoted note inside a redirect", "wake", JSON.stringify({ redirect: '{"note":"Check\\nTamberlow"}' }), "Tamberlow"],
])("%s is held and its words are gone", (_name, verb, text, word) => {
  const id = request({ verb, from: "bot", text });
  forgetWordsInMessages([word], null, []);
  expect({ held: forgetHeldRequest(database(), ROOM, id), words: roomRequest(database(), id)!.payloadText!.includes(word) }).toEqual({ held: true, words: false });
});

it("AST-H5 a clean waiting parent whose last queued ask the Forget closes is woken, not left waiting", () => {
  const word = "Velmoraine";
  const parent = request({ verb: "room_turn", from: "owner", text: "Plan the fair", state: "waiting_bot", toBot: "bot-a", target: ROOM });
  const ask = request({ verb: "ask", from: "bot", text: `Ask about ${word} stalls`, parent });
  forgetWordsInMessages([word], null, []);
  const wake = roomRequestByKey(database(), `wake:${parent}`);
  expect({ ask: roomRequest(database(), ask)?.state, parent: roomRequest(database(), parent)?.state, woken: wake !== null && runnableRoomRequestIds(database()).includes(wake.id),
    wakeWords: JSON.stringify(wake ?? {}).includes(word) })
    .toEqual({ ask: "cancelled", parent: "waiting_bot", woken: true, wakeWords: false });
});

it("AST-H7 a running owner send the Forget held, ending failed, owes its chip under the hold (never a silent closure)", () => {
  const word = "Corrandine";
  const running = request({ verb: "owner_send", from: "owner", text: `Tell ${word} the plan`, state: "running" });
  forgetWordsInMessages([word], null, []);
  const owed: string[] = [];
  completeRequest(database(), running, { state: "failed", now: Date.now() }, { ownerWords: (_db, done) => { owed.push(done.payloadText ?? ""); } });
  expect({ owed, held: forgetHeldRequest(database(), ROOM, running) }).toEqual({ owed: [`Tell ${MARK} the plan`], held: true });
  // and a recovery after a restart finds it owed too (its chip is made then, held)
  expect(ownerSendsOwingWords(database(), Date.now()).map(row => row.id)).toContain(running);
});

it("AST-H2 a late requeue of a started line the Forget recorded holds it; the cached words never come back", () => {
  const word = "Thistlewick";
  const db = database();
  db.exec(STATE_DDL);
  const store = new SendStore(() => db);
  const said = `Carry ${word} home`;
  const row = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-h2", text: said, fingerprint: sendFingerprint(said), sendId: "astra-h2", status: "queued" }).row;
  store.markDispatchedMany([row.seq]);
  store.settle(row.seq, "started", "m-h2");
  // the Forget records the line (lines are never rewritten) and the row keeps the scrubbed line
  forgetInOwnerSends(db, text => text.split(word).join(MARK), null, new Map([["t-h2\nm-h2", `Carry ${MARK} home`]]));
  db.prepare("INSERT OR IGNORE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 1, 0)").run(refName("t-h2", "message", "m-h2"));
  // the spend refusal (or Murage closing) puts the batch back with the line it read before the wait
  store.requeueStarted(row.seq, "m-h2", said);
  const after = store.bySeq(row.seq)!;
  expect({ status: after.status, words: `${after.text}${after.prompt ?? ""}`.includes(word), held: forgetHeld(db, after) }).toEqual({ status: "refused", words: false, held: true });
});

it("AST-H4 a second Forget of one word never brings back a word an earlier Forget took; a delivered row stays emptied", () => {
  const db = database();
  db.exec(STATE_DDL);
  const store = new SendStore(() => db);
  const said = "Meet Orrowfen Brindlemoor";
  const row = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-h4", text: said, fingerprint: sendFingerprint(said), sendId: "astra-h4", status: "queued" }).row;
  const done = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-h4", text: "Greet Orrowfen", fingerprint: sendFingerprint("Greet Orrowfen"), sendId: "astra-h4-d", status: "queued" }).row;
  // the held line was drained once: its row names its transcript line
  db.prepare("UPDATE owner_sends SET message_id='m-h4' WHERE seq=?").run(row.seq);
  store.markDispatchedMany([done.seq]);
  store.settle(done.seq, "delivered", "m-h4-d");
  db.prepare("UPDATE owner_sends SET text='', existing_message_id=NULL WHERE seq=?").run(done.seq);
  const both = (text: string) => text.split("Orrowfen").join(MARK).split("Brindlemoor").join(MARK);
  forgetInOwnerSends(db, both, null, new Map([["t-h4\nm-h4-d", `Greet ${MARK}`]]));
  // the second Forget names one word: the kept line, masked for this call alone, still says the other
  forgetInOwnerSends(db, text => text.split("Orrowfen").join(MARK), null, new Map([["t-h4\nm-h4-d", `Greet ${MARK}`], ["t-h4\nm-h4", `Meet ${MARK} Brindlemoor`]]));
  const chip = store.bySeq(row.seq)!, delivered = store.bySeq(done.seq)!;
  expect({ chip: chip.text, held: forgetHeld(db, chip), delivered: delivered.text }).toEqual({ chip: `Meet ${MARK} ${MARK}`, held: true, delivered: "" });
});
