// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-FORGETPRICE-1026 (ledger M11, MAIN-RULING :20081 (b)): the delete-scrub stopped with work owed on the seandb-1209 copy at
// index-wal.ts:520 rise_over_reserve, kind group (q1026-revokestorm-r6/ev/m11-1209.txt). FTS5 secure-delete erases a removed record's words
// in place, one leaf per distinct word, in every word table that holds a copy; a group's reserve priced that for posting_fts only, so a
// batch that forgot one long record rose past its reserve and the writer stopped for good (-walstop), the forgotten words never scrubbed.
// Entry point: the helper's batch (MemoryIndex.applyBatch via put, index.ts writeGroup) on a file where each word's list fills its own leaf.
import { closeSealed, openTestIndex, put, workerTick } from "./testing/open-index.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import type { IndexWalWriter } from "./index-wal.ts";

const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
beforeEach(() => { closeMemoryIndexReader(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { closeMemoryIndexReader(); });

const WORDS = Array.from({ length: 1200 }, (_, n) => `fw${n.toString(36)}q${(n * 7919 % 1200).toString(36)}`);
const meta = (key: string): string | undefined => {
  const db = new DatabaseSync(INDEX_PATH(), { readOnly: true });
  try { const row = db.prepare("SELECT value FROM index_meta WHERE key=?").get(key); return row ? String(row.value) : undefined; } finally { db.close(); }
};

const matches = (word: string): number => { const db = new DatabaseSync(INDEX_PATH(), { readOnly: true }); try { return Number(db.prepare("SELECT count(*) AS n FROM lexical WHERE lexical MATCH ?").get(word)!.n); } finally { db.close(); } };

it("W-FORGETPRICE-1026: forgetting a long record whose words each fill a leaf stays inside its group's reserve (no walstop)", { timeout: 600_000 }, async () => {
  let index = await openTestIndex(INDEX_PATH());
  // 3,000 records that each hold every word: each word's list is ~3,000 entries (over 4 KiB), a leaf or more of its own in every word table
  for (let from = 0; from < 3000; from += 100) {
    await put(index, Array.from({ length: 100 }, (_, n) => ({ id: `r-${String(from + n).padStart(5, "0")}`, version: 1, scopeId: "s", text: `${WORDS.join(" ")} row${from + n}`, deleted: false })));
  }
  expect(index.writerStopped(), "fixture: the load stays inside its reserves").toBe(false);
  // as a store's index after its catch-up merges: one large segment per word table, so each word's list in it spans leaves of its own
  await closeSealed(index);
  closeMemoryIndexReader();
  const raw = new DatabaseSync(INDEX_PATH());
  for (const table of ["lexical", "posting_words"]) raw.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`);
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  index = await openTestIndex(INDEX_PATH());
  for (let n = 0; n < 5; n++) await workerTick(index);
  const sizes = (() => { const db = new DatabaseSync(INDEX_PATH(), { readOnly: true }); try { return { entries: Number(db.prepare("SELECT count(*) AS n FROM entries").get()!.n), lexical: Number(db.prepare("SELECT sum(length(block)) AS n FROM lexical_data").get()!.n), postings: Number(db.prepare("SELECT sum(length(block)) AS n FROM posting_words_data").get()!.n) }; } finally { db.close(); } })();
  expect(sizes.entries, "fixture: every record is indexed").toBe(3000);
  expect(matches("row1500"), "fixture: the record to forget is findable by its own word").toBe(1);
  const writer = (index as unknown as { writer: IndexWalWriter }).writer;
  const overReserve = writer.counters.over_reserve;
  const forgot = await put(index, [{ id: "r-01500", version: 1, scopeId: "s", text: `${WORDS.join(" ")} row1500`, deleted: true }]).then(() => "done", (error: unknown) => String(error));
  expect(writer.counters.over_reserve, "the Forget batch remains within its WAL reserve").toBe(overReserve);
  for (let n = 0; n < 5; n++) await workerTick(index);
  console.log(`FORGETPRICE ${JSON.stringify({ ...sizes, stop: meta("wal_over_stop") ?? null })}`);
  expect(meta("wal_over_stop"), "the Forget's batch stopped the writer").toBeUndefined();
  expect(forgot, "the Forget's batch committed").toBe("done");
  expect(index.writerStopped()).toBe(false);
  // the M11 bar: the scrub runs to the end (worker.ts: scrubDeleted() true -> scrub-done), owed reaches 0, and no step stops the writer
  let done = false, steps = 0;
  for (; steps < 20_000 && !done && !index.writerStopped(); steps++) { done = await index.scrubDeleted(); if (!done) await workerTick(index); }
  console.log(`FORGETPRICE-SCRUB ${JSON.stringify({ steps, done, stop: meta("wal_over_stop") ?? null })}`);
  expect(meta("wal_over_stop"), "a scrub step stopped the writer").toBeUndefined();
  expect(done, "the Forget's scrub reports done").toBe(true);
  expect(meta("delete_scrub_owed"), "nothing left owed").toBeUndefined();
  // 1.0.26 tip: lexical erases in place (fts-delete.ts secure-delete), so the scrub ends with nothing owed and no merge marker; the
  // forgotten record's own word is the outcome to check (row1500 is in no other record)
  expect(matches("row1500"), "the forgotten record's words are gone from the word table").toBe(0);
  await closeSealed(index);
});
