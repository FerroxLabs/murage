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
import { initializeApprovals } from "./decision/records.ts";
import { forgetHeldRequest, forgottenForEngine } from "./forget-refs.ts";
import { noteForgottenPhrases, maskForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { wordSpans } from "./memory/forget-match.ts";
import { DEFAULT_BOT_LEARNING } from "./bot-learning.ts";
import { addLesson, renderLearnedBlock } from "./memory/lessons.ts";
import { recordableAnswers } from "./question-normalize.ts";
import { appendMessage, forgetInLine, forgetWordsInMessages, storedMessage } from "./message-db.ts";
import { initializePendingDelegations } from "./pending-delegations-schema.ts";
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

it("ESC-QUOTED distinguishes a quoted filename from a structured argument", () => {
  const values = [String.raw`"notes\randy.txt"`, String.raw`"\\library\randy"`, String.raw`{"name":"hello\rAndy"}`];
  const ids = values.map(text => request({ verb: "room_turn", from: "owner", text }));
  forgetWordsInMessages(["Andy"], null, []);
  expect(ids.map(id => roomRequest(database(), id)!.payloadText)).toEqual([values[0], values[1], String.raw`{"name":"hello\r[forgotten]"}`]);
  expect(ids.map(id => forgetHeldRequest(database(), ROOM, id))).toEqual([true, true, true]);
});

it("ESC-LITERAL preserves path components beside spaces, in an older answer and in a quoted wake", () => {
  const values = [String.raw`See C:\My Files\nAndy`, String.raw`notes\nandy`, String.raw`notes\nAndy.txt`,
    "Answers (JSON):\n" + JSON.stringify([["Folder?", "notes\\nAndy"]]), JSON.stringify({ folder: "notes\\nAndy" })];
  const ids = values.map((text, i) => request({ verb: i === values.length - 1 ? "wake" : "room_turn", from: "bot", text }));
  forgetWordsInMessages(["Andy"], null, []);
  expect(ids.map(id => roomRequest(database(), id)!.payloadText)).toEqual(values);
  expect(ids.map(id => forgetHeldRequest(database(), ROOM, id))).toEqual(values.map(() => true));
});

// MAIN r1712: found in any reading; taken out only where the words stand literally or in a decoded JSON value; everything else stays byte for
// byte, is not sent, and the Forget says messages are left.
const raw = String.raw;
const READINGS: ReadonlyArray<readonly [name: string, words: string, text: string, after: string, left: boolean]> = [
  ["a folder that starts with a capital", "Smith", raw`users\nSmith`, raw`users\nSmith`, true],
  ["a phrase with brackets beside quotes", "Patient [482731]", `Patient [482731] requested "no calls"`, `${MARK} requested "no calls"`, false],
  ["the same beside JSON with an escape", "Patient [482731]", raw`Patient [482731] said {"note":"no\ncalls"}`, raw`${MARK} said {"note":"no\ncalls"}`, false],
  ["a pasted field with two escapes", "José", raw`"note":"Visit\nJos\u00e9"`, raw`"note":"Visit\nJos\u00e9"`, true],
  ["a home folder", "Andy", raw`See ${"C:\\Users"}\randy`, raw`See ${"C:\\Users"}\randy`, true],
  ["the folder's own name", "randy", raw`See ${"C:\\Users"}\randy`, `See ${"C:\\Users"}\\${MARK}`, false],
  ["a network folder", "Andy", raw`\\share\randy`, raw`\\share\randy`, true],
  ["a relative file", "Andy", raw`notes\randy.txt`, raw`notes\randy.txt`, true],
  ["a break pasted into a sentence", "Kestrel", raw`Hi,\n\nKestrel`, raw`Hi,\n\nKestrel`, true],
  ["a phrase with quotes in a JSON value", `"no calls"`, raw`{"note":"asked \"no calls\"\nplease"}`, raw`{"note":"asked ${MARK}\nplease"}`, false],
  ["a phrase with a bracket in a JSON value", "ward [7]", raw`{"note":"first\nward [7] \"east\""}`, raw`{"note":"first\n${MARK} \"east\""}`, false],
  ["a longer name spelled with an escape", "Andy", raw`{"name":"Andy\u00e9","city":"Rome"}`, raw`{"name":"Andy\u00e9","city":"Rome"}`, true],
  ["another word", "Andy", raw`C:\new\folder {"a":"b\nc"}`, raw`C:\new\folder {"a":"b\nc"}`, false],
];
it.each(READINGS)("READING %s: a waiting send, a room request and a hand-off agree on what goes, what is held and what is said", (_name, words, text, after, left) => {
  const db = database();
  initializePendingDelegations(db);
  const store = new SendStore(() => db);
  const send = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-read", text, fingerprint: sendFingerprint(text), sendId: "reading", status: "queued" }).row;
  const asked = request({ verb: "ask", from: "bot", text });
  const woken = request({ verb: "wake", from: "bot", text: JSON.stringify({ note: text }) }), redirected = request({ verb: "wake", from: "bot", text: JSON.stringify({ redirect: text }) });
  db.prepare("INSERT INTO pending_delegations(id, source_thread_id, to_bot_id, phase, item) VALUES('d-read', ?, 'bot-b', 'fresh', ?)").run(ROOM, JSON.stringify({ message: text, reason: "plan" }));
  const forgot = forgetWordsInMessages([words], null, []);
  const kept = store.bySeq(send.seq)!, item = JSON.parse((db.prepare("SELECT item FROM pending_delegations WHERE id='d-read'").get() as { item: string }).item) as { message: string; forgetHeld?: boolean };
  const payload = (id: string) => roomRequest(db, id)!.payloadText!, held = left || after !== text;
  expect({ send: kept.text, ask: payload(asked), note: JSON.parse(payload(woken)).note, redirect: JSON.parse(payload(redirected)).redirect, handoff: item.message })
    .toEqual({ send: after, ask: after, note: after, redirect: after, handoff: after });
  expect({ send: kept.status, runs: runnableRoomRequestIds(db).filter(id => [asked, woken, redirected].includes(id)).length, handoff: item.forgetHeld === true, left: forgot.messagesLeft })
    .toEqual({ send: held ? "refused" : "queued", runs: held ? 0 : 3, handoff: held, left });
});

// A message is read as JSON only as it was typed. A room request's stored payload may carry a trailing comma: the place it is read from decides.
it.each<readonly [name: string, text: string, typed: string, payload: string]>([
  ["a home folder", raw`${"C:\\Users"}\randy`, raw`${"C:\\Users"}\randy`, raw`${"C:\\Users"}\randy`],
  ["a home folder in a list with a trailing comma", raw`["${"C:\\Users"}\randy",]`, raw`["${"C:\\Users"}\randy",]`, raw`["${"C:\\Users"}\randy",]`],
  ["a quoted folder", raw`"\randy"`, raw`"\randy"`, raw`"\randy"`],
  ["a real break before the name", "hello\nAndy", `hello\n${MARK}`, `hello\n${MARK}`],
  ["a break in valid JSON", raw`{"note":"hello\nAndy"}`, raw`{"note":"hello\n${MARK}"}`, raw`{"note":"hello\n${MARK}"}`],
  ["a break in JSON with a trailing comma", raw`{"note":"hello\nAndy",}`, raw`{"note":"hello\nAndy",}`, raw`{"note":"hello\n${MARK}",}`],
  ["the name itself beside a trailing comma", raw`["C:\Temp","Andy",]`, raw`["C:\Temp","${MARK}",]`, raw`["C:\Temp","${MARK}",]`],
])("TYPED %s: a typed message and a hand-off keep what is in doubt, a room payload keeps its own reading, and none of them runs", (_name, text, typed, payload) => {
  const db = database();
  initializePendingDelegations(db);
  const store = new SendStore(() => db);
  const send = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-typed", text, fingerprint: sendFingerprint(text), sendId: "typed", status: "queued" }).row;
  const asked = request({ verb: "room_turn", from: "owner", text }), woken = request({ verb: "wake", from: "bot", text: JSON.stringify({ note: text }) });
  db.prepare("INSERT INTO pending_delegations(id, source_thread_id, to_bot_id, phase, item) VALUES('d-typed', ?, 'bot-b', 'fresh', ?)").run(ROOM, JSON.stringify({ message: text }));
  const forgot = forgetWordsInMessages(["Andy"], null, []);
  const kept = store.bySeq(send.seq)!, item = JSON.parse((db.prepare("SELECT item FROM pending_delegations WHERE id='d-typed'").get() as { item: string }).item) as { message: string; forgetHeld?: boolean };
  expect({ send: kept.text, handoff: item.message, asked: roomRequest(db, asked)!.payloadText, woken: JSON.parse(roomRequest(db, woken)!.payloadText!).note })
    .toEqual({ send: typed, handoff: typed, asked: payload, woken: payload });
  expect({ send: kept.status, handoff: item.forgetHeld === true, runs: runnableRoomRequestIds(db).filter(id => id === asked || id === woken), left: forgot.messagesLeft })
    .toEqual({ send: "refused", handoff: true, runs: [], left: typed === text });
});

it("READING two phrases that share a word leave nothing of either", () => {
  const id = request({ verb: "ask", from: "bot", text: "Ask Ann Lee Smith now" });
  forgetWordsInMessages(["Ann Lee", "Lee Smith"], null, []);
  expect(roomRequest(database(), id)!.payloadText).toBe(`Ask ${MARK} now`);
});

it("READING-LINE a waiting send with no words of its own does not run from a line that still holds them", () => {
  const db = database(), store = new SendStore(() => db), text = raw`users\nSmith`;
  appendMessage("t-line", { id: "m-line", role: "user", kind: "text", text, at: 1 } as never);
  const { row } = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-line", text: "Later", fingerprint: sendFingerprint("Later"), sendId: "reading-line", status: "queued" });
  db.prepare("UPDATE owner_sends SET text='', existing_message_id='m-line' WHERE seq=?").run(row.seq);
  // a delivered row keeps its emptied text and the fingerprint that recognises a repeat of the same send
  const done = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-line", text, fingerprint: sendFingerprint(text), sendId: "reading-done", status: "queued" }).row;
  db.prepare("UPDATE owner_sends SET text='', status='delivered', message_id='m-line' WHERE seq=?").run(done.seq);
  const forgot = forgetWordsInMessages(["Smith"], null, []);
  expect({ left: forgot.messagesLeft, status: store.bySeq(row.seq)!.status, line: storedMessage("t-line", "m-line")?.text }).toEqual({ left: true, status: "refused", line: text });
  expect(db.prepare("SELECT status, text, fingerprint FROM owner_sends WHERE seq=?").get(done.seq)).toEqual({ status: "delivered", text: "", fingerprint: done.fingerprint });
});

it("READING-SOURCE a room request whose own copy was cut short does not run while its source line still holds the words", () => {
  const db = database(), text = raw`${"x ".repeat(1200)}users\nSmith`;
  appendMessage(ROOM, { id: "m-long", role: "user", kind: "text", text, at: 1 } as never);
  const cut = request({ verb: "room_turn", from: "owner", text: text.slice(0, 2000) }), clean = request({ verb: "room_turn", from: "owner", text: "Count the boxes" });
  db.prepare("UPDATE room_requests SET source_message_id='m-long' WHERE id=?").run(cut);
  const forgot = forgetWordsInMessages(["Smith"], null, []), runs = runnableRoomRequestIds(db);
  expect({ left: forgot.messagesLeft, cut: runs.includes(cut), clean: runs.includes(clean) }).toEqual({ left: true, cut: false, clean: true });
});

it("READING-ANSWER a waiting answer to a question stays as given and is not sent", () => {
  const db = database(), store = new SendStore(() => db), text = raw`users\nSmith`;
  appendMessage("t-ask", { id: "m-ask", role: "bot", kind: "options", at: 1, card: { sendId: "ask-m-ask" } } as never);
  const { row } = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-ask", text, fingerprint: sendFingerprint(text), sendId: "ask-m-ask", status: "queued" });
  const forgot = forgetWordsInMessages(["Smith"], null, []), kept = store.bySeq(row.seq)!;
  expect({ left: forgot.messagesLeft, status: kept.status, text: kept.text }).toEqual({ left: true, status: "refused", text });
});

// MAIN r1731: a text in doubt is never weaker than a match for what may reach an engine. Each doubt has the same case in plain words beside it.
const FOLDER = raw`{"folder":"C:\temp\randy"}`;
const REACH: ReadonlyArray<readonly [name: string, word: string, text: string, left: boolean]> = [
  ["a pasted folder", "Randy", FOLDER, true], ["plain words", "Randy", "Ask Randy", false], ["a home folder", "Andy", raw`${"C:\\Users"}\randy`, true],
];
const recorded = (threadId: string, id: string) => forgottenForEngine(database(), threadId).message(id);

it.each(REACH)("REACH-OPTION %s chosen in a question: the Forget goes through, the card's line stays out of every prompt and a waiting send is held", (_name, word, text, left) => {
  const db = database(), store = new SendStore(() => db);
  const answers = [{ id: "q1", selected: ["Later", text] }, { id: "q2", selected: [text], other: text }];
  appendMessage("t-pick", { id: "m-pick", role: "bot", kind: "options", at: 1, card: { answers } } as never);
  appendMessage("t-open", { id: "m-open", role: "bot", kind: "options", at: 1, card: {} } as never);
  initializeApprovals(db);
  const columns = db.prepare("SELECT name, type, \"notnull\" AS required, dflt_value AS preset FROM pragma_table_info('approval_records')").all() as Array<{ name: string; type: string; required: number; preset: unknown }>;
  const values: Record<string, string> = { id: "ap-1", thread_id: "t-open", chat_message_id: "m-open", why: "question", answer: JSON.stringify({ answers }), state: "open", evidence: "{}" };
  const used = columns.filter(column => column.name in values || (column.required && column.preset === null));
  db.exec("PRAGMA ignore_check_constraints=ON");
  db.prepare(`INSERT INTO approval_records(${used.map(column => column.name).join()}) VALUES(${used.map(() => "?").join()})`).run(...used.map(column => values[column.name] ?? (/INT/i.test(column.type) ? 1 : "x")));
  const { row } = store.accept({ kind: "bot", ownerId: "bot-1", threadId: "t-pick", text: `Go on ${text}`, fingerprint: sendFingerprint("x"), sendId: "pick", status: "queued" });
  const forgot = forgetWordsInMessages([word], null, []);
  expect({ left: forgot.messagesLeft, card: recorded("t-pick", "m-pick"), question: recorded("t-open", "m-open"), send: store.bySeq(row.seq)!.status }).toEqual({ left, card: true, question: true, send: "refused" });
  expect((storedMessage("t-pick", "m-pick") as { card?: { answers?: unknown } }).card?.answers).toEqual(answers);
});

it("REACH-OPTION an answer is masked text by text, with nothing but the text handed to the mask", () => {
  const seen: unknown[][] = [];
  const mask = (...given: unknown[]) => { seen.push(given); return String(given[0]); };
  recordableAnswers([{ id: "q1", question: "Where?", options: [], multiSelect: true, allowOther: true }], [{ id: "q1", selected: ["One", "Two"], other: "Three" }], mask as (text: string) => string);
  expect(seen.length).toBeGreaterThan(2);
  expect(seen.filter(given => given.length !== 1)).toEqual([]);
});

it.each(REACH)("REACH-LINE %s in a sent line, a tool step and a title: left out of every prompt, unchanged for the owner", (_name, word, text, left) => {
  appendMessage("t-said", { id: "m-said", role: "user", kind: "text", text, at: 1 } as never);
  appendMessage("t-said", { id: "m-clean", role: "user", kind: "text", text: "Count the boxes", at: 2 } as never);
  appendMessage("t-said", { id: "m-step", role: "bot", kind: "activity", at: 3, tool: { name: "Read", summary: text } } as never);
  appendMessage("t-said", { id: "m-check", role: "bot", kind: "text", text: "Done", at: 4, actionCheck: { state: "flagged", claims: [{ pieceId: "m-said", span: [0, text.length], text }] } } as never);
  const forgot = forgetWordsInMessages([word], null, [], [{ kind: "chat", threadId: "t-said", id: "t-said", title: text }]);
  expect({ left: forgot.messagesLeft, said: recorded("t-said", "m-said"), clean: recorded("t-said", "m-clean"), step: recorded("t-said", "m-step"), check: recorded("t-said", "m-check"), title: forgottenForEngine(database(), "t-said").chat })
    .toEqual({ left, said: true, clean: false, step: true, check: true, title: true });
  expect(storedMessage("t-said", "m-said")?.text).toBe(text);
});

it.each(REACH)("REACH-QUOTE %s in the line a waiting room request quotes or came from: neither runs, a clean one does", (_name, word, text, left) => {
  const db = database();
  appendMessage(ROOM, { id: "m-old", role: "user", kind: "text", text, at: 1 } as never);
  appendMessage(ROOM, { id: "m-other", role: "user", kind: "text", text: "Count the boxes", at: 2 } as never);
  const link = (column: string, id: string) => { const made = request({ verb: "owner_send", from: "owner", text: "Is this right?" }); db.prepare(`UPDATE room_requests SET ${column}=? WHERE id=?`).run(id, made); return made; };
  const quotes = link("reply_to_id", "m-old"), from = link("source_message_id", "m-old"), clean = link("reply_to_id", "m-other");
  const forgot = forgetWordsInMessages([word], null, []), runs = runnableRoomRequestIds(db);
  expect({ left: forgot.messagesLeft, quotes: runs.includes(quotes), from: runs.includes(from), clean: runs.includes(clean) }).toEqual({ left, quotes: false, from: false, clean: true });
  expect(forgetHeldRequest(db, ROOM, quotes)).toBe(true);
});

it.each(REACH.filter(row => row[1] === "Andy"))("REACH-LEARNED %s in the line a lesson came from: the lesson stays for the owner and out of every prompt", (_name, word, text) => {
  const db = database();
  appendMessage("t-teach", { id: "m-teach", role: "user", kind: "text", text: `Save it in ${text}`, at: 1 } as never);
  appendMessage("t-teach", { id: "m-other", role: "user", kind: "text", text: "Use short words", at: 2 } as never);
  const learned = (said: string, messageId: string) => addLesson(db, { botId: "bot-1", threadId: "t-teach", text: said, origin: "typed", learning: DEFAULT_BOT_LEARNING, now: 1_700_000_000_000, evidence: { editKind: "wording", messageId } });
  expect([learned("Keep the forms in one folder", "m-teach").status, learned("Answer in short words", "m-other").status]).toEqual(["applied", "applied"]);
  const prompt = () => renderLearnedBlock(db, { botId: "bot-1", threadId: "t-teach", ownerAudience: true, now: 1_700_000_000_001, turnsSince: () => 0 }).text;
  expect(prompt()).toContain("Keep the forms in one folder");
  forgetWordsInMessages([word], null, []);
  expect({ said: prompt().includes("Keep the forms in one folder"), other: prompt().includes("Answer in short words"), kept: db.prepare("SELECT text FROM memory_lessons WHERE text LIKE 'Keep the forms%'").all().length }).toEqual({ said: false, other: true, kept: 1 });
});

it("REACH-LATER a new text after the Forget is masked where the word stands in it, also inside pasted JSON", () => {
  const db = database();
  noteForgottenPhrases(db, "bot-a", ["Randy"], 0);
  expect(maskForgottenPhrases(db, "bot-a", `Use ${FOLDER}`)).toBe(raw`Use {"folder":"C:\temp\[forgotten]"}`);
  expect(maskForgottenPhrases(db, "bot-a", raw`{"note":"a\nRandy"}`)).toBe(raw`{"note":"a\n[forgotten]"}`);
  expect(forgetInLine(FOLDER, value => wordSpans(value, ["Randy"]), [], undefined, true)).toBe(raw`{"folder":"C:\temp\[forgotten]"}`);
});

it("ESC-ROOM keeps literal paths in a request while removing the decoded word", () => {
  const text = JSON.stringify({ path: "C:\\Users" + "\\randy", note: "hello\nAndy" });
  const id = request({ verb: "room_turn", from: "owner", text });
  forgetWordsInMessages(["Andy"], null, []);
  expect(roomRequest(database(), id)!.payloadText).toBe(text.replace("Andy", MARK));
});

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
