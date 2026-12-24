// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// memcore/restore-forgets.ts carryCoreForgets and chat-windows.ts offline helpers: the six findings of Astra's round-1 review of
// fix/desktoprestore-src1 (BLOCK), each on two stopped data folders (L = the folder left behind, S = the backup becoming live).
// Owners: this witness and the carry fixes = cl-desktoprestore-src1 (MC63). Each is RED on 7de5200f31.
// D1 a save waiting for approval when S was taken, approved in L and forgotten there by id: S's waiting save goes with its source line.
// D2 a line L hid ("Forget these too") stays hidden in S after a restore of a folder with no core file in between.
// D3 a window A, B, C whose B became withheld after the cut: forgetting A's note keeps C's recall.
// D4 another bot's line holding the forgotten note's words, in a chat S cannot place (a fence, no window), is not hidden.
// D5 a forget of words: the clean line the forgotten note was saved from is not hidden.
// D6 a note forgotten by id: its line is owed to S's start as a notebook line (forget_owed, units 0), so the notebook leaves the prompt.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import { mergeOriginalMemoryDeletions } from "../memory/restore.ts";
import { MemoryIndex } from "./index.ts";
import { holdSave, saveNote } from "./note-store.ts";
import { FORGET_OWED, forgetRows, initializeForgetTables, noteForgottenPhrases } from "../memory/forgotten-phrases.ts";
import { forgottenLineKey } from "../memory/line-keys.ts";
import { chatRowCommitted, chatWindowsNoteSaved, searchWindows, setChatWindowHost } from "./chat-windows.ts";

const carryCoreForgets = (from: string, to: string) => {
  writeFileSync(join(to, RESTORE_REVIEW_FILE), JSON.stringify({ version: 1, status: "review-required", modifications: [] }));
  return mergeOriginalMemoryDeletions(from, to);
};

const dirs: string[] = [];
afterEach(() => { setChatWindowHost(null); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "mcr-r2-")); dirs.push(dir); return dir; };
function folder(core = true) {
  const dir = tmp();
  const messages = new DatabaseSync(join(dir, "messages.db")); initializeForgetTables(messages); messages.exec("CREATE TABLE messages(thread_id TEXT, seq INTEGER, id TEXT, json TEXT)"); messages.close();
  if (core) new MemoryIndex(join(dir, "memcore.db")).close();
  return dir;
}
const backupOf = (dir: string) => { const copy = tmp(); cpSync(dir, copy, { recursive: true }); return copy; };
type Line = { thread: string; seq: number; id: string; text: string };
const places: Record<string, string> = { chat: "bot", "chat-a": "a", "chat-b": "b" };
/** The live indexer over `dir`'s two files; `excluded` chats are left out of memory (a fence, no window). */
function host(core: DatabaseSync, lines: DatabaseSync, excluded: readonly string[] = []) {
  setChatWindowHost({ core: () => core, messages: () => lines, placeOf: thread => places[thread] ?? null, excluded: thread => excluded.includes(thread), shown: () => true, botsOf: () => [] });
}
/** Owner lines said and indexed in `dir` (and, per `notes`, a note saved from one of them with its source link). */
async function say(dir: string, said: Line[], notes: Array<{ line: string; bot: string; place: string; text: string; record: string }> = [], excluded: readonly string[] = []) {
  const index = new MemoryIndex(join(dir, "memcore.db")), lines = new DatabaseSync(join(dir, "messages.db"));
  const ids: Record<string, string> = {};
  try {
    host(index.database, lines, excluded);
    for (const line of said) {
      lines.prepare("INSERT INTO messages VALUES(?,?,?,?)").run(line.thread, line.seq, line.id, JSON.stringify({ id: line.id, role: "user", kind: "text", text: line.text, at: line.seq }));
      chatRowCommitted(line.thread, line.seq, true);
    }
    for (const note of notes) {
      ids[note.record] = saveNote(index.database, { bot: note.bot, place: note.place, text: note.text, record: note.record })!.id;
      chatWindowsNoteSaved(index.database, note.record, said.find(line => line.id === note.line)!.thread, [note.line]);
    }
    const threads = new Set(said.filter(line => !excluded.includes(line.thread)).map(line => line.thread));
    await expect.poll(() => (index.database.prepare("SELECT count(DISTINCT thread) AS n FROM win").get() as { n: number }).n).toBe(threads.size);
    await expect.poll(() => (index.database.prepare("SELECT count(*) AS n FROM win_since").get() as { n: number }).n).toBe(new Set(said.map(line => line.thread)).size);
  } finally { setChatWindowHost(null); lines.close(); index.close(); }
  return ids;
}
const forgetById = (dir: string, noteIds: string[]) => { const index = new MemoryIndex(join(dir, "memcore.db")); try { expect(index.forget([], noteIds).left).toBe(0); } finally { index.close(); } };
const read = <T>(dir: string, name: string, sql: string, ...args: string[]) => { const db = new DatabaseSync(join(dir, name)); try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); } };
const hidden = (dir: string) => read<{ id: string }>(dir, "memcore.db", "SELECT id FROM win_hidden ORDER BY id").map(row => row.id);
/** What the bot's recall reads back from S's chat windows for `word`. */
function recall(dir: string, word: string, place = "bot", bot = "b1") {
  const core = new DatabaseSync(join(dir, "memcore.db")), lines = new DatabaseSync(join(dir, "messages.db"));
  try { host(core, lines); return searchWindows(word, [place], 5, bot).filter(hit => hit.text.includes(word)).map(hit => hit.text); }
  finally { setChatWindowHost(null); core.close(); lines.close(); }
}

it("D1 a save that waited when the backup was taken, approved and forgotten by id afterwards, does not come back to the waiting list", async () => {
  const live = folder();
  const said = [{ thread: "chat", seq: 1, id: "line-held", text: "The spare key hides under the heron statue." }];
  await say(live, said);
  let held = "";
  { const index = new MemoryIndex(join(live, "memcore.db")), lines = new DatabaseSync(join(live, "messages.db"));
    try { host(index.database, lines); index.atomic(() => { held = holdSave(index.database, { bot: "b1", place: "bot", text: said[0]!.text, record: "nr_held" }).id; chatWindowsNoteSaved(index.database, "nr_held", "chat", ["line-held"]); }); }
    finally { setChatWindowHost(null); lines.close(); index.close(); } }
  const backup = backupOf(live);
  // approved (door.ts approveHeld: the note on the held save's record, the held row gone), then forgotten by id
  const index = new MemoryIndex(join(live, "memcore.db"));
  let note = "";
  try { index.atomic(() => { note = saveNote(index.database, { bot: "b1", place: "bot", text: said[0]!.text, record: "nr_held", admitted: true })!.id; index.database.prepare("DELETE FROM held WHERE id=?").run(held); }); }
  finally { index.close(); }
  forgetById(live, [note]);
  carryCoreForgets(live, backup);
  expect(read(backup, "memcore.db", "SELECT id FROM held"), "the forgotten save waits for approval again").toEqual([]);
  expect(read(backup, "memcore.db", "SELECT record FROM win_source")).toEqual([]);
  expect(hidden(backup)).toEqual(["line-held"]);
  expect(recall(backup, "heron")).toEqual([]);
});

it("D2 a hidden line stays hidden across a restore of a folder with no core file and then of a backup holding it", async () => {
  const live = folder();
  await say(live, [{ thread: "chat", seq: 1, id: "line-p", text: "The vault opens with the amber dial." }, { thread: "chat", seq: 2, id: "line-k", text: "The garden gate is painted teal." }]);
  const backup = backupOf(live);
  // "Forget these too" in L (chat-windows.ts chatWindowsLinesForgotten): the id hidden for good
  const core = new DatabaseSync(join(live, "memcore.db")); try { core.prepare("INSERT INTO win_hidden(id) VALUES('line-p')").run(); } finally { core.close(); }
  const bare = folder(false);
  carryCoreForgets(live, bare);
  carryCoreForgets(bare, backup);
  expect(hidden(backup), "the line L hid is not hidden in the backup").toEqual(["line-p"]);
  expect(recall(backup, "amber")).toEqual([]);
  expect(recall(backup, "teal")).toHaveLength(1);
});

it("D3 a kept line keeps its recall when the forgotten line's window also holds a line withheld after the cut", async () => {
  const live = folder();
  const said = [{ thread: "chat", seq: 1, id: "line-a", text: "The harbor ferry leaves at dawn." }, { thread: "chat", seq: 2, id: "line-b", text: "The pantry holds juniper jam." }, { thread: "chat", seq: 3, id: "line-c", text: "The attic stores the walnut cradle." }];
  const ids = await say(live, said, [{ line: "line-a", bot: "b1", place: "bot", text: said[0]!.text, record: "nr_a" }]);
  const backup = backupOf(live);
  // B withheld after the cut (memory/recall-visibility.ts): its window still names it
  const lines = new DatabaseSync(join(backup, "messages.db"));
  try { lines.prepare("UPDATE messages SET json=? WHERE id='line-b'").run(JSON.stringify({ id: "line-b", role: "user", kind: "text", text: said[1]!.text, at: 2, withheldFromBots: true })); } finally { lines.close(); }
  forgetById(live, [ids.nr_a!]);
  carryCoreForgets(live, backup);
  expect(recall(backup, "ferry")).toEqual([]);
  expect(recall(backup, "walnut"), "the kept line lost its recall").toEqual(["Owner: The attic stores the walnut cradle."]);
});

it("D4 another bot's line holding the forgotten note's words, in a chat the stopped folder cannot place, is not hidden", async () => {
  const live = folder();
  const said = [{ thread: "chat-a", seq: 1, id: "line-a", text: "The blue lantern hangs by the door." }, { thread: "chat-b", seq: 1, id: "line-b", text: "The blue lantern hangs by the door." }];
  const ids = await say(live, said, [{ line: "line-a", bot: "a", place: "a", text: "The blue lantern hangs by the door.", record: "nr_a" }], ["chat-b"]);
  const backup = backupOf(live);
  forgetById(live, [ids.nr_a!]);
  carryCoreForgets(live, backup);
  expect(hidden(backup), "bot B's line was hidden by bot A's forget").toEqual(["line-a"]);
});

it("D5 a forget of words does not hide the clean line its forgotten note was saved from", async () => {
  const live = folder();
  const said = [{ thread: "chat", seq: 1, id: "line-w", text: "Keep the delivery date." }];
  const ids = await say(live, said, [{ line: "line-w", bot: "b1", place: "bot", text: "saffron delivery date", record: "nr_w" }]);
  const backup = backupOf(live);
  // the words forget as forget-one.ts writes it: the phrase row, then the core forget of the notes holding it, marked as a forget of words
  const db = new DatabaseSync(join(live, "messages.db")); try { noteForgottenPhrases(db, "b1", ["saffron"], 0); } finally { db.close(); }
  const index = new MemoryIndex(join(live, "memcore.db")); try { index.forget([], [ids.nr_w!], undefined, undefined, true); } finally { index.close(); }
  carryCoreForgets(live, backup);
  expect(read(backup, "memcore.db", "SELECT id FROM notes"), "the note holding the forgotten word stays").toEqual([]);
  expect(hidden(backup), "a clean source line was hidden for good").toEqual([]);
  expect(recall(backup, "delivery")).toEqual(["Owner: Keep the delivery date."]);
});

it("D6 a note forgotten by id owes its line to the notebook pass of the folder becoming live", async () => {
  const live = folder();
  const ids = await say(live, [{ thread: "chat", seq: 1, id: "line-g", text: "Gate code 4827" }], [{ line: "line-g", bot: "b1", place: "bot", text: "Gate code 4827", record: "nr_g" }]);
  const backup = backupOf(live);
  forgetById(live, [ids.nr_g!]);
  carryCoreForgets(live, backup);
  const owed = (() => { const db = new DatabaseSync(join(backup, "messages.db")); try { return db.prepare(`SELECT bot_id,digest,units FROM ${forgetRows(db, FORGET_OWED)}`).all() as Array<{ bot_id: string; digest: string; units: number }>; } finally { db.close(); } })();
  expect(owed, "no notebook clean-up was carried for the note forgotten by id").toEqual([{ bot_id: "b1", digest: forgottenLineKey("Gate code 4827"), units: 0 }]);
  // a line row never matches as a phrase (no note or chat line is taken for it): only the notebook pass reads it, by its key
  const { holdsDigest } = await import("../memory/forgotten-phrases.ts");
  expect(holdsDigest(owed, "Gate code 4827")).toBe(false);
});
