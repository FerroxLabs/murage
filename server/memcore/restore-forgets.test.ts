// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// memcore/restore-forgets.ts carryCoreForgets on two stopped data folders (messages.db + memcore.db each), the rules the booted witness
// (server/memcore-restore-forgets-1026-api.test.ts) does not reach. Owners: this witness and the file = cl-memcorerestore1 (MC63).
// R-MARK: a phrase both folders forgot by the SAME forget (its mark) is not carried: a note the owner saved again after that forget stays.
//   A phrase the folder left behind forgot anew (another mark) is carried: that bot's notes and the workspace notes holding it go, a waiting
//   save holding it goes, its phrase row and a call row are written. Mutant MARK-IGNORED (every phrase carried): RED at R-MARK.
// R-KEPT: a note the folder left behind still holds by its own id was not reached by its forget and stays, unless that forget is still owed there.
// R-IDS: a note id the folder left behind forgot through the core goes, whatever its text.
// R-REFUSE: a core file of the folder becoming live that fails its check: the carry throws and that folder's messages.db gets no row.
// R-LEGACY (MC63 ruling (a)): the folder becoming live has NO core file (a backup from before the upgrade) and still holds the 1.0.24 record
//   a core forget of the folder left behind took out (its note rested on legacy:<id>:<v>). The carry tombstones, ends and empties that record
//   in its messages.db, so the bring-over at its next start (legacy-v14.ts readLegacyV14Live) does not read it; the other record stays live.
//   Base (01dd034c65) RED at "R-LEGACY": the carry did nothing there and the bring-over read the forgotten record. Mutant LEGACY-NO-TOMBSTONE
//   (the step skipped): RED there.
// R-LEGACY-REFUSE: such a folder whose 1.0.24 memory has no tombstone ledger: the carry throws and the record is untouched (nothing moves).
// MC63 n1 (rv-memcorerestore1-r2-opus items 1-4), each RED on fd05c5f053 and GREEN on the tip:
// N-CHAIN-NOTE (item 1, Settings note N): B1 is taken while its core holds N, the live core forgets N by id, backup B0 (no core file) is restored
//   (carry), B0 starts (its core is built by the bring-over), then B1 is restored (carry): N stays gone, and B0's new core keeps N's id. fd05
//   RED: the id was written nowhere, so B1 brought N back. Mutants SIDE-IDS-OFF (no forgotten_core_ids row) and ADOPT-OFF (the bring-over does
//   not copy them into forgotten_ids): RED there.
// N-CHAIN-AMBER (item 1, the W14 amber note on a 1.0.24 record): the same chain; amber stays gone. fd05 RED.
// N-TOMB (item 1): a restored core note resting on a 1.0.24 record that the folder left behind, or the restored folder itself, tombstoned
//   (legacy:<id>:<v>) is dropped, though no core forget names it. fd05 RED. Mutant TOMB-CHECK-OFF: RED there.
// N-NO-ROOM (item 1): forgotten ids and a folder becoming live with no core file and no messages.db: refused. fd05 RED (it went through).
// N-REBUILD (item 2): the live core forgot N, its file is damaged; the rebuild keeps forgotten_ids (ids only), so the restore retried after the
//   refusal still takes N out of B1. fd05 RED. Mutant REBUILD-DROPS-IDS: RED there.
// N-TWICE (item 3): a carry run twice adds one tombstone row per forgotten 1.0.24 record. fd05 RED (two rows). Mutant NO-GUARD: RED there.
// N-SUPPORT (item 4): the refusal for 1.0.24 memory with no tombstone ledger names messages.db and says support is needed, never "try again".
//   fd05 RED (it said try again). Mutant SUPPORT-FLAG-OFF: RED there.
// MC63 n2 (rv-memcorerestore1-n1-opus items 2-4):
// N-SEPARATE (items 2, 3): the separate-install restore (memory/restore.ts mergeOriginalMemoryDeletions, electron/main.mjs) refused for 1.0.24
//   memory with no tombstone ledger gives the plain refusal: messages.db, the BACKUP's older memory file is damaged, contact support, never
//   try again; nothing in the backup changed. c96eff3ca4 RED (a bare MEMCORE_FORGET_CARRY_FAILED). Mutants SEPARATE-RAW (no refusal there)
//   and DIRECTION-OFF (every refusal says "This installation's"): RED there.
// N-CHAIN-UNSTARTED (item 4): N-CHAIN-NOTE with B0 never started: B1 is restored straight after B0, whose forgotten_core_ids alone holds N.
//   GREEN on c96eff3ca4 (the read is there); mutant SIDE-READ-OFF (no forgotten_core_ids read, restore-forgets.ts readForgets): RED there.
// R-SOURCE (DESKTOP-RESTORE-REGRESSION-1026, cl-desktoprestore-src1): a note saved from an owner line of its chat is forgotten by id AFTER the
//   backup was taken; the backup is restored (carry). The restored core still held the note's captured source (win_source) and the chat
//   window indexing that line, so the bot's recall (searchWindows) read the forgotten fact back. After the carry: no win_source row for it,
//   the line hidden, no window token of its word, recall finds nothing for it; the kept note's line still reaches recall (control D).
//   dd6f929502 RED at "the forgotten line reached recall". Mutants SOURCE-OFF (carry skips forgetNoteSourcesOffline): RED there;
//   RECUT-OFF (every window holding a hidden line dropped, never cut again): RED at "the kept line still reaches recall".
// N-CHAIN-UNDO (item 4, the Undo direction): the original O has no core file; B1 is restored, N is forgotten in it, the Undo carries back to
//   O; a copy of B1 restored again, before O starts and after, keeps N gone. GREEN on c96eff3ca4; mutant SIDE-READ-OFF: RED there.
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { MemoryIndex } from "./index.ts";
import { holdSave, saveNote } from "./note-store.ts";
import { noteForgottenPhrases, initializeForgetTables, FORGET_MARKS, forgetRows, putMark, putPhrase } from "../memory/forgotten-phrases.ts";
import { carryCoreForgets } from "./restore-forgets.ts";
import { migrateMemorySchema } from "../memory/schema.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { bringOverLegacyV14, readLegacyV14Live } from "./legacy-v14.ts";
import { openSync, closeSync, writeSync } from "node:fs";
import { chatRowCommitted, chatWindowsNoteSaved, placeKey, scoped, searchWindows, setChatWindowHost } from "./chat-windows.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const X = "cobalt lanterns";
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "mcr-carry-")); dirs.push(dir);
  const messages = new DatabaseSync(join(dir, "messages.db")); initializeForgetTables(messages); messages.close();
  const index = new MemoryIndex(join(dir, "memcore.db"));
  return { dir, index };
}
const save = (index: MemoryIndex, bot: string, text: string, place = "bot") => saveNote(index.database, { bot, place, text })!.id;
const texts = (dir: string) => { const db = new DatabaseSync(join(dir, "memcore.db")); try { return (db.prepare("SELECT bot,text FROM notes ORDER BY seq").all() as Array<{ bot: string; text: string }>).map(row => `${row.bot}:${row.text}`); } finally { db.close(); } };
/** `sql` may name a Forget store as {forgotten_phrases} or {forget_owed}: read through forgetRows on this handle. */
const rows = (dir: string, sql: string) => { const db = new DatabaseSync(join(dir, "messages.db")); try { return db.prepare(sql.replace(/\{(forgotten_phrases|forget_owed)\}/g, (_, store: "forgotten_phrases" | "forget_owed") => forgetRows(db, store))).all().length; } finally { db.close(); } };
/** A forget of X by `bot` as forget-one.ts writes it: the phrase row (with its mark) in messages.db, the notes holding it out of the core. */
function forgetX(dir: string, index: MemoryIndex, bot: string) {
  const db = new DatabaseSync(join(dir, "messages.db")); try { noteForgottenPhrases(db, bot, [X], 0); } finally { db.close(); }
  const ids = (index.database.prepare("SELECT id,text FROM notes WHERE bot=?").all(bot) as Array<{ id: string; text: string }>).filter(row => row.text.includes(X)).map(row => row.id);
  index.forget([], ids);
}
function copyMarks(from: string, to: string) {
  const source = new DatabaseSync(join(from, "messages.db")), target = new DatabaseSync(join(to, "messages.db"));
  try { for (const row of source.prepare(`SELECT * FROM ${forgetRows(source, FORGET_MARKS)}`).all() as Array<{ bot_id: string; digest: string; mark: string }>) putMark(target, row.bot_id, row.digest, row.mark);
    for (const row of source.prepare(`SELECT * FROM ${forgetRows(source, "forgotten_phrases")}`).all() as Array<{ bot_id: string; digest: string; units: number; created_at: number }>) putPhrase(target, row.bot_id, row.digest, row.units, row.created_at); }
  finally { source.close(); target.close(); }
}

it("R-MARK a phrase forgotten by the same forget in both folders is not carried; one forgotten anew is, with its workspace notes and waiting saves", () => {
  const left = folder(), live = folder();
  // both folders forgot X once by the same forget (the backup shares its mark); the live one saved it again after
  forgetX(left.dir, left.index, "bot-a"); copyMarks(left.dir, live.dir);
  save(live.index, "bot-a", `Saved again: ${X}.`);
  left.index.close(); live.index.close();
  const same = carryCoreForgets(left.dir, live.dir);
  const kept = texts(live.dir);
  // the folder left behind forgets X again (a new mark): now every note of bot-a and every workspace note holding X goes from the live folder
  const again = new MemoryIndex(join(left.dir, "memcore.db")); forgetX(left.dir, again, "bot-a"); again.close();
  const target = new MemoryIndex(join(live.dir, "memcore.db"));
  save(target, "", `Workspace line: ${X}.`, "workspace"); save(target, "bot-b", `Other bot: ${X}.`); save(target, "bot-a", "Unrelated line.");
  holdSave(target.database, { bot: "bot-a", place: "bot", text: `Waiting: ${X}.`, record: "held-record-1" });
  target.close();
  const carried = carryCoreForgets(left.dir, live.dir);
  const db = new DatabaseSync(join(live.dir, "memcore.db"));
  const held = (db.prepare("SELECT count(*) AS n FROM held").get() as { n: number }).n; db.close();
  expect({ same, kept, carried, after: texts(live.dir), held, owed: rows(live.dir, "SELECT 1 FROM {forget_owed} WHERE bot_id='bot-a'") }, "R-MARK").toEqual({
    same: { phrases: 0, owed: 0, notes: 0, records: 0, flux: 0 }, kept: [`bot-a:Saved again: ${X}.`],
    carried: { phrases: 1, owed: 0, notes: 2, records: 0, flux: 0 }, after: [`bot-b:Other bot: ${X}.`, "bot-a:Unrelated line."], held: 0, owed: 1,
  });
});

it("R-KEPT a note the folder left behind still holds by its id stays; R-IDS a note id it forgot goes whatever its text", () => {
  const left = folder(), live = folder();
  const shared = save(left.index, "bot-a", `Kept there: ${X}.`), gone = save(left.index, "bot-a", "A plain line.");
  // the same notes in the folder becoming live (a backup of the same core): copy rows by id
  for (const id of [shared, gone]) { const row = left.index.database.prepare("SELECT * FROM notes WHERE id=?").get(id) as Record<string, string | number | null>;
    live.index.database.prepare("INSERT INTO notes(id,bot,place,text,at,pinned) VALUES(?,?,?,?,?,?)").run(row.id, row.bot, row.place, row.text, row.at, row.pinned); }
  // the folder left behind forgets X for bot-a only through its phrase list (its forget did not reach the note `shared`) and forgets `gone` by id
  const db = new DatabaseSync(join(left.dir, "messages.db")); noteForgottenPhrases(db, "bot-a", [X], 0); db.close();
  left.index.forget([], [gone]);
  left.index.close(); live.index.close();
  const carried = carryCoreForgets(left.dir, live.dir);
  expect({ carried, after: texts(live.dir) }, "R-KEPT/R-IDS").toEqual({ carried: { phrases: 1, owed: 0, notes: 1, records: 0, flux: 0 }, after: [`bot-a:Kept there: ${X}.`] });
});

it("R-REFUSE a core file of the folder becoming live that fails its check: the carry throws and that folder's messages.db gets no row", () => {
  const left = folder(), live = folder();
  save(live.index, "bot-a", `Live: ${X}.`);
  forgetX(left.dir, left.index, "bot-a");
  left.index.close(); live.index.close();
  writeFileSync(join(live.dir, "memcore.db"), Buffer.alloc(8192, 7));
  let refused = "";
  try { carryCoreForgets(left.dir, live.dir); } catch (error) { refused = String(error); }
  expect({ refused: /MEMCORE_FORGET_CARRY_FAILED|not a database/.test(refused), phrases: rows(live.dir, "SELECT 1 FROM {forgotten_phrases}"), owed: rows(live.dir, "SELECT 1 FROM {forget_owed}") }, "R-REFUSE").toEqual({ refused: true, phrases: 0, owed: 0 });
});

const T = Date.parse("2026-11-01T00:00:00Z");
/** A folder from before the upgrade: messages.db with two live 1.0.24 owner statements of bot-a, and no core file. */
function legacyFolder(ledger = true) {
  const dir = mkdtempSync(join(tmpdir(), "mcr-legacy-")); dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  try {
    if (ledger) { initializeMessageTables(db); migrateMemorySchema(db, "active"); }
    else db.exec("CREATE TABLE memory_meta(id INTEGER PRIMARY KEY,deletion_epoch INTEGER); CREATE TABLE memory_records(id TEXT,version INTEGER,text TEXT,state TEXT,owner_pinned INTEGER,PRIMARY KEY(id,version))");
    if (ledger) {
      db.prepare("INSERT INTO memory_scopes VALUES('mcr-scope','bot','bot-a','[]',0)").run();
      db.prepare("INSERT INTO memory_scope_bindings VALUES('mcr-bind','mcr-scope','bot','bot-a',0,'granted','{}')").run();
      const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'mcr-scope','fact',?,'owner-statement','active',0,?,NULL,NULL,?)");
      record.run("mcr-rec-1", `The fixture keeps ${X}.`, T, T); record.run("mcr-rec-2", "The fixture keeps teal compasses.", T + 1, T + 1);
    } else db.prepare("INSERT INTO memory_records VALUES('mcr-rec-1',1,?,'active',0)").run(`The fixture keeps ${X}.`);
  } finally { db.close(); }
  return dir;
}
/** The folder left behind brought mcr-rec-1 over as a core note and the owner forgot that note by its id (Settings, notes-forget {noteIds}). */
function forgotLegacyNote() {
  const left = folder();
  const id = saveNote(left.index.database, { bot: "bot-a", place: "bot", text: `The fixture keeps ${X}.`, record: "legacy:mcr-rec-1:1", idem: "legacy:mcr-rec-1:1" })!.id;
  left.index.forget([], [id]); left.index.close();
  return left.dir;
}
const legacyRows = (dir: string) => { const db = new DatabaseSync(join(dir, "messages.db")); try { return db.prepare("SELECT id,state,text FROM memory_records ORDER BY id").all().map(row => `${String(row.id)} ${String(row.state)} ${String(row.text)}`); } finally { db.close(); } };

it("R-LEGACY a folder with no core file does not bring back the 1.0.24 record a core forget of the folder left behind took out", () => {
  const from = forgotLegacyNote(), to = legacyFolder();
  const carried = carryCoreForgets(from, to);
  const db = new DatabaseSync(join(to, "messages.db"));
  let live: string[], tombstones: number;
  try { live = readLegacyV14Live(db).map(record => `${record.id} ${record.text}`); tombstones = db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id='mcr-rec-1'").all().length; }
  finally { db.close(); }
  expect({ carried, live, tombstones, rows: legacyRows(to), core: existsSync(join(to, "memcore.db")) }, "R-LEGACY").toEqual({
    carried: { phrases: 0, owed: 0, notes: 0, records: 1, flux: 0 }, live: ["mcr-rec-2 The fixture keeps teal compasses."], tombstones: 1,
    rows: ["mcr-rec-1 deleted ", "mcr-rec-2 active The fixture keeps teal compasses."], core: false,
  });
});

it("R-LEGACY-REFUSE 1.0.24 memory with no tombstone ledger: the carry throws and the record is untouched", () => {
  const from = forgotLegacyNote(), to = legacyFolder(false);
  let refused = "";
  try { carryCoreForgets(from, to); } catch (error) { refused = String(error); }
  expect({ refused: /MEMCORE_FORGET_CARRY_FAILED/.test(refused), rows: legacyRows(to) }, "R-LEGACY-REFUSE").toEqual({ refused: true, rows: [`mcr-rec-1 active The fixture keeps ${X}.`] });
});

/** A backup taken while the live core held the note `id` (the same row, by id), with its own messages.db. */
function backupHolding(source: MemoryIndex, id: string) {
  const copy = folder();
  const row = source.database.prepare("SELECT * FROM notes WHERE id=?").get(id) as Record<string, string | number | null>;
  copy.index.database.prepare("INSERT INTO notes(id,bot,place,text,at,pinned,record,idem) VALUES(?,?,?,?,?,?,?,?)").run(row.id, row.bot, row.place, row.text, row.at, row.pinned, row.record, row.idem);
  copy.index.close();
  return copy.dir;
}
/** The first start of a folder with no core file: its core is built and the 1.0.24 bring-over runs (door.ts openMemcore). */
function firstStart(dir: string) {
  const index = new MemoryIndex(join(dir, "memcore.db")), legacy = new DatabaseSync(join(dir, "messages.db"));
  try { bringOverLegacyV14(index.database, legacy); } finally { legacy.close(); index.close(); }
}
const coreIds = (dir: string) => { const db = new DatabaseSync(join(dir, "memcore.db")); try { return (db.prepare("SELECT kind,id FROM forgotten_ids ORDER BY kind,id").all() as Array<{ kind: string; id: string }>).map(row => `${row.kind} ${row.id}`); } finally { db.close(); } };

it("N-CHAIN-NOTE a Settings note forgotten by id stays gone across a restore of a backup with no core file and then of one whose core holds it", () => {
  const live = folder();
  const n = save(live.index, "", "Settings line: the fixture prefers violet ledgers.", "workspace");
  const b1 = backupHolding(live.index, n);
  live.index.forget([], [n]); live.index.close();
  const b0 = legacyFolder();
  carryCoreForgets(live.dir, b0);
  firstStart(b0);
  const kept = coreIds(b0);
  carryCoreForgets(b0, b1);
  expect({ kept: kept.includes(`note ${n}`), after: texts(b1) }, "N-CHAIN-NOTE").toEqual({ kept: true, after: [] });
});

it("N-CHAIN-AMBER a 1.0.24 note forgotten in the core stays gone across a restore of a backup with no core file and then of one whose core holds it", () => {
  const live = folder();
  const amber = saveNote(live.index.database, { bot: "bot-a", place: "bot", text: `The fixture keeps ${X}.`, record: "legacy:mcr-rec-1:1", idem: "legacy:mcr-rec-1:1" })!.id;
  const b1 = backupHolding(live.index, amber);
  live.index.forget([], [amber]); live.index.close();
  const b0 = legacyFolder();
  carryCoreForgets(live.dir, b0);
  firstStart(b0);
  const started = texts(b0);
  carryCoreForgets(b0, b1);
  expect({ started, after: texts(b1) }, "N-CHAIN-AMBER").toEqual({ started: ["bot-a:The fixture keeps teal compasses."], after: [] });
});

it("N-TOMB a restored core note resting on a 1.0.24 record either folder tombstoned is dropped", () => {
  const tombstone = (dir: string, id: string, revision: number | null) => { const db = new DatabaseSync(join(dir, "messages.db")); try { db.prepare("INSERT INTO memory_tombstones VALUES(?,'record',?,?,NULL,0,'owner-forget',0)").run(`t-${id}`, id, revision); } finally { db.close(); } };
  const left = legacyFolder(), live = folder();
  // the restored folder is a 1.0.24 install too (its own ledger), with a core whose notes rest on three records
  const ledger = new DatabaseSync(join(live.dir, "messages.db")); try { initializeMessageTables(ledger); migrateMemorySchema(ledger, "active"); } finally { ledger.close(); }
  for (const [record, text] of [["legacy:mcr-rec-1:1", "left tombstoned"], ["legacy:mcr-rec-9:2", "own tombstone, every version"], ["legacy:mcr-rec-8:1", "other version tombstoned"]]) saveNote(live.index.database, { bot: "bot-a", place: "bot", text, record, idem: record });
  live.index.close();
  tombstone(left, "mcr-rec-1", 1); tombstone(live.dir, "mcr-rec-9", null); tombstone(live.dir, "mcr-rec-8", 2);
  carryCoreForgets(left, live.dir);
  expect(texts(live.dir), "N-TOMB").toEqual(["bot-a:other version tombstoned"]);
});

it("N-NO-ROOM forgotten ids and a folder becoming live with no core file and no messages.db: refused", () => {
  const live = folder(); const n = save(live.index, "bot-a", "A plain line."); live.index.forget([], [n]); live.index.close();
  const empty = mkdtempSync(join(tmpdir(), "mcr-empty-")); dirs.push(empty);
  let refused = "";
  try { carryCoreForgets(live.dir, empty); } catch (error) { refused = String(error); }
  expect({ refused: /MEMCORE_FORGET_CARRY_FAILED/.test(refused), core: existsSync(join(empty, "memcore.db")) }, "N-NO-ROOM").toEqual({ refused: true, core: false });
});

it("N-REBUILD a damaged live core is rebuilt with its forgotten ids, so the restore retried after the refusal still takes the note out", () => {
  const live = folder();
  const n = save(live.index, "bot-a", "A line the owner forgot.");
  const b1 = backupHolding(live.index, n);
  live.index.forget([], [n]);
  live.index.upsert([{ id: "mcr-entry", version: 1, scopeId: "s", text: "entry words", deleted: false }]);
  const path = join(live.dir, "memcore.db");
  const size = Number((live.index.database.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const page = Number((live.index.database.prepare("SELECT rootpage FROM sqlite_schema WHERE name='entries'").get() as { rootpage: number }).rootpage);
  live.index.close();
  // the entries table's root page is broken (its type byte): the file fails its check, its forgotten_ids stay readable
  const fd = openSync(path, "r+"); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
  let refused = false; try { carryCoreForgets(live.dir, b1); } catch { refused = true; }
  const rebuilt = new MemoryIndex(path); const wasRebuilt = rebuilt.rebuilt; rebuilt.close();
  carryCoreForgets(live.dir, b1);
  expect({ refused, wasRebuilt, ids: coreIds(live.dir), after: texts(b1) }, "N-REBUILD").toEqual({ refused: true, wasRebuilt: true, ids: [`note ${n}`], after: [] });
});

it("N-TWICE a carry run twice adds one tombstone row per forgotten 1.0.24 record", () => {
  const from = forgotLegacyNote(), to = legacyFolder();
  carryCoreForgets(from, to); carryCoreForgets(from, to);
  expect(rows(to, "SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id='mcr-rec-1'"), "N-TWICE").toBe(1);
});

it("N-SUPPORT 1.0.24 memory with no tombstone ledger: the Undo refusal names messages.db and says support is needed, not try again", async () => {
  const { coreForgetsRefusal } = await import("../installation-restore.ts") as { coreForgetsRefusal?: (cause: unknown, direction: "restore" | "undo") => { path: string; advice: string } };
  const from = forgotLegacyNote(), to = legacyFolder(false);
  let cause: unknown; try { carryCoreForgets(from, to); } catch (error) { cause = error; }
  const refusal = coreForgetsRefusal?.(cause, "undo");
  expect({ path: refusal?.path, support: /contact support/i.test(refusal?.advice ?? ""), again: /try again/i.test(refusal?.advice ?? ""), own: /^This installation's/.test(refusal?.advice ?? "") }, "N-SUPPORT").toEqual({ path: "messages.db", support: true, again: false, own: true });
});

it("N-SEPARATE the separate-install restore refused for a backup's 1.0.24 memory with no tombstone ledger says the backup's file is damaged and to contact support", async () => {
  const { mergeOriginalMemoryDeletions } = await import("../memory/restore.ts");
  const from = forgotLegacyNote(), to = legacyFolder(false);
  writeFileSync(join(to, "restore-review.json"), `${JSON.stringify({ version: 1, status: "review-required", modifications: [] })}\n`, { mode: 0o600 });
  let error: { code?: string; path?: string; message?: string } = {};
  try { mergeOriginalMemoryDeletions(from, to); } catch (caught) { error = caught as typeof error; }
  const message = String(error.message ?? "");
  expect({ code: error.code, path: error.path, backup: /The backup's older memory file is damaged/.test(message), support: /Contact support/.test(message), again: /try again/i.test(message), rows: legacyRows(to) }, "N-SEPARATE").toEqual({
    code: "RESTORE_CORE_FORGETS_SUPPORT", path: "messages.db", backup: true, support: true, again: false, rows: [`mcr-rec-1 active The fixture keeps ${X}.`],
  });
});

it("N-CHAIN-UNSTARTED a Settings note forgotten by id stays gone when B1 is restored right after B0, which never started", () => {
  const live = folder();
  const n = save(live.index, "", "Settings line: the fixture prefers violet ledgers.", "workspace");
  const b1 = backupHolding(live.index, n);
  live.index.forget([], [n]); live.index.close();
  const b0 = legacyFolder();
  carryCoreForgets(live.dir, b0);
  const carried = carryCoreForgets(b0, b1);
  expect({ core: existsSync(join(b0, "memcore.db")), carried: carried.notes, after: texts(b1) }, "N-CHAIN-UNSTARTED").toEqual({ core: false, carried: 1, after: [] });
});

it("N-CHAIN-UNDO a note forgotten in the restored copy stays gone after the Undo to an original with no core file, before and after it starts", () => {
  const original = legacyFolder(), restored = folder();
  const n = save(restored.index, "", "Settings line: the fixture prefers violet ledgers.", "workspace");
  // two later restores of the same backup, taken while it held N
  const again = backupHolding(restored.index, n), later = backupHolding(restored.index, n);
  restored.index.close();
  carryCoreForgets(original, restored.dir); // the restore: the original forgot nothing
  const live = new MemoryIndex(join(restored.dir, "memcore.db")); live.forget([], [n]); live.close();
  carryCoreForgets(restored.dir, original); // the Undo (installation-restore.ts: from and to swapped)
  carryCoreForgets(original, again); // the backup restored again, the original never started in between
  const unstarted = texts(again);
  firstStart(original);
  carryCoreForgets(original, later);
  expect({ unstarted, kept: coreIds(original).includes(`note ${n}`), after: texts(later) }, "N-CHAIN-UNDO").toEqual({ unstarted: [], kept: true, after: [] });
});

it("R-SOURCE a note forgotten by id after the backup: its chat source line stays out of the restored core's recall; the kept note's line stays in", async () => {
  const live = folder();
  const said = new DatabaseSync(join(live.dir, "messages.db"));
  const facts = [["line-gone", "The observatory inventory lists a celadon telescope."], ["line-kept", "The observatory inventory lists a vermilion telescope."]] as const;
  const host = (core: () => DatabaseSync, lines: DatabaseSync) => setChatWindowHost({ core, messages: () => lines, placeOf: () => "bot", excluded: () => false, shown: () => true, botsOf: () => [] });
  const recall = (word: string) => searchWindows(word, ["bot"], 5, "b1").filter(hit => hit.text.includes(word));
  let gone = "";
  try {
    said.exec("CREATE TABLE messages(thread_id TEXT, seq INTEGER, json TEXT)");
    host(() => live.index.database, said);
    facts.forEach(([id, text], seq) => {
      said.prepare("INSERT INTO messages VALUES('chat',?,?)").run(seq + 1, JSON.stringify({ id, role: "user", kind: "text", text, at: seq + 1 }));
      chatRowCommitted("chat", seq + 1, true);
      const note = saveNote(live.index.database, { bot: "b1", place: "bot", text, record: `nr_${id}` })!;
      chatWindowsNoteSaved(live.index.database, `nr_${id}`, "chat", [id]);
      if (id === "line-gone") gone = note.id;
    });
    await expect.poll(() => recall("celadon").length, { message: "the line is indexed before the backup" }).toBe(1);
  } finally { setChatWindowHost(null); said.close(); live.index.close(); }
  const backup = mkdtempSync(join(tmpdir(), "mcr-carry-")); dirs.push(backup);
  cpSync(live.dir, backup, { recursive: true });
  const after = new MemoryIndex(join(live.dir, "memcore.db"));
  try { expect(after.forget([], [gone])).toMatchObject({ notes: 1, left: 0 }); } finally { after.close(); }
  carryCoreForgets(live.dir, backup);
  const core = new DatabaseSync(join(backup, "memcore.db")), lines = new DatabaseSync(join(backup, "messages.db"));
  try {
    host(() => core, lines);
    expect(recall("celadon"), "the forgotten line reached recall").toEqual([]);
    expect(core.prepare("SELECT record FROM win_source ORDER BY record").all()).toEqual([{ record: "nr_line-kept" }]);
    expect(core.prepare("SELECT id FROM win_hidden").all()).toEqual([{ id: "line-gone" }]);
    expect(core.prepare("SELECT count(*) AS n FROM win_fts WHERE win_fts MATCH ?").get(`"${scoped(placeKey("bot"), "celadon")}"`)).toEqual({ n: 0 });
    expect(recall("vermilion").map(hit => hit.text), "the kept line still reaches recall").toEqual(["Owner: The observatory inventory lists a vermilion telescope."]);
  } finally { setChatWindowHost(null); core.close(); lines.close(); }
});
