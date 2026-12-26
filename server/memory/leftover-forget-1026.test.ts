// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-rescuestart (MAIN-RULING r280 (1)). Owner = q1026-rescuestart. A start that owes the purge of leftover recall views while another program
// holds messages.db opens with those views standing (database.ts recallPurgeInOpen). Three Forgets queue no removal of their words from the
// views; each must take them out itself (recall-view-schema.ts forgetFromLeftoverViews), and leave every other record's words alone.
//   W-LEFT-WORDS       a Forget by words (record-write.ts writeLineSuccessor)
//   W-LEFT-CHECKPOINT  a checkpoint holding the words (forget-words.ts step 4)
//   W-LEFT-LINE        the line record of a message a sibling memory keeps (memory-revocation.ts forgetLineRecords)
//   W-LEFT-BLANK       a record an older build's Forget blanked while its words still waited in the view: no later Forget changes it, so the
//                      open itself removes them; more than one purge chunk of them ends the start as before
//   W-PENDING-GONE     a file at this format whose pending group is gone (1.0.20 candidate): the start puts it back, keeps
//                      memory on, finds the same words and still purges the views; the second start too; a read-only start ends as before
//   W-RESCUE-WORDS     such a file with leftover views AND another fault that stops the migration: memory is set aside, and the rescue copy
//                      made then holds none of the views' words (RESCUEWORDS-1027)
//   W-RESCUE-HELD      the same with another program holding the file, so the purge cannot end (with and without the pending group): no
//                      rescue copy in that start; the next start, the file free again, purges first and then makes it
//   W-RESCUE-OLDER     a file of an older format (1.0.25 is 15) whose migration fails: the leftover views go before the rescue copy, with and
//                      without the pending group; held by another program (also with a full disk met on the way): no rescue
//                      copy in that start, the next one makes it
//   W-PENDING-LOCKED   a lock met exactly by the look for the pending group, gone a moment later: memory stays on (PENDINGLOCK-1027)
//   W-LOOK-LOCKED      a lock met by the open's first look at the views, gone a moment later: the purge still runs
//   W-HELD-FULL        a full disk met during the wait sets memory aside and the chats open (1.0.27; r264 (iv) ended the start), no copy is made
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, memoryHoldCode } from "../database.ts";
import { setReadOnly } from "../read-only-state.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { MEMORY_OPEN_HOLD, rescueCopyOwed, MEMORY_OPEN_HOLD_MESSAGE, MEMORY_OPEN_HOLD_MESSAGE_DISK, MEMORY_OPEN_HOLD_MESSAGE_HELD, MEMORY_OPEN_HOLD_MESSAGE_NO_COPY, memoryOpenHoldMessage } from "./open-set-aside.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { forgetWordsNow } from "./forget-words.ts";
import { forgetMemory } from "./forget.ts";
import { scopeSetHandle } from "./oneindex.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { lexicalViewPage } from "./recall-view-index.ts";
import type { RecallViewHandle } from "./recall-view.ts";
import { dropRecallViewsAtSchema14, ensureRecallViewSchema, RECALL_PENDING_OBJECTS, setRecallCopyWaitForTest, setRecallPurgeChunkRowsForTest } from "./recall-view-schema.ts";
import { setMemoryMode } from "./repository.ts";
import { downgradeMemorySchema, type MemoryDowngradeTarget } from "./schema.ts";

/** The next statement whose text is exactly `sql`, on any connection of this process, fails once with SQLite's own `errcode`; then the real call. */
function failOnce(sql: string, errcode: number, message: string): { calls: () => number } {
  const real = DatabaseSync.prototype.prepare;
  let calls = 0;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, text: string, ...rest: []) {
    if (text === sql && ++calls === 1) throw Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode });
    return real.call(this, text, ...rest);
  });
  return { calls: () => calls };
}

const WORD = "quillotern", file = () => join(DATA_DIR, "messages.db");
// the checkpoint worker holds the file a moment longer than closeDatabase; a memory wake may open the file again meanwhile, so it is closed once
// more, and nothing is awaited between that and the start under test
async function closeAll(): Promise<void> { closeDatabase(); await stopWalMaintenance(); closeDatabase(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { vi.restoreAllMocks(); setRecallCopyWaitForTest(); setRecallPurgeChunkRowsForTest(); await closeAll(); });

const termsOf = (record: string) => (database().prepare("SELECT term FROM memory_recall_view_terms WHERE record_id=? ORDER BY term").all(record) as Array<{ term: string }>).map(row => row.term);
function saved(db: DatabaseSync, id: string, scope: string, kind: string, text: string): void {
  db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,?,?,'owner-statement','active',0,0)").run(id, scope, kind, text);
}
/** Closes the file, puts a leftover view holding `words` (record -> its words) in it, and opens it while another connection reads it. */
async function openHeld(words: Record<string, string[]>): Promise<DatabaseSync> {
  await leaveView(words);
  const other = hold();
  try { database(); } finally { other.close(); }
  for (const [record, list] of Object.entries(words)) expect(termsOf(record), `fixture: the start left the view standing (${record})`).toEqual([...list].sort());
  return database();
}
function hold(): DatabaseSync {
  const other = new DatabaseSync(file(), { readOnly: true });
  other.exec("BEGIN"); other.prepare("SELECT count(*) FROM memory_meta").get();
  return other;
}
async function leaveView(words: Record<string, string[]>): Promise<void> {
  await closeAll();
  const raw = new DatabaseSync(file(), { timeout: 10_000 });
  raw.exec("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture-view','g1',0,0,'ready',1,'d',0,0)");
  const term = raw.prepare("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1',?,1,?,1)");
  for (const [record, list] of Object.entries(words)) for (const word of list) term.run(word, record);
  raw.exec("DELETE FROM transcript_index_state WHERE name='recall_views_1022'; PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  setRecallCopyWaitForTest(50);
}

it("W-LEFT-WORDS a Forget by words takes the record's words out of a leftover view", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "model" })); store.createBot({ name: "Reader" }, { seedMessages: false }); store.finishSharingBoot();
  database().prepare("INSERT INTO memory_scopes VALUES('fixture-scope','bot',?,'[]',0)").run(store.bots[0]!.id);
  saved(database(), "fixture-secret", "fixture-scope", "fact", `the ${WORD} locker code`); saved(database(), "fixture-kept", "fixture-scope", "fact", "the garden gate");
  const db = await openHeld({ "fixture-secret": [WORD, "locker"], "fixture-kept": ["garden"] });
  store.forgetWordsInChats([WORD], null);
  expect(db.prepare("SELECT state,text FROM memory_records WHERE id='fixture-secret' AND version=1").get(), "the record ended").toMatchObject({ state: "deleted", text: "" });
  expect({ forgotten: termsOf("fixture-secret"), kept: termsOf("fixture-kept") }, "W-LEFT-WORDS words in the leftover view after the Forget").toEqual({ forgotten: [], kept: ["garden"] });
});

it("W-LEFT-CHECKPOINT a checkpoint ended by a bot's Forget loses its words in a leftover view", async () => {
  database().prepare("INSERT INTO memory_scopes VALUES('fixture-scope','bot','a','[]',0)").run();
  saved(database(), "checkpoint:fixture:1", "fixture-scope", "checkpoint", `Owner statement: the ${WORD} code`); saved(database(), "fixture-kept", "fixture-scope", "fact", "the garden gate");
  const db = await openHeld({ "checkpoint:fixture:1": [WORD], "fixture-kept": ["garden"] });
  const answer = forgetWordsNow(db, { botId: "a", words: [WORD], scopes: ["fixture-scope"] }, () => { throw new Error("no saved memory holds the word"); }, () => undefined);
  expect(answer.checkpoints, "the checkpoint ended").toBe(1);
  expect({ forgotten: termsOf("checkpoint:fixture:1"), kept: termsOf("fixture-kept") }, "W-LEFT-CHECKPOINT words in the leftover view after the Forget").toEqual({ forgotten: [], kept: ["garden"] });
});

it("W-LEFT-LINE the line record of a message a sibling memory keeps loses its words in a leftover view", async () => {
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const before = database(), message = "message:thread-a:m-left", text = `My code is ${WORD}. My son is Maxwell.`, bytes = Buffer.from(text);
  captureSource(before, { id: message, threadId: "thread-a", messageId: "m-left", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const source = before.prepare("SELECT scope_id AS scope,revision AS rev FROM memory_sources WHERE id=?").get(message) as { scope: string; rev: number };
  const at = bytes.indexOf(WORD), son = bytes.indexOf("My son");
  for (const [id, kind, words, start, end] of [["fixture-secret", "fact", `The code is ${WORD}.`, at, at + WORD.length], ["fixture-son", "fact", "The son is Maxwell.", son, bytes.length], ["fixture-line", "source", text, 0, bytes.length]] as const) {
    saved(before, id, source.scope, kind, words);
    before.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, source.rev, start, end);
  }
  const db = await openHeld({ "fixture-line": [WORD, "maxwell"], "fixture-son": ["son"] });
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: "fixture-secret" });
  expect({ line: db.prepare("SELECT text FROM memory_records WHERE id='fixture-line'").get()!.text, sibling: db.prepare("SELECT text FROM memory_records WHERE id='fixture-son'").get()!.text }, "the line record ended, the sibling stays").toEqual({ line: "", sibling: "The son is Maxwell." });
  expect({ forgotten: termsOf("fixture-line"), kept: termsOf("fixture-son") }, "W-LEFT-LINE words in the leftover view after the Forget").toEqual({ forgotten: [], kept: ["son"] });
});

it("W-LEFT-BLANK a record blank before the start loses its words in the leftover view at the open; more of them than one chunk ends the start", async () => {
  database().prepare("INSERT INTO memory_scopes VALUES('fixture-scope','bot','a','[]',0)").run();
  saved(database(), "fixture-line", "fixture-scope", "source", ""); saved(database(), "fixture-kept", "fixture-scope", "fact", "the garden gate");
  await leaveView({ "fixture-line": [WORD, "maxwell"], "fixture-kept": ["garden"] });
  const start = () => { const other = hold(); try { database(); return "open"; } catch (error) { return (error as { code?: string }).code; } finally { other.close(); } };
  setRecallPurgeChunkRowsForTest(1);
  expect(start(), "W-LEFT-BLANK two rows, a chunk of one: the start ends").toBe("WAL_CHECKPOINT_INCOMPLETE");
  await closeAll();
  setRecallPurgeChunkRowsForTest(2);
  expect(start(), "W-LEFT-BLANK two rows, a chunk of two: the app opens").toBe("open");
  expect({ blank: termsOf("fixture-line"), kept: termsOf("fixture-kept") }, "W-LEFT-BLANK words in the leftover view after the open").toEqual({ blank: [], kept: ["garden"] });
});

it("W-LOOK-LOCKED the open's first look meets a lock that is gone a moment later: the purge still runs, no view is left standing", async () => {
  database();
  await leaveView({ "fixture-kept": ["garden"] });
  const look = failOnce("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_views'", 5, "database is locked");
  database();
  expect({ met: look.calls() > 0, terms: termsOf("fixture-kept") }, "W-LOOK-LOCKED words left in the views").toEqual({ met: true, terms: [] });
});

it("W-HELD-FULL a full disk met by the first try, the file held at the last one: memory is set aside, no copy is made, and the next start finishes the purge", async () => {
  database();
  await leaveView({ "fixture-kept": ["garden"] });
  const other = hold();
  // a commit the reader does not see yet: every fold must wait for that reader, the first one too (an empty log would pass at once)
  const raw = new DatabaseSync(file(), { timeout: 10_000 });
  raw.exec("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1','gate',1,'fixture-kept',1)"); raw.close();
  const fold = failOnce("PRAGMA wal_checkpoint(TRUNCATE)", 13, "database or disk is full");
  try { database(); } finally { other.close(); }
  expect({ hold: memoryHoldCode(), said: memoryOpenHoldMessage(), triedAgain: fold.calls() > 1 }, "W-HELD-FULL the start tried again, met the other program, and opened without memory for the full disk")
    .toEqual({ hold: MEMORY_OPEN_HOLD, said: MEMORY_OPEN_HOLD_MESSAGE_DISK, triedAgain: true });
  expect(rescueCopyOwed(DATA_DIR), "W-HELD-FULL nothing is damaged: no copy is made or owed").toBe(false);
  await closeAll();
  database();
  expect(termsOf("fixture-kept"), "W-HELD-FULL the next start finished the purge").toEqual([]);
});

function dropPendingGroup(): number {
  const raw = new DatabaseSync(file(), { timeout: 10_000 });
  raw.exec("DROP TABLE memory_recall_view_pending; PRAGMA wal_checkpoint(TRUNCATE)");
  try { return Number(raw.prepare("SELECT epoch FROM memory_recall_epoch WHERE id=1").get()!.epoch); } finally { raw.close(); }
}
const found = (word: string) => {
  const epoch = Number(database().prepare("SELECT epoch FROM memory_recall_epoch WHERE id=1").get()!.epoch);
  const handle = scopeSetHandle({ scopes: ["fixture-scope"], lineage: [], personScopes: new Set<string>(), room: false } as never, epoch) as unknown as RecallViewHandle;
  return JSON.stringify(lexicalViewPage(database(), word, handle, 5)).includes("fixture-secret");
};

it.each([false, true])("W-PENDING-GONE a file without the pending group gets it back, memory stays open and leftover views go (views left=%s)", async left => {
  const said = vi.spyOn(console, "error"), aside = () => said.mock.calls.flat().filter(line => String(line).includes("memory set aside"));
  database().prepare("INSERT INTO memory_scopes VALUES('fixture-scope','bot','fixture-bot','[]',0)").run();
  saved(database(), "fixture-secret", "fixture-scope", "fact", `the ${WORD} locker code`);
  expect(found(WORD), "fixture: the word is found before").toBe(true);
  if (left) await leaveView({ "fixture-secret": [WORD, "locker"] }); else await closeAll();
  const before = dropPendingGroup();
  for (const start of ["first", "second"]) {
    const db = database();
    expect(aside(), `${start} start: memory is on`).toEqual([]);
    expect(found(WORD), `${start} start: the same words are found`).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN (?,?,?,?)").get(...RECALL_PENDING_OBJECTS)!.n).toBe(4);
    expect(Number(db.prepare("SELECT epoch FROM memory_recall_epoch WHERE id=1").get()!.epoch)).toBeGreaterThan(before);
    expect(termsOf("fixture-secret"), `${start} start: no leftover view`).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM memory_recall_views").get()!.n).toBe(0);
    await closeAll();
  }
});

// "zimtquarkel" is a word of a record an older build forgot: it stands in the leftover view only, nowhere else in the file
const GHOST = "zimtquarkel";
const rescueCopies = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`${basename(DATA_DIR)}-rescue-`)).map(name => join(dirname(DATA_DIR), name));
const holdingGhost = (dir: string) => readdirSync(dir).filter(name => name.startsWith("messages.db") && readFileSync(join(dir, name)).includes(GHOST));
/** A leftover view holding the forgotten word, and a table of memory gone, so the migration's check refuses the file. */
async function ghostAndSecondFault(pending: "pending gone" | "pending there", format?: MemoryDowngradeTarget): Promise<void> {
  database();
  if (format) { await closeAll(); const older = new DatabaseSync(file()); try { downgradeMemorySchema(older, format); ensureRecallViewSchema(older, { purge: false }); /* 13: this build's own step back takes the view tables along, a 1.0.22 file has them */ } finally { older.close(); } }
  await leaveView({ "fixture-gone": [GHOST] }); if (pending === "pending gone") dropPendingGroup();
  const raw = new DatabaseSync(file()); raw.exec("DROP TABLE memory_tombstones; PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  expect(readFileSync(file()).includes(GHOST), "fixture: the word is in the file before the start").toBe(true);
}
it("W-RESCUE-WORDS pending group gone, views left and a second fault: the rescue copy holds no word of the views", async () => {
  const said = vi.spyOn(console, "error");
  await ghostAndSecondFault("pending gone");
  const before = new Set(rescueCopies());
  database();
  const made = rescueCopies().filter(dir => !before.has(dir));
  try {
    expect(said.mock.calls.flat().filter(line => String(line).includes("memory set aside")), "fixture: the second fault set memory aside").toHaveLength(1);
    expect(made, "fixture: one rescue copy").toHaveLength(1);
    expect(readdirSync(made[0]!), "fixture: the chats are in the copy").toContain("messages.db");
    expect(holdingGhost(made[0]!), "W-RESCUE-WORDS files of the rescue copy that hold the forgotten word").toEqual([]);
  } finally { await closeAll(); for (const dir of made) removeTempDirSync(dir); }
});

it.each(["pending gone", "pending there"] as const)("W-RESCUE-HELD the file held during the start, views left and a second fault (%s): no rescue copy with the word; the next start makes a clean one", async pending => {
  const said = vi.spyOn(console, "error"), aside = () => said.mock.calls.flat().filter(line => String(line).includes("memory set aside")).length;
  await ghostAndSecondFault(pending);
  const before = new Set(rescueCopies()), made = () => rescueCopies().filter(dir => !before.has(dir));
  try {
    const other = hold();
    try { database(); } finally { other.close(); }
    expect(aside(), "fixture: the second fault set memory aside").toBe(1);
    expect(made().flatMap(holdingGhost), "W-RESCUE-HELD files of a rescue copy that hold the forgotten word").toEqual([]);
    expect(memoryOpenHoldMessage(), "W-RESCUE-HELD the owner reads the true reason").toBe(MEMORY_OPEN_HOLD_MESSAGE_HELD);
    expect(memoryOpenHoldMessage()).not.toMatch(/disk space/);
    await closeAll();
    database();
    expect(aside(), "fixture: memory is set aside again").toBe(2);
    expect(made(), "W-RESCUE-HELD the next start makes the copy").toHaveLength(1);
    expect(readdirSync(made()[0]!), "W-RESCUE-HELD the chats are in it").toContain("messages.db");
    expect(holdingGhost(made()[0]!), "W-RESCUE-HELD the copy of the next start holds no such word").toEqual([]);
    expect(memoryOpenHoldMessage(), "W-RESCUE-HELD the owner reads that the copy is kept").toBe(MEMORY_OPEN_HOLD_MESSAGE);
  } finally { await closeAll(); for (const dir of made()) removeTempDirSync(dir); }
});

it("W-RESCUE-OLD-MARK an older build erased the views, marked it done and was killed before the log was folded: the rescue copy holds no such word", async () => {
  await ghostAndSecondFault("pending there");
  // the erasure as 1.0.26's migration leaves it (dropRecallViewsAtSchema14, done=1), committed in the log only; the files as the kill leaves them
  const older = new DatabaseSync(file()); older.exec("PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
  dropRecallViewsAtSchema14(older); older.exec("COMMIT");
  for (const name of [file(), `${file()}-wal`]) copyFileSync(name, `${name}.kill`);
  older.close();
  for (const name of [file(), `${file()}-wal`]) { copyFileSync(`${name}.kill`, name); rmSync(`${name}.kill`); }
  rmSync(`${file()}-shm`, { force: true });
  expect(readFileSync(file()).includes(GHOST), "fixture: the word is still in the main file").toBe(true);
  const before = new Set(rescueCopies()), made = () => rescueCopies().filter(dir => !before.has(dir));
  try {
    database();
    expect(memoryHoldCode(), "fixture: memory is set aside").toBe(MEMORY_OPEN_HOLD);
    expect(made(), "fixture: one rescue copy").toHaveLength(1);
    expect(holdingGhost(made()[0]!), "W-RESCUE-OLD-MARK files of the rescue copy that hold the forgotten word").toEqual([]);
  } finally { await closeAll(); for (const dir of made()) removeTempDirSync(dir); }
});

it("W-RESCUE-HELD-DAMAGE the file held and the records table gone, views left: memory is set aside, no rescue copy with the word, the copy is owed", async () => {
  database();
  await leaveView({ "fixture-gone": [GHOST] });
  const raw = new DatabaseSync(file()); raw.exec("PRAGMA foreign_keys=OFF; DROP TABLE memory_records; PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  expect(readFileSync(file()).includes(GHOST), "fixture: the word is in the file before the start").toBe(true);
  const before = new Set(rescueCopies()), made = () => rescueCopies().filter(dir => !before.has(dir));
  try {
    const other = hold();
    // a commit the reader does not see: every fold must wait for it
    const late = new DatabaseSync(file(), { timeout: 10_000 }); late.exec("CREATE TABLE fixture_late(x); DROP TABLE fixture_late"); late.close();
    try { database(); } finally { other.close(); }
    expect(memoryHoldCode(), "fixture: memory is set aside").toBe(MEMORY_OPEN_HOLD);
    expect(made().flatMap(holdingGhost), "W-RESCUE-HELD-DAMAGE files of a rescue copy that hold the forgotten word").toEqual([]);
    expect({ owed: rescueCopyOwed(DATA_DIR), line: memoryOpenHoldMessage() }, "W-RESCUE-HELD-DAMAGE owed, and the owner reads why").toEqual({ owed: true, line: MEMORY_OPEN_HOLD_MESSAGE_HELD });
  } finally { await closeAll(); for (const dir of made()) removeTempDirSync(dir); }
});

it.each([[15, "pending there", "free"], [15, "pending gone", "free"], [14, "pending there", "free"], [13, "pending there", "free"], [15, "pending there", "held"], [15, "pending there", "held, disk full once"]] as const)("W-RESCUE-OLDER a file of format %i whose migration fails, views left (%s, file %s): no rescue copy holds the word", async (format, pending, other) => {
  const said = vi.spyOn(console, "error"), aside = () => said.mock.calls.flat().filter(line => String(line).includes("could not open memory")).length;
  await ghostAndSecondFault(pending, format);
  const version = () => { const raw = new DatabaseSync(file(), { readOnly: true }); try { return raw.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()!.v; } finally { raw.close(); } };
  expect(version(), "fixture: the older format").toBe(format);
  const before = new Set(rescueCopies()), made = () => rescueCopies().filter(dir => !before.has(dir));
  let full: { calls: () => number } | null = null;
  try {
    const holder = other !== "free" ? hold() : null;
    if (other === "held, disk full once") { // as W-HELD-FULL: a commit the reader does not see, so no fold passes at once
      const raw = new DatabaseSync(file(), { timeout: 10_000 });
      raw.exec("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1','gate',1,'fixture-kept',1)"); raw.close();
      full = failOnce("PRAGMA wal_checkpoint(TRUNCATE)", 13, "database or disk is full");
    }
    try { database(); } finally { holder?.close(); }
    expect(aside(), "fixture: the failed migration set memory aside").toBe(1);
    expect(version(), "fixture: the migration did not come about").toBe(format);
    expect(made().flatMap(holdingGhost), "W-RESCUE-OLDER files of the rescue copy that hold the forgotten word").toEqual([]);
    if (full) expect(full.calls(), "fixture: the purge met the full disk, then the other program").toBeGreaterThan(1);
    if (holder) {
      expect(made(), "W-RESCUE-OLDER held: no copy in this start").toEqual([]);
      expect(memoryOpenHoldMessage(), "W-RESCUE-OLDER the owner reads the true reason").toBe(full ? MEMORY_OPEN_HOLD_MESSAGE_NO_COPY : MEMORY_OPEN_HOLD_MESSAGE_HELD);
      await closeAll();
      database();
    }
    expect(made(), "W-RESCUE-OLDER the copy is made").toHaveLength(1);
    expect(readdirSync(made()[0]!), "W-RESCUE-OLDER the chats are in it").toContain("messages.db");
    expect(holdingGhost(made()[0]!), "W-RESCUE-OLDER it holds no such word").toEqual([]);
  } finally { await closeAll(); for (const dir of made()) removeTempDirSync(dir); }
});

it("W-PENDING-LOCKED the look for the pending group meets a lock that is gone a moment later: memory stays on, the views go", async () => {
  database(); await leaveView({ "fixture-secret": [WORD] }); dropPendingGroup();
  const said = vi.spyOn(console, "error"), look = failOnce("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_view_pending'", 5, "database is locked");
  database();
  expect(look.calls(), "fixture: the look met the lock").toBeGreaterThan(0);
  expect(said.mock.calls.flat().filter(line => String(line).includes("memory set aside")), "W-PENDING-LOCKED memory is on").toEqual([]);
  expect(termsOf("fixture-secret"), "W-PENDING-LOCKED no leftover view").toEqual([]);
});

// Last in this file: the read-only switch (read-only-state.ts) stays on for the rest of the process.
it("W-PENDING-GONE-READONLY a read-only start on such a file that owes the purge opens without memory and writes nothing", async () => {
  database(); await leaveView({ "fixture-secret": [WORD, "locker"] }); dropPendingGroup();
  setReadOnly({ since: Date.now(), reason: "fixture low disk", freeBytes: 1, needBytes: 2 });
  expect(database().prepare("SELECT count(*) AS n FROM messages").get()).toBeDefined();
  expect({ hold: memoryHoldCode(), said: memoryOpenHoldMessage() }).toEqual({ hold: MEMORY_OPEN_HOLD, said: MEMORY_OPEN_HOLD_MESSAGE_DISK });
  expect(termsOf("fixture-secret").length, "the leftover view is as it was, held with memory").toBeGreaterThan(0);
  const raw = new DatabaseSync(file(), { readOnly: true });
  try { expect(raw.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='memory_recall_view_pending'").get()!.n).toBe(0); } finally { raw.close(); }
});
