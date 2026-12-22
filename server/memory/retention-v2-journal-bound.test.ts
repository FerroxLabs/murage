// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: lane I (migration runner) and q1025-del-recallview (view retirement).
// MAIN :25310 and bd84cb51eb replace the M3 held-build and no-build cells with the retirement and disk bounds of W-UPGRADE-CHUNK.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { openSqlite } from "../sqlite-open.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { RECALL_DERIVED_TABLES, onRecallPurgeChunkForTest, setRecallPurgeChunkRowsForTest } from "./recall-view-schema.ts";

const CHUNK_BYTES = 64 * 1024, CHUNK_ROWS = 200; // 200 rows of at most 320 term bytes each stay within CHUNK_BYTES
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => {
  onRecallPurgeChunkForTest();
  setRecallPurgeChunkRowsForTest();
  closeDatabase();
});

it.each([
  ["building", 10], ["building", 1000],
  ["ready", 10], ["ready", 1000],
] as const)("the first writable open retires the old %s view with %i terms within the disk bound", (state, size) => {
  const db = database();
  const word = "fixtureviewterm";
  db.exec("BEGIN");
  db.prepare("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture','g1',0,0,'building',0,'fixture',0,0)").run();
  const insert = db.prepare("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture','g1',?,?,'fixture-record',1)");
  for (let i = 0; i < size; i++) insert.run(`${word.repeat(8)}${i}`, i);
  db.prepare("UPDATE memory_recall_views SET state=? WHERE view_id='fixture'").run(state);
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('recall_views_1022',1,0,0)").run();
  db.exec("COMMIT");
  expect(db.prepare("SELECT count(*) AS n FROM memory_recall_view_terms").get()?.n).toBe(size);
  closeDatabase();

  const file = join(DATA_DIR, "messages.db");
  const files = [file, `${file}-wal`];
  const hasWord = () => files.some(path => existsSync(path) && readFileSync(path).includes(word));
  expect(hasWord()).toBe(true);
  // Only intermediate commits notify the observer. The drop deletes all remaining term bytes.
  const remainingBytes = () => {
    const reader = openSqlite(file, { readOnly: true });
    try {
      return Number(reader.prepare(`SELECT total(length(CAST(view_id AS BLOB))+length(CAST(generation AS BLOB))+
        length(CAST(term AS BLOB))+length(CAST(record_id AS BLOB))+16) AS bytes FROM memory_recall_view_terms`).get()!.bytes);
    } finally { reader.close(); }
  };
  let finalBytes = remainingBytes();
  const chunks: number[] = [];
  // DESIGN-M300-FIRSTOPEN-WAL-1026 D-A2: the open's purge is cut by rows (CHUNK_ROWS here); a chunk's term bytes are what it deleted
  setRecallPurgeChunkRowsForTest(CHUNK_ROWS);
  onRecallPurgeChunkForTest(() => {
    const left = remainingBytes();
    chunks.push(finalBytes - left);
    finalBytes = remainingBytes();
  });
  const reopened = database();
  expect(RECALL_DERIVED_TABLES.map(table => reopened.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)).toEqual(RECALL_DERIVED_TABLES.map(() => 0));
  expect(reopened.prepare("SELECT bytes FROM memory_recall_storage WHERE id=1").get()?.bytes).toBe(0);
  expect(reopened.prepare("SELECT done,skipped FROM transcript_index_state WHERE name='recall_views_1022'").get()).toEqual({ done: 1, skipped: 1 });
  if (size === 1000) expect(chunks.length).toBeGreaterThan(0);
  for (const bytes of chunks) expect(bytes).toBeLessThanOrEqual(CHUNK_BYTES);
  expect(finalBytes).toBeLessThanOrEqual(CHUNK_BYTES);
  closeDatabase();
  expect(hasWord()).toBe(false);
});
