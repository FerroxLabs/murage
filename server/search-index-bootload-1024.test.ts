// SPDX-License-Identifier: AGPL-3.0-or-later
// W-SEARCH-REUSE (q1024-bootload, 1.0.24): what a session did to messages.db never makes the next start rebuild the search index.
// Owners: search index source stamp (server/search-index-worker.ts stopClean/valid/anchors) and this witness.
// The index proves a moved schema cookie harmless by row anchors (rowid -> hash of the message key) stored when it was last adopted, at
// the previous start. Rowids are not AUTOINCREMENT: when a session deletes the newest messages, the next messages written take those
// rowids again, the anchors on them name other messages, and the next start reset search.db and re-indexed every message (an
// O(history) write burst at launch). A clean stop now stamps anchors of the rows as they are when it stops, so a later start compares
// against what this session left; a rewrite between stop and start (W-SEARCH-RESTART-GUARD) still resets.
// Real worker, real messages.db, real restart.
import { removeTempDirSync } from "./testing/cleanup.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import * as search from "./testing/search-index-compat.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { dropThreadSearchRows, syncMessageSearchRow } from "./message-search-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";

const cleanup: Array<() => unknown> = [];
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 90_000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timed out: " + what); await pause(20); }
}
afterEach(async () => { await search.stopSearchIndex(); search.searchIndexTestHooks.event = null; for (const f of cleanup.splice(0).reverse()) await f(); });

/** Enough messages that a rebuild is a measurable burst; the anchors are the same 64 rows at any size. */
const N = 20_000;
const indexId = (dir: string) => { const s = search.openSearchIndex(dir); try { return String(s.prepare("SELECT v FROM search_state WHERE k='index_id'").get()?.v); } finally { s.close(); } };
const hits = (db: DatabaseSync, word: string) => search.readMessageSearchCandidates(db, search.trigramQuery(word), N + 100);
async function start(db: DatabaseSync, file: string) {
  const seen = { resets: 0, bytes: 0 };
  search.searchIndexTestHooks.event = e => {
    if (e.type === "reset-ack") seen.resets++;
    if (e.type === "stepped") seen.bytes += Number(e.bytes ?? 0);
  };
  search.startSearchIndex(db, file);
  await until(() => search.messageSearchIndexReady(db), "search ready");
  return seen;
}
/** What every start does to messages.db: drop and remake triggers, no net schema change (moves the cookie). */
function startMigration(db: DatabaseSync) {
  for (let i = 0; i < 4; i++) { db.exec("DROP TRIGGER IF EXISTS fixture_start_trigger"); db.exec("CREATE TRIGGER fixture_start_trigger AFTER UPDATE OF at ON messages BEGIN SELECT 1; END"); }
}

it("W-SEARCH-REUSE: after a session deletes the newest conversation and writes new messages, the next start keeps the index", { timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "murage-search-reuse-")); cleanup.push(() => removeTempDirSync(dir));
  const file = join(dir, "messages.db"), db = new DatabaseSync(file); cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL"); initializeMessageTables(db);
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${N}) INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 'thread-'||(x%200),CAST(x AS TEXT),x,'user','text','canary owner words about the fixture project, message '||x,'{}' FROM n`);
  // the newest conversation: the rows the 16 newest anchors sit on
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20) INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 'thread-latest','latest-'||x,${N}+x,'user','text','canary latest words '||x,'{}' FROM n`);
  await start(db, file);
  await until(() => { const r = hits(db, "canary"); return r.rowids.length === N + 20 && !r.partial; }, "first build complete");
  await search.stopSearchIndex();
  startMigration(db);

  // A session: the index is kept (cookie adopted), the owner deletes the newest conversation, then writes in a new one; its rows take
  // the deleted rowids (no AUTOINCREMENT). The worker indexes all of it during the session; then the app quits cleanly.
  const session = await start(db, file);
  expect(session.resets, "the session's own start keeps the index").toBe(0);
  const built = indexId(dir);
  db.exec("DELETE FROM messages WHERE thread_id='thread-latest'"); dropThreadSearchRows(db, "thread-latest");
  for (let x = 1; x <= 20; x++) {
    const r = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('thread-new',?,?,'user','text','fresh reply words','{}')").run(`new-${x}`, N + 100 + x);
    syncMessageSearchRow(db, Number(r.lastInsertRowid), null);
  }
  await until(() => hits(db, "fresh reply").rowids.length === 20 && hits(db, "latest words").rowids.length === 0, "session indexed");
  await search.stopSearchIndex();

  // The next launch: start-up migrations move the cookie again.
  startMigration(db);
  const next = await start(db, file);
  // the first 20 s of that launch: the bytes the worker wrote to search.db (its WAL appends and their checkpoint copy)
  await pause(20_000);
  console.error(`search-reuse N=${N} nextStart resets=${next.resets} searchBytes20s=${next.bytes}`);
  expect(next.resets, "the next start after that session resets the search index").toBe(0);
  expect(indexId(dir), "same index, not rebuilt").toBe(built);
  const fresh = hits(db, "fresh reply"), gone = hits(db, "latest words");
  expect({ fresh: fresh.rowids.length, partial: fresh.partial, gone: gone.rowids.length }).toEqual({ fresh: 20, partial: false, gone: 0 });
});

it("W-SEARCH-REUSE-GUARD: a rowid rewrite in the session (cookie moved, no step since) is not stamped over at stop; the next start resets", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "murage-search-reuse-guard-")); cleanup.push(() => removeTempDirSync(dir));
  const file = join(dir, "messages.db"), db = new DatabaseSync(file); cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL"); initializeMessageTables(db);
  db.exec("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<300) INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT 't'||(x%5),CAST(x AS TEXT),x,'user','text','canary guard','{}' FROM n");
  await start(db, file);
  await until(() => { const r = hits(db, "canary"); return r.rowids.length === 300 && !r.partial; }, "first build complete");
  await search.stopSearchIndex();
  startMigration(db);
  expect((await start(db, file)).resets, "the session's own start keeps the index").toBe(0);
  // no worker step runs from here to the stop: the stop is the first to see the rewrite
  search.searchIndexTestHooks.halted = true;
  try {
    // a renumbering rewrite with a schema change (both anchored rowids now name each other's message), as a table rebuild does
    db.exec("UPDATE messages SET rowid=-1 WHERE rowid=1; UPDATE messages SET rowid=1 WHERE rowid=300; UPDATE messages SET rowid=300 WHERE rowid=-1");
    startMigration(db);
    await search.stopSearchIndex();
  } finally { search.searchIndexTestHooks.halted = false; }
  const next = await start(db, file);
  expect(next.resets, "the next start resets: the stop did not stamp the rewritten rows as proof").toBe(1);
});

// ASTRA :12514 H2: the same session through the production open and shutdown (database.ts database() -> migrations -> startSearchIndex,
// :568; closeDatabase() -> stopSearchIndex), a fresh connection for every launch and no fixture schema churn: the cookie moves only as
// the production open moves it.
it("W-SEARCH-REUSE-DB: through the production open and shutdown, a session that deletes the newest conversation does not rebuild the index at the next launch", { timeout: 300_000 }, async () => {
  closeDatabase(); await search.stopSearchIndex(); rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
  cleanup.push(async () => { closeDatabase(); await search.stopSearchIndex(); });
  const seen = { resets: 0 };
  search.searchIndexTestHooks.event = e => { if (e.type === "reset-ack") seen.resets++; };
  const launch = async () => { const db = database(); await until(() => search.messageSearchIndexReady(db), "search ready"); return db; };
  const shutdown = async () => { closeDatabase(); expect(await search.stopSearchIndex(), "the search worker stopped").toBe(true); };
  // The owner's history, written before a launch with no index file yet (the first launch builds it whole)
  database(); await shutdown();
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
  raw.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${N}) INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 'thread-'||(x%200),CAST(x AS TEXT),x,'user','text','canary owner words about the fixture project, message '||x,'{}' FROM n`);
  raw.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20) INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 'thread-latest','latest-'||x,${N}+x,'user','text','canary latest words '||x,'{}' FROM n`);
  raw.close();
  for (const name of search.SEARCH_FILES) rmSync(join(DATA_DIR, name), { force: true });
  let db = await launch();
  await until(() => { const r = hits(db, "canary"); return r.rowids.length === N + 20 && !r.partial; }, "first build complete");
  await shutdown();
  seen.resets = 0; // the first launch created the index; only launches after it are counted

  // A session: the owner deletes the newest conversation and writes in a new one (its rows take the deleted rowids); the app quits.
  db = await launch();
  expect(seen.resets, "the session's own launch keeps the index").toBe(0);
  const built = indexId(DATA_DIR);
  db.exec("DELETE FROM messages WHERE thread_id='thread-latest'"); dropThreadSearchRows(db, "thread-latest");
  for (let x = 1; x <= 20; x++) {
    const r = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('thread-new',?,?,'user','text','fresh reply words','{}')").run(`new-${x}`, N + 100 + x);
    syncMessageSearchRow(db, Number(r.lastInsertRowid), null);
  }
  await until(() => hits(db, "fresh reply").rowids.length === 20 && hits(db, "latest words").rowids.length === 0, "session indexed");
  await shutdown();

  // The next launch, through the production open.
  db = await launch();
  await pause(5_000);
  console.error(`search-reuse-db N=${N} resets=${seen.resets}`);
  expect(seen.resets, "the next launch after that session resets the search index").toBe(0);
  expect(indexId(DATA_DIR), "same index, not rebuilt").toBe(built);
  const fresh = hits(db, "fresh reply"), gone = hits(db, "latest words");
  expect({ fresh: fresh.rowids.length, partial: fresh.partial, gone: gone.rowids.length }).toEqual({ fresh: 20, partial: false, gone: 0 });
});
