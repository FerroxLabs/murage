// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The two carry rules the resetcarry3 probe found missing (ledger rows Q1-B and Q1-C, DESIGN-resetcarry.md section 2 steps 3 and 4), on two
// stopped data folders: L = the folder left behind, S = the folder becoming live. Owners: this witness, the cut in
// memcore/restore-forgets.ts carryCoreForgets and carryHiddenLines there = cl-port-memcorerestore1 (MC63).
// W13 (Q1-B) mixed-time folder: S's messages.db is from before L's Forget of X, its core from after the owner saved X again in L (that note,
//   `again`, is still live in L) plus a note holding X that L never kept (`stale`, the latest seq). After the carry and the start's owed pass
//   (memory/forget-one.ts finishOwedForgets deletes a note holding the phrase whose seq is at or below the phrase's last cut: here read through
//   holdsForgottenPhrase(.., seq), the same rule), S has X fenced, `stale` gone and `again` kept. Base 4576febc0b RED (no carry: X is not
//   fenced in S, `stale` stays); port before the cut change RED (cut = S's last seq covers `again`); mutant KEPT-CAP-OFF (the cut is the
//   highest seq taken out, `stale`'s): RED.
// W12 (Q1-C) a line L hid with "Forget these too" (win_hidden) is hidden in S's core too, and S's window holding it goes with its tokens; a
//   window without it stays. Base RED (nothing carried); mutant HIDDEN-OFF (the call in carryCoreForgets removed): RED.
// W14 (flip, wit-1026-forget-restore "Bot recall" and "DB source" of a backup from before a one-memory Forget): the note L forgot by id is
//   taken out of S with its source link (win_source), and the line it was saved from is hidden in S with its window, as the live forget
//   does, also when L's own hidden list does not name that line. Base RED; port dd6f929502 RED (the note goes, its link and line stay);
//   mutant SOURCE-OFF (the win_source step skipped): RED.
// W13-OWED / W13-HIGHCUT / W13-CUTOFF (resetcarry3 review 6, MAIN-RULING 2026-12-16T00:22:28Z): L forgot X but its notebook pass did not
//   finish (its call row, bot-narrowed or '*', is still owed), then the owner saved X again in L. The carry keeps that note in S (L's own
//   start pass would keep it: its seq is above L's cut); an existing higher cut of X in S is lowered below it; a carry cut off between the core
//   delete and the messages.db COMMIT, run again, ends the same. 12ee9c3271 (core1 tip before the fix) RED at each; mutant OWED-CUT-OFF RED.
// Exercise the separate Desktop restore's pre-selection merge on both revisions.
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import { mergeOriginalMemoryDeletions } from "../memory/restore.ts";
import { MemoryIndex } from "./index.ts";
import { saveNote } from "./note-store.ts";
import { FORGET_OWED, holdsForgottenPhrase, initializeForgetTables, noteForgottenPhrases } from "../memory/forgotten-phrases.ts";

const carryCoreForgets = async (from: string, to: string) => {
  writeFileSync(join(to, RESTORE_REVIEW_FILE), JSON.stringify({ version: 1, status: "review-required", modifications: [] }));
  mergeOriginalMemoryDeletions(from, to);
};
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const X = "cobalt lanterns";
function folder(core = true) {
  const dir = mkdtempSync(join(tmpdir(), "mcr-q1-")); dirs.push(dir);
  const messages = new DatabaseSync(join(dir, "messages.db")); initializeForgetTables(messages); messages.close();
  if (core) new MemoryIndex(join(dir, "memcore.db")).close();
  return dir;
}
const open = <T>(dir: string, name: string, run: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(dir, name)); try { return run(db); } finally { db.close(); } };
const seqTop = (index: MemoryIndex) => Number((index.database.prepare("SELECT seq FROM sqlite_sequence WHERE name='notes'").get() as { seq?: number } | undefined)?.seq ?? 0);

it("W13 a note saved again after the Forget survives the carry and the start's owed pass; the Forget's phrase is fenced and older notes holding it go", async () => {
  const L = folder(false), S = folder(false);
  let index = new MemoryIndex(join(L, "memcore.db"));
  const before = saveNote(index.database, { bot: "bot-a", place: "bot", text: `Before the Forget: ${X}.` })!.id;
  open(L, "messages.db", db => noteForgottenPhrases(db, "bot-a", [X], seqTop(index)));
  index.forget([], [before]);
  const again = saveNote(index.database, { bot: "bot-a", place: "bot", text: `Saved again after the Forget: ${X}.` })!.id;
  index.close();
  // S: messages.db from before the Forget (no phrase), its core from after the re-save, plus a later note holding X that L never kept
  copyFileSync(join(L, "memcore.db"), join(S, "memcore.db"));
  index = new MemoryIndex(join(S, "memcore.db"));
  saveNote(index.database, { bot: "bot-a", place: "bot", text: `Only in the staged copy: ${X}.` });
  const other = saveNote(index.database, { bot: "bot-a", place: "bot", text: "An unrelated line." })!.id;
  index.close();
  await carryCoreForgets(L, S);
  // the start's owed pass: a note holding a phrase of its bot at or below that phrase's last cut is deleted (forget-one.ts finishOwedForgets)
  const notes = open(S, "memcore.db", db => db.prepare("SELECT id,bot,text,seq FROM notes ORDER BY seq").all() as Array<{ id: string; bot: string; text: string; seq: number }>);
  const survivors = open(S, "messages.db", db => notes.filter(note => !holdsForgottenPhrase(db, note.bot, note.text, note.seq)).map(note => note.id));
  const fenced = open(S, "messages.db", db => holdsForgottenPhrase(db, "bot-a", `A new line: ${X}.`));
  expect({ survivors, fenced }, "W13").toEqual({ survivors: [again, other], fenced: true });
});

const WINDOWS = [
  "CREATE TABLE IF NOT EXISTS win(id INTEGER PRIMARY KEY,thread TEXT NOT NULL,bucket INTEGER NOT NULL,place TEXT NOT NULL,ids TEXT NOT NULL,hash TEXT NOT NULL,UNIQUE(thread,bucket))",
  "CREATE VIRTUAL TABLE IF NOT EXISTS win_fts USING fts5(body,content='',contentless_delete=1,tokenize='unicode61')",
  "CREATE TABLE IF NOT EXISTS win_hidden(id TEXT PRIMARY KEY) WITHOUT ROWID",
];
it("W12 a line hidden with Forget these too stays hidden after the carry: its id joins the live core's and the window holding it goes with its tokens", async () => {
  const L = folder(), S = folder();
  open(L, "memcore.db", db => { for (const sql of WINDOWS) db.exec(sql); db.prepare("INSERT INTO win_hidden VALUES('msg-hidden')").run(); });
  open(S, "memcore.db", db => {
    for (const sql of WINDOWS) db.exec(sql);
    db.prepare("INSERT INTO win VALUES(7,'thread-1',0,'bot:bot-a','[\"msg-before\",\"msg-hidden\"]','h1')").run();
    db.prepare("INSERT INTO win_fts(rowid,body) VALUES(7,'saffron')").run();
    db.prepare("INSERT INTO win VALUES(9,'thread-1',1,'bot:bot-a','[\"msg-after\"]','h2')").run();
    db.prepare("INSERT INTO win_fts(rowid,body) VALUES(9,'umber')").run();
  });
  await carryCoreForgets(L, S);
  const after = open(S, "memcore.db", db => ({
    hidden: (db.prepare("SELECT id FROM win_hidden").all() as Array<{ id: string }>).map(row => row.id),
    windows: (db.prepare("SELECT id FROM win ORDER BY id").all() as Array<{ id: number }>).map(row => Number(row.id)),
    tokens: (db.prepare("SELECT rowid AS id FROM win_fts WHERE win_fts MATCH 'saffron OR umber' ORDER BY rowid").all() as Array<{ id: number }>).map(row => Number(row.id)),
  }));
  expect(after, "W12").toEqual({ hidden: ["msg-hidden"], windows: [9], tokens: [9] });
});

it("W14 a note forgotten by id is taken out with its source link, and the line it was saved from is hidden with its window", async () => {
  const L = folder(false), S = folder(false);
  let index = new MemoryIndex(join(L, "memcore.db"));
  const note = saveNote(index.database, { bot: "bot-a", place: "bot", text: "The vault code is amber.", record: "rec-amber" })!.id;
  index.close();
  copyFileSync(join(L, "memcore.db"), join(S, "memcore.db"));
  index = new MemoryIndex(join(L, "memcore.db")); index.forget([], [note]); index.close();
  open(S, "memcore.db", db => {
    for (const sql of WINDOWS) db.exec(sql);
    db.exec("CREATE TABLE IF NOT EXISTS win_source(record TEXT NOT NULL,id TEXT NOT NULL,thread TEXT NOT NULL,PRIMARY KEY(record,id)) WITHOUT ROWID");
    db.prepare("INSERT INTO win_source VALUES('rec-amber','msg-said','thread-1')").run();
    db.prepare("INSERT INTO win VALUES(7,'thread-1',0,'bot:bot-a','[\"msg-said\"]','h1')").run();
    db.prepare("INSERT INTO win_fts(rowid,body) VALUES(7,'amber')").run();
    db.prepare("INSERT INTO win VALUES(9,'thread-1',1,'bot:bot-a','[\"msg-other\"]','h2')").run();
    db.prepare("INSERT INTO win_fts(rowid,body) VALUES(9,'umber')").run();
  });
  await carryCoreForgets(L, S);
  const after = open(S, "memcore.db", db => ({
    notes: (db.prepare("SELECT id FROM notes").all() as Array<{ id: string }>).map(row => row.id),
    source: (db.prepare("SELECT id FROM win_source").all() as Array<{ id: string }>).map(row => row.id),
    hidden: (db.prepare("SELECT id FROM win_hidden").all() as Array<{ id: string }>).map(row => row.id),
    windows: (db.prepare("SELECT id FROM win ORDER BY id").all() as Array<{ id: number }>).map(row => Number(row.id)),
    tokens: (db.prepare("SELECT rowid AS id FROM win_fts WHERE win_fts MATCH 'amber OR umber' ORDER BY rowid").all() as Array<{ id: number }>).map(row => Number(row.id)),
  }));
  expect(after, "W14").toEqual({ notes: [], source: [], hidden: ["msg-said"], windows: [9], tokens: [9] });
});

/** L forgot X (cut = its top seq), the core delete finished but the call row is still owed (bot-narrowed or '*'); X saved again after it. */
function owedForget(owedBot: string) {
  const L = folder(false);
  const index = new MemoryIndex(join(L, "memcore.db"));
  const before = saveNote(index.database, { bot: "bot-a", place: "bot", text: `Before the Forget: ${X}.` })!.id;
  open(L, "messages.db", db => {
    noteForgottenPhrases(db, "bot-a", [X], seqTop(index));
    const row = db.prepare("SELECT digest,units FROM forgotten_phrases WHERE bot_id='bot-a'").get() as { digest: string; units: number };
    db.prepare(`INSERT INTO ${FORGET_OWED}(bot_id,digest,units) VALUES(?,?,?)`).run(owedBot, row.digest, row.units);
  });
  index.forget([], [before]);
  const again = saveNote(index.database, { bot: "bot-a", place: "bot", text: `Saved again after the Forget: ${X}.` })!.id;
  index.close();
  const S = folder(false);
  copyFileSync(join(L, "memcore.db"), join(S, "memcore.db"));
  return { L, S, again };
}
const survivorsOf = (S: string) => {
  const notes = open(S, "memcore.db", db => db.prepare("SELECT id,bot,text,seq FROM notes ORDER BY seq").all() as Array<{ id: string; bot: string; text: string; seq: number }>);
  return open(S, "messages.db", db => notes.filter(note => !holdsForgottenPhrase(db, note.bot, note.text, note.seq)).map(note => note.id));
};

it.each(["bot-a", "*"])("W13-OWED a note saved again after a Forget whose call row (%s) is still owed survives the carry and the start's owed pass", async owedBot => {
  const { L, S, again } = owedForget(owedBot);
  await carryCoreForgets(L, S);
  const inCore = open(S, "memcore.db", db => Boolean(db.prepare("SELECT 1 FROM notes WHERE id=?").get(again)));
  const fenced = open(S, "messages.db", db => holdsForgottenPhrase(db, "bot-a", `A new line: ${X}.`));
  expect({ inCore, survivors: survivorsOf(S), fenced }, "W13-OWED").toEqual({ inCore: true, survivors: [again], fenced: true });
});

it("W13-HIGHCUT an existing higher cut of the phrase in the folder becoming live is lowered below the note the carry kept", async () => {
  const { L, S, again } = owedForget("bot-a");
  open(S, "messages.db", db => noteForgottenPhrases(db, "bot-a", [X], 1_000_000));
  await carryCoreForgets(L, S);
  expect(survivorsOf(S), "W13-HIGHCUT").toEqual([again]);
});

it("W13-CUTOFF a carry cut off after the core delete, before the messages.db COMMIT, run again, keeps the note saved again and fences the phrase", async () => {
  const { L, S, again } = owedForget("bot-a");
  chmodSync(join(S, "messages.db"), 0o444);
  const first = await carryCoreForgets(L, S).then(() => "carried", () => "cut off");
  chmodSync(join(S, "messages.db"), 0o644);
  await carryCoreForgets(L, S);
  const fenced = open(S, "messages.db", db => holdsForgottenPhrase(db, "bot-a", `A new line: ${X}.`));
  expect({ first, survivors: survivorsOf(S), fenced }, "W13-CUTOFF").toEqual({ first: "cut off", survivors: [again], fenced: true });
});
