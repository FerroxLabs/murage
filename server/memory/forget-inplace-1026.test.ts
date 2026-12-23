// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING :43589 (C) / :43600, owner q1026-g04mfix: after an owner Forget, with the deletion scrub's FTS5 'merge' never run, are the
// forgotten words already gone from the raw lexical tables on disk (N=10, N=1000, and after a restart)? The Forget enters the index the
// way the helper writes it (worker.ts applyBatch, deleted rows); the scrub is skipped by never stepping maintenance. The answer decides
// only whether the full merge is erasure or space reclaim; this file changes no product code. Fixture words only.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import type { MemoryIndex } from "./index.ts";
import { closeSealed, openTestIndex, put } from "./testing/open-index.ts";

/** Every forgotten word ends in TAIL. Its first three letters differ per record, so FTS5's prefix compression can never fold TAIL into a
 * shared prefix: a stored copy of any forgotten word leaves TAIL in the raw bytes. */
const TAIL = "qzxforgottenmark";
const FILLER = 2048;
const indexFile = () => join(DATA_DIR, "memory-index.db");
const word = (n: number) => [2, 1, 0].map(p => String.fromCharCode(97 + Math.floor(n / 26 ** p) % 26)).join("") + TAIL;
let index: MemoryIndex | null = null;

beforeEach(() => { removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { if (index) await closeSealed(index).catch(() => {}); index = null; });

function meta(key: string): string | undefined {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  try { const row = db.prepare("SELECT value FROM index_meta WHERE key=?").get(key); return row ? String(row.value) : undefined; }
  finally { db.close(); }
}
/** Rows of every lexical table (FTS5 shadow tables included: content, data, idx, docsize, keys) holding TAIL in any column, read raw. */
function lexicalRows(): string[] {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  const tail = Buffer.from(TAIL);
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'lexical%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
    expect(tables).toContain("lexical_data");
    const found: string[] = [];
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>) {
        for (const [column, value] of Object.entries(row)) {
          const bytes = value instanceof Uint8Array ? Buffer.from(value) : typeof value === "string" ? Buffer.from(value) : null;
          if (bytes?.includes(tail)) found.push(`${table}.${column}`);
        }
      }
    }
    return found;
  } finally { db.close(); }
}
/** Pages of the sealed main file holding TAIL, by owner (dbstat; "free" for freelist pages), and any WAL or SHM copy. */
function filePages(): string[] {
  const logs = [`${indexFile()}-wal`, `${indexFile()}-shm`].filter(f => existsSync(f) && readFileSync(f).includes(Buffer.from(TAIL)));
  const bytes = readFileSync(indexFile()), pages = new Set<number>();
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  try {
    const size = Number(db.prepare("PRAGMA page_size").get()!.page_size);
    for (let at = bytes.indexOf(TAIL); at >= 0; at = bytes.indexOf(TAIL, at + 1)) pages.add(Math.floor(at / size) + 1);
    return [...logs, ...[...pages].map(p => `${String(db.prepare("SELECT name FROM dbstat WHERE pageno=?").get(p)?.name ?? "free")}:${p}`)];
  } finally { db.close(); }
}
/** The scrub never ran: its debt is still the untouched 'merge' and no merge was ever started. */
function scrubSkipped(): void {
  expect(meta("delete_scrub_owed")).toBe("merge");
  expect(meta("delete_scrub_merge")).toBeUndefined();
  expect(meta("delete_scrub_merges")).toBeUndefined();
}
/** The helper's Forget write (worker.ts applyBatch): batches of 16 deleted rows. Never retried through a worker tick, which could step the scrub. */
async function forget(ids: readonly string[]): Promise<void> {
  for (let at = 0; at < ids.length; at += 16) {
    const r = await index!.applyBatch(ids.slice(at, at + 16).map(id => ({ id, version: 1, scopeId: "forget-fixture", text: "", deleted: true })));
    expect(r.status, JSON.stringify(r)).toBe("done");
  }
}

it.each([
  { n: 10, midMerge: false }, { n: 1000, midMerge: false },
  // The stepped maintenance's own incremental merge left part way (index.ts rolledWrite: a negative step opens it), so the Forget meets
  // segments that are being read into a new one.
  { n: 1000, midMerge: true },
])("an owner Forget of $n records (merge part way: $midMerge) leaves no forgotten word in the raw lexical tables before any scrub merge, live and after a restart", async ({ n, midMerge }) => {
  // An installed index: filler, then the records to forget, sealed and reopened like a restarted app.
  index = await openTestIndex(indexFile());
  for (let at = 0; at < FILLER; at += 16) {
    await put(index, Array.from({ length: 16 }, (_, k) => ({ id: `filler-${at + k}`, version: 1, scopeId: "forget-fixture", deleted: false,
      text: Array.from({ length: 24 }, (_, w) => `fillerterm${at + k}part${w}`).join(" ") })));
  }
  const ids = Array.from({ length: n }, (_, k) => `forget-${String(k).padStart(4, "0")}`);
  for (let at = 0; at < n; at += 16) await put(index, ids.slice(at, at + 16).map((id, k) => ({ id, version: 1, scopeId: "forget-fixture", deleted: false, text: `${word(at + k)} fixture note` })));
  await closeSealed(index);
  if (midMerge) {
    const db = new DatabaseSync(indexFile());
    try {
      const segments = () => Number(db.prepare("SELECT count(DISTINCT segid) AS n FROM lexical_idx").get()!.n);
      const before = segments();
      // The pragmas every index write runs under (index-wal.ts:866, checked per txn at :438).
      db.exec("PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; INSERT INTO lexical(lexical,rank) VALUES('merge',-2)");
      expect(segments()).toBeGreaterThan(1);
      expect(before).toBeGreaterThan(2);
    } finally { db.close(); }
  }
  index = await openTestIndex(indexFile());
  // Control: the method sees the words while they are held.
  expect(lexicalRows().length).toBeGreaterThan(0);
  expect(filePages().length).toBeGreaterThan(0);

  await forget(ids);
  scrubSkipped();
  // Live: the committed lexical tables (WAL included) hold no forgotten word.
  expect(lexicalRows()).toEqual([]);

  // Restart without the scrub: seal and close as the helper exits, reopen; the debt is still the untouched merge.
  await closeSealed(index);
  index = null;
  scrubSkipped();
  const sealed = filePages();
  index = await openTestIndex(indexFile());
  scrubSkipped();
  expect(lexicalRows()).toEqual([]);
  // On disk after the seal: no page of the main file (any table, or free) and no log copy holds a forgotten word.
  expect(sealed).toEqual([]);
}, 600_000);
