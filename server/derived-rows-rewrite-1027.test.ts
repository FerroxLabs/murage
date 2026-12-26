// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The line and turn indexes name messages by their row number (branch-index.ts). What a rewrite of the file does to those numbers, and what is
// proven afterwards: every line of every chat, not a sample; and a proof that did not come about (an error, a stop) is never taken as good.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";

const { DATA_DIR } = await import("./config.ts");
const { closeDatabase, database } = await import("./database.ts");
const { appendMessage, newestLines } = await import("./message-db.ts");
const { prepareThreadSync } = await import("./branch-store.ts");
const { dropThread, LINE_TEXT } = await import("./branch-index.ts");
const { lineageBackfillSlice, lineageCertProgress, resetLineageBackfillForTest, setLineageSeedCommitForTest } = await import("./memory/lineage-backfill.ts");
const { buildLegacyHistory, markUpgraded } = await import("./memory/testing/legacy-history-fixture.ts");
const { reclaimRootSetsWhenIdle, setReadTimeJudgeRetired } = await import("./memory/root-set-reclaim.ts");
const { clearFreedPages } = await import("./memory/root-set-compaction.ts");

let seeds = 0;
setLineageSeedCommitForTest(() => ++seeds);
beforeEach(() => { closeDatabase(); resetLineageBackfillForTest(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); seeds = 0; });
afterEach(() => { vi.restoreAllMocks(); setReadTimeJudgeRetired(false); });
const gate = { ownerIdleMs: () => 60 * 60_000, liveTurn: () => false, typingHeld: () => false, routineDueWithin: () => false, healthAnswered: () => true, integrityPending: () => false, revocationWaiting: () => false };

/** A file whose space hand-back is due and ends in the one rewrite, with `chats` whose lines are stored in turns. */
function owing(chats: readonly string[], lines: number): DatabaseSync {
  const db = database();
  buildLegacyHistory(db, { seed: 61, threads: 4, lines: 40 }); markUpgraded(db);
  let t = 0, guard = 0;
  while (lineageCertProgress(db).phase !== "u1m" && lineageBackfillSlice(db, { budgetMs: 2, now: () => (t += 1) }).more) if (++guard > 100_000) throw new Error("no end");
  setReadTimeJudgeRetired(true);
  db.exec("PRAGMA auto_vacuum=NONE; VACUUM");
  for (let n = 1; n <= lines; n++) for (const chat of chats) appendMessage(chat, { id: `${chat}-${n}`, parentId: n > 1 ? `${chat}-${n - 1}` : null, at: n, role: "user", kind: "text", text: `words of ${chat} ${n}` } as never);
  for (const chat of chats) prepareThreadSync(chat);
  return db;
}
const numbers = (db: DatabaseSync) => db.prepare("SELECT rowid AS r,thread_id,id FROM messages ORDER BY rowid").all().map(row => `${row.r} ${row.thread_id} ${row.id}`);
const wrong = (db: DatabaseSync) => Number(db.prepare("SELECT COUNT(*) AS n FROM line l JOIN thread_key k ON k.key=l.key LEFT JOIN messages m ON m.rowid=l.mrow WHERE m.thread_id IS NOT k.thread_id").get()!.n);
const prepared = (db: DatabaseSync) => Number(db.prepare("SELECT COUNT(*) AS n FROM thread_key WHERE state=2").get()!.n);
const marks = (db: DatabaseSync) => Number(db.prepare("SELECT COUNT(*) AS n FROM transcript_index_state WHERE name='derived_rows_unproven'").get()!.n);
/** The oldest line of the two chats have changed places; every newer one stays. */
function swapOldest(db: DatabaseSync): void {
  const at = (chat: string) => Number(db.prepare("SELECT min(rowid) AS r FROM messages WHERE thread_id=?").get(chat)!.r), here = at("here"), there = at("there");
  const move = db.prepare("UPDATE messages SET rowid=? WHERE rowid=?"); move.run(1_000_000, here); move.run(here, there); move.run(there, 1_000_000);
  expect(wrong(db), "setup: two old lines name the other chat's").toBe(2);
}
const rewrite = async (db: DatabaseSync) => {
  expect(await reclaimRootSetsWhenIdle(db, gate, { freeDiskBytes: () => null })).toBe("done");
  expect(Number(db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum), "setup: the file was rewritten").toBe(2);
};

it("our own rewrites keep the number of every message: gaps, a deleted end and rows stored in turns included", async () => {
  const db = owing(["here", "there", "third"], 400);
  dropThread(db, "third"); db.exec("DELETE FROM messages WHERE thread_id='third'"); // every third number, and the last one, is free now
  const before = numbers(db);
  const kept = prepared(db); expect(kept, "setup").toBeGreaterThan(1);
  expect(Number(before.at(-1)!.split(" ")[0]), "setup: there are gaps").toBeGreaterThan(before.length);
  await rewrite(db); // the hand-back's rewrite, in its worker
  expect(numbers(db)).toEqual(before);
  // the forget's one rewrite, in the other worker
  db.exec("DELETE FROM transcript_index_state WHERE name IN (SELECT name FROM transcript_index_state WHERE name LIKE '%vacuum%')");
  expect(await clearFreedPages(db, { freeDiskBytes: () => Number.MAX_SAFE_INTEGER })).toBe(true);
  expect(numbers(db)).toEqual(before);
  // proven, so nothing is filled again and no mark is left
  expect({ prepared: prepared(db), marks: marks(db) }).toEqual({ prepared: kept, marks: 0 });
  // the copy backups, restores and the pre-update snapshot are made with
  const copy = join(DATA_DIR, "copy.db"); db.prepare("VACUUM INTO ?").run(copy);
  const other = new DatabaseSync(copy); try { expect(numbers(other)).toEqual(before); } finally { other.close(); }
}, 120_000);

it("one old line of a chat that names another chat's is found after a rewrite, though every newest line is right", async () => {
  const db = owing(["here", "there"], 12); swapOldest(db);
  await rewrite(db);
  expect(wrong(db)).toBe(0);
  prepareThreadSync("here");
  expect(newestLines("here", LINE_TEXT, 50).map(line => line.message.text).filter(text => !text!.startsWith("words of here "))).toEqual([]);
}, 120_000);

it("the same after the forget's rewrite", async () => {
  const db = owing(["here", "there"], 12); swapOldest(db);
  db.exec("DELETE FROM transcript_index_state WHERE name LIKE '%vacuum%'");
  expect(await clearFreedPages(db, { freeDiskBytes: () => Number.MAX_SAFE_INTEGER })).toBe(true);
  expect(wrong(db)).toBe(0);
}, 120_000);

it("a check that fails is not a check that passed: the next start fills the index again", async () => {
  const db = owing(["here", "there"], 12); swapOldest(db);
  const prepare = db.prepare.bind(db); let failed = 0;
  vi.spyOn(db, "prepare").mockImplementation(sql => { if (/FROM (transcript_index_state|thread_key)/.test(sql)) { failed++; throw new Error("disk I/O error"); } return prepare(sql); });
  await reclaimRootSetsWhenIdle(db, gate, { freeDiskBytes: () => null });
  expect(failed, "setup: the check met the error").toBeGreaterThan(0);
  vi.restoreAllMocks(); closeDatabase();
  expect(wrong(database())).toBe(0);
}, 120_000);
