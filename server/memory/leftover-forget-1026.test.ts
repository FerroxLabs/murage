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
//   W-LOOK-LOCKED      a lock met by the open's first look at the views, gone a moment later: the purge still runs
//   W-HELD-FULL        a full disk met during the wait still ends the start (r264 (iv)), also when a later try only met the other program
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { DiskFloorRefusal } from "../db-busy.ts";
import { setReadOnly } from "../read-only-state.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { forgetWordsNow } from "./forget-words.ts";
import { forgetMemory } from "./forget.ts";
import { scopeSetHandle } from "./oneindex.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { lexicalViewPage } from "./recall-view-index.ts";
import type { RecallViewHandle } from "./recall-view.ts";
import { RECALL_PENDING_OBJECTS, setRecallCopyWaitForTest, setRecallPurgeChunkRowsForTest } from "./recall-view-schema.ts";
import { setMemoryMode } from "./repository.ts";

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

it("W-HELD-FULL a full disk met by the first try, the file held at the last one: the start still ends, and the next one finishes the purge", async () => {
  database();
  await leaveView({ "fixture-kept": ["garden"] });
  const other = hold();
  // a commit the reader does not see yet: every fold must wait for that reader, the first one too (an empty log would pass at once)
  const raw = new DatabaseSync(file(), { timeout: 10_000 });
  raw.exec("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1','gate',1,'fixture-kept',1)"); raw.close();
  const fold = failOnce("PRAGMA wal_checkpoint(TRUNCATE)", 13, "database or disk is full");
  const end = (): { code?: string; cause?: { errcode?: number } } | null => { try { database(); return null; } catch (error) { return error as { code?: string; cause?: { errcode?: number } }; } finally { other.close(); } };
  const ended = end();
  expect({ code: ended?.code, disk: ended?.cause?.errcode, triedAgain: fold.calls() > 1 }, "W-HELD-FULL the start tried again, met the other program, and ended on the full disk").toEqual({ code: "WAL_CHECKPOINT_INCOMPLETE", disk: 13, triedAgain: true });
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

// Last in this file: the read-only switch (read-only-state.ts) stays on for the rest of the process.
it("W-PENDING-GONE-READONLY a read-only start on such a file that owes the purge ends as before (start-migration) and writes nothing", async () => {
  database(); await leaveView({ "fixture-secret": [WORD, "locker"] }); dropPendingGroup();
  setReadOnly({ since: Date.now(), reason: "fixture low disk", freeBytes: 1, needBytes: 2 });
  const outcome = (() => { try { database(); return "served"; } catch (error) { return error instanceof DiskFloorRefusal ? `refused ${(error as { op?: string }).op}` : `error ${String(error)}`; } })();
  expect(outcome).toBe("refused start-migration");
  const raw = new DatabaseSync(file(), { readOnly: true });
  try { expect(raw.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='memory_recall_view_pending'").get()!.n).toBe(0); } finally { raw.close(); }
});
