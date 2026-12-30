// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 S1 del-recallview (BUILD-PLAN-1025 section 3; DESIGN-WRITESTORM section 1 and plan B). Owners: this witness file and the deletion it
// guards = q1025-del-recallview (fix/1025-del-recallview); the plan = q1025-plan; rulings = MAIN.
// The per-thread recall view had no production reader since 1.0.23 (every turn reads through a computed scope set) and was the biggest
// writer on an owner's machine: every new thread re-copied the bot's whole word index. 1.0.25 deletes the build, the applier and the
// reclaimer. The schema objects stay (MEMORY_SCHEMA_VERSION 14), empty.
// Counted unit: rows in the nine view tables and the storage meter after each trigger, read on a SECOND connection, plus the bytes the
// whole database wrote for the trigger (WAL growth with the automatic checkpoint held + main file growth after a checkpoint): at N=1000
// within 64 KiB of N=10, so a copy moved to another table cannot pass. Each row enters through the production entry point named on it.
// On the base sha (01a40ecea3) the same calls run the build: the rows are RED at their own "0 rows" assertion.
// W-UPGRADE*: a schema-14 file a 1.0.23/1.0.24 new install left with ready, marked views (the state the 1.0.22 drop keeps: upgrade mark
// written, every view noted as built by that release). The first writable open here must leave 0 view rows, meter 0, mark skipped=1, and
// no copy of a word that stood only in the view term pages (secure purge). The view rows are written by SQL in the exact shape that
// release wrote them (its build code is deleted here); the trigger under test is the production open (database()).
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { OWNER } from "../human-principals.ts";
import { Store } from "../store.ts";
import { DEFAULT_BUSY_MS } from "../db-busy.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited, type Run } from "../testing/strict-fs.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { computeRecallScopes, scopeSetHandle } from "./oneindex.ts";
import { ensureScope } from "./policy.ts";
import { startRecallBearing } from "./recall-bearing.ts";
import { lexicalViewPage } from "./recall-view-index.ts";
import * as views from "./recall-view.ts";
import * as viewSchema from "./recall-view-schema.ts";
import { drainWakesNow } from "./wake.ts";

const VIEW_TABLES = ["memory_recall_views", "memory_recall_contexts", "memory_recall_view_scopes", "memory_recall_view_records", "memory_recall_view_terms",
  "memory_recall_view_pending", "memory_recall_view_jobs", "memory_recall_contains", "memory_recall_thread_readers"] as const;
const KiB = 1024;
// present on the base sha only (the build, its idle wait and its timers): absent after the deletion
const legacy = views as unknown as { stopRecallViewMaintenance?: () => void; waitForRecallConstructionIdleForTest?: (store: Store) => Promise<void> };
const stopLegacy = () => legacy.stopRecallViewMaintenance?.();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// A connection of the test's own waits for a lock the way the app's connections do (database.ts busy_timeout): a closing connection holds the
// file for a moment, and with no wait that moment reads as "database is locked".
const WAIT = { timeout: DEFAULT_BUSY_MS };

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { stopLegacy(); closeDatabase(); });

const mainFile = () => String((database().prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(row => row.name === "main")!.file);
/** The nine tables and the storage meter, read on a second connection (what is committed in the file). */
function viewState(file: string): { rows: Record<string, number>; bytes: number } {
  const other = new DatabaseSync(file, { readOnly: true, ...WAIT });
  try {
    const rows: Record<string, number> = {};
    for (const table of VIEW_TABLES) rows[table] = Number((other.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    const bytes = Number((other.prepare("SELECT bytes FROM memory_recall_storage WHERE id=1").get() as { bytes?: number } | undefined)?.bytes ?? 0);
    return { rows, bytes };
  } finally { other.close(); }
}
/** Lets whatever the trigger queued run: the wake bus drained, the base build queue idle, then a quiet stretch, twice. */
async function settle(store: Store, ms = 1500): Promise<void> {
  for (let pass = 0; pass < 2; pass++) {
    drainWakesNow();
    try { await legacy.waitForRecallConstructionIdleForTest?.(store); } catch { /* base: a build still running; the rows it wrote count */ }
    await sleep(ms);
  }
}
/** Waits until the file is quiet (two 400 ms windows with no WAL growth, at most 60 s): the history the fixture seeded is then indexed by
 *  the shared word index before a trigger is measured, so that one-time catch-up is never charged to the trigger. */
async function quiet(): Promise<void> {
  const db = database(), file = mainFile(), wal = () => { try { return statSync(`${file}-wal`).size; } catch { return 0; } };
  for (let calm = 0, until = Date.now() + 60_000; calm < 2 && Date.now() < until;) {
    drainWakesNow(); db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = wal(); await sleep(400); drainWakesNow();
    calm = wal() === before ? calm + 1 : 0;
  }
}
/** Bytes the whole database wrote while `trigger` ran. */
async function bytesWritten(trigger: () => Promise<void>): Promise<number> {
  const db = database(), file = mainFile(), wal = () => { try { return statSync(`${file}-wal`).size; } catch { return 0; } };
  const auto = Number((db.prepare("PRAGMA wal_autocheckpoint").get() as { wal_autocheckpoint: number }).wal_autocheckpoint);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.exec("PRAGMA wal_autocheckpoint=0");
  const main0 = statSync(file).size;
  let walGrowth = 0;
  try { await trigger(); } finally {
    walGrowth = wal();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.exec(`PRAGMA wal_autocheckpoint=${auto}`);
  }
  return walGrowth + Math.max(0, statSync(file).size - main0);
}

/** Closed for a second connection: closeDatabase only starts the checkpoint worker's stop, and its last close still holds the file's lock. */
async function closed(): Promise<void> { stopLegacy(); closeDatabase(); expect(await stopWalMaintenance()).toBe(true); }
function newStore(): Store { return new Store(() => ({ instanceId: "fixture", model: "model" })); }
/** A new-install file: one bot, `threads` threads, `size` history records in a scope every thread reads. */
async function newInstall(size: number, threads = 2): Promise<{ store: Store; scope: string }> {
  const store = newStore();
  store.createBot({ name: "Reader" }, { seedMessages: false });
  store.finishSharingBoot();
  const bot = store.bots[0].id;
  for (let n = 1; n < threads; n++) store.createTask(bot, `fixture thread ${n}`, false);
  const db = database(), binding = (thread: string) => ({ botId: bot, threadId: thread, notOwnerAudience: false, humanPrincipal: OWNER });
  const sets = [store.bots[0].threadId, ...(store.bots[0].tasks ?? []).map(task => task.threadId)].map(thread => computeRecallScopes(db, binding(thread), store).scopes);
  const scope = sets[0].find(candidate => sets.every(set => set.includes(candidate)))!;
  expect(scope, "fixture: a scope every thread reads").toBeTruthy();
  seed(db, scope, size);
  await settle(store, 500);
  await quiet();
  return { store, scope };
}
function seed(db: DatabaseSync, scope: string, size: number): void {
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES(?,1,?,'constraint',?,'owner-statement','active',0,1,NULL,NULL,1)");
  db.exec("BEGIN");
  for (let n = 0; n < size; n++) record.run(`fixture-history-${n}`, scope, `history entry ${n} alpha beta gamma delta word${n}`);
  db.exec("COMMIT");
}
function expectNoViews(file: string, what: string): void {
  const state = viewState(file);
  expect({ what, rows: state.rows, bytes: state.bytes }).toEqual({ what, rows: Object.fromEntries(VIEW_TABLES.map(table => [table, 0])), bytes: 0 });
}
/** One trigger at N=10 and N=1000 on a fresh file each: no view row after each, and the extra bytes at N=1000 within 64 KiB. */
async function bothSizes(what: string, prepare: (size: number) => Promise<Store>, trigger: (store: Store) => Promise<void> | void, rows = true): Promise<void> {
  const written: number[] = [];
  for (const size of [10, 1000]) {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    const store = await prepare(size);
    written.push(await bytesWritten(async () => { await trigger(store); await settle(store); }));
    if (rows) expectNoViews(mainFile(), `${what} N=${size}`);
    stopLegacy(); closeDatabase();
  }
  expect({ what, extraBytesAtN1000: written[1] - written[0] <= 64 * KiB ? "within 64 KiB" : written }).toEqual({ what, extraBytesAtN1000: "within 64 KiB" });
}

describe("1.0.25 the per-thread recall view is deleted: no trigger writes a view row", () => {
  it("W-NEWTHREAD new task thread: Store.createTask (store.ts saveBots -> roster save) on a new install, N=10 and N=1000", async () => {
    await bothSizes("W-NEWTHREAD", async size => (await newInstall(size)).store, store => { store.createTask(store.bots[0].id, "new work", true); });
  }, 300_000);

  it("W-SCALE bytes the whole database writes for one new task thread (Store.createTask) at N=1000 are within 64 KiB of N=10", async () => {
    await bothSizes("W-SCALE", async size => (await newInstall(size)).store, store => { store.createTask(store.bots[0].id, "new work", true); }, false);
  }, 300_000);

  it("W-RESTART restart: close, then a new Store + finishSharingBoot (store.ts startup sweep) on a file with history and no views", async () => {
    await bothSizes("W-RESTART", async size => {
      await newInstall(size, 3);
      for (const table of VIEW_TABLES) database().exec(`DELETE FROM ${table}`);
      database().exec("UPDATE memory_recall_storage SET bytes=0 WHERE id=1");
      stopLegacy(); closeDatabase();
      database();
      return newStore();
    }, store => { store.finishSharingBoot(); });
  }, 300_000);

  it("W-ROOM room and room task added after start: Store.createGroup + createGroupTask (saveGroups)", async () => {
    await bothSizes("W-ROOM", async size => (await newInstall(size)).store, store => {
      const member = store.createBot({ name: "Member" }, { seedMessages: false })!;
      const room = store.createGroup("Fixture Room", [store.bots[0].id, member.id], false, "Fixture");
      store.createGroupTask(room.id, "room work", false);
    });
  }, 300_000);

  it("G-RECALL (guard) a turn's scope set on the NEW thread finds the oldest, a middle and the newest record by word with no view", async () => {
    const { store } = await newInstall(1000);
    // The shared scope may be the previous active task. Load its history as server startup does.
    await startRecallBearing(database(), store);
    const thread = store.createTask(store.bots[0].id, "recall here", true)!.threadId;
    await settle(store);
    const db = database(), set = computeRecallScopes(db, { botId: store.bots[0].id, threadId: thread, notOwnerAudience: false, humanPrincipal: OWNER }, store);
    const handle = scopeSetHandle(set, views.recallAuthorityEpoch(db)) as unknown as views.RecallViewHandle;
    for (const n of [0, 500, 999]) expect(JSON.stringify(lexicalViewPage(db, `word${n}`, handle, 5)), `word${n}`).toContain(`"fixture-history-${n}"`);
  }, 300_000);

  it("G-DELETE a task-only word disappears from another task's search after delete", async () => {
    const { store } = await newInstall(0);
    const db = database(), botId = store.bots[0].id;
    const source = store.createTask(botId, "source", false)!.threadId;
    const threadId = store.createTask(botId, "reader", true)!.threadId;
    seed(db, ensureScope("conversation", source), 1);
    await startRecallBearing(db, store);
    function search() {
      const set = computeRecallScopes(db, { botId, threadId, notOwnerAudience: false, humanPrincipal: OWNER }, store);
      const handle = scopeSetHandle(set, views.recallAuthorityEpoch(db)) as unknown as views.RecallViewHandle;
      return lexicalViewPage(db, "word0", handle, 5).hits.map(r => r.id);
    }
    expect(search()).toEqual(["fixture-history-0"]);
    store.deleteTask(botId, source);
    expect(search()).toEqual([]);
  }, 300_000);
});

/** A 1.0.23/1.0.24 new-install file with ready views, closed: `views` views (one per thread) each holding a term row for every word of
 *  every history record, built notes for every view and the upgrade mark done=1 skipped=0 (what those releases leave). `word` stands
 *  only in the term pages of the first view (never in a record, an id or another table). `lead`, when given, is one more term row of the
 *  first view that sorts before every other term row (the first row the purge meets). Returns the file. */
async function fileWithBuiltViews(size: number, word?: string, lead?: string): Promise<string> {
  const { store, scope } = await newInstall(size, 3);
  stopLegacy();
  const db = database(), file = mainFile();
  const threads = [store.bots[0].threadId, ...(store.bots[0].tasks ?? []).map(task => task.threadId)];
  const records = db.prepare("SELECT id,version,text FROM memory_records WHERE scope_id=?").all(scope) as Array<{ id: string; version: number; text: string }>;
  db.exec("BEGIN");
  const view = db.prepare("INSERT OR REPLACE INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES(?,'g1',0,0,'building',1,?,0,0)");
  const context = db.prepare("INSERT OR REPLACE INTO memory_recall_contexts(context_key,view_id,generation) VALUES(?,?,'g1')");
  const viewScope = db.prepare("INSERT OR IGNORE INTO memory_recall_view_scopes(view_id,generation,scope_id) VALUES(?,'g1',?)");
  const term = db.prepare("INSERT OR IGNORE INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES(?,'g1',?,?,?,?)");
  const built = db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)");
  threads.forEach((thread, n) => {
    const id = `fixture-view-${n}`;
    view.run(id, `digest-${n}`); context.run(`context-${thread}`, id); viewScope.run(id, scope); built.run(`recall_built_1022:${id}:g1`);
    let sequence = 0;
    for (const record of records) for (const w of record.text.split(" ")) term.run(id, w, ++sequence, record.id, record.version);
    if (word && n === 0) term.run(id, word, ++sequence, records[0].id, records[0].version);
    if (lead && n === 0) term.run(id, lead, 0, records[0].id, records[0].version);
  });
  // built, then published ready (the membership triggers refuse a scope row on a ready view)
  db.exec("UPDATE memory_recall_views SET state='ready' WHERE view_id LIKE 'fixture-view-%'");
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('recall_views_1022',1,0,0)").run();
  db.exec("COMMIT");
  const before = viewState(file);
  expect(Number((db.prepare("SELECT count(*) AS n FROM memory_recall_views WHERE view_id LIKE 'fixture-view-%' AND state='ready'").get() as { n: number }).n), "fixture: ready views stand").toBe(threads.length);
  expect(before.rows.memory_recall_view_terms, "fixture: the views hold term rows").toBeGreaterThan(size);
  stopLegacy(); closeDatabase();
  return file;
}
const markOf = (file: string) => {
  const other = new DatabaseSync(file, { readOnly: true, ...WAIT });
  try { return other.prepare("SELECT done,skipped FROM transcript_index_state WHERE name='recall_views_1022'").get() as { done: number; skipped: number } | undefined; }
  finally { other.close(); }
};
/** Copies of `word` in the main file and the WAL (raw bytes). */
const rawCopies = (file: string, word: string): number => { let n = 0; for (const path of [file, `${file}-wal`]) { try { n += readFileSync(path).toString("latin1").split(word).length - 1; } catch { /* no WAL */ } } return n; };

describe("1.0.25 upgrade: views an earlier release built are purged at the first open here", () => {
  it("W-UPGRADE first open (database(), schema.ts -> ensureRecallViewSchema) of a 1.0.23 file with ready marked views, N=10 and N=1000", async () => {
    for (const size of [10, 1000]) {
      closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
      const file = await fileWithBuiltViews(size);
      database();
      expectNoViews(file, `W-UPGRADE first open N=${size}`);
      expect({ what: `W-UPGRADE mark N=${size}`, mark: markOf(file) }).toEqual({ what: `W-UPGRADE mark N=${size}`, mark: { done: 1, skipped: 1 } });
      await closed();
    }
  }, 300_000);

  it("W-UPGRADE-BYTES secure purge: a word that stood only in the old view term pages is in neither the main file nor the WAL after the first open", async () => {
    const word = "zqxjvkviewword";
    const file = await fileWithBuiltViews(1000, word);
    expect(rawCopies(file, word), "fixture: the word stands in the view pages").toBeGreaterThan(0);
    database();
    stopLegacy(); closeDatabase(); // the last close checkpoints every frame and removes the WAL
    expect({ what: "W-UPGRADE-BYTES", copies: rawCopies(file, word) }).toEqual({ what: "W-UPGRADE-BYTES", copies: 0 });
  }, 300_000);

  // W-UPGRADE-CHUNK* (Fable n4:10348 H1, Opus n4:10346): a file whose term rows exceed the chunk bound takes the per-chunk path
  // (recall-view-schema.ts: key-range chunk, BEGIN IMMEDIATE, secure delete, COMMIT) on the production open. The bound is lowered so a
  // 1000-record fixture needs several chunks; the hooks are read through the module namespace so a build without them still loads.
  const purgeHooks = viewSchema as unknown as { setRecallPurgeChunkBytesForTest?: (bytes?: number) => void; onRecallPurgeChunkForTest?: (observer?: (rows: number, bytes: number) => void) => void };
  const CHUNK_BOUND = 64 * KiB;
  afterEach(() => { purgeHooks.setRecallPurgeChunkBytesForTest?.(); purgeHooks.onRecallPurgeChunkForTest?.(); });

  it("W-UPGRADE-WAL-PEAK keeps the primary log within 64 MiB while securely clearing old view terms at open", async () => {
    const word = "plainlanternwalpeak";
    const file = await fileWithBuiltViews(10, word);
    expect(await stopWalMaintenance(), "the fixture checkpointer exited before loading old rows").toBe(true);
    const old = new DatabaseSync(file, WAIT);
    try {
      old.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<120000)
        INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version)
        SELECT 'fixture-view-0','g1',printf('legacy%07d-',n)||?,n,'fixture-history-0',1 FROM seq`).run("x".repeat(240));
      old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { old.close(); }
    const walBytes = () => { try { return statSync(file + "-wal").size; } catch { return 0; } };
    expect(rawCopies(file, word), "the old view pages hold the unique word").toBeGreaterThan(0);
    let peak = 0;
    purgeHooks.onRecallPurgeChunkForTest?.(() => { peak = Math.max(peak, walBytes()); });
    database();
    peak = Math.max(peak, walBytes());
    console.info(`W-UPGRADE-WAL-PEAK peakBytes=${peak}`);
    expect(peak, "physical WAL stays within the startup bound while clearing the old views").toBeLessThanOrEqual(64 * KiB * KiB);
    expectNoViews(file, "W-UPGRADE-WAL-PEAK first open");
    await closed();
    expect(rawCopies(file, word), "the word is absent from both database files after the purge").toBe(0);
  }, 300_000);

  it("W-UPGRADE-CHUNK first open of a file over the chunk bound: views gone, 2+ committed chunks each within the bound, no raw copy of a word that stood only in the first chunk", async () => {
    const word = "zqxjvkchunkword";
    const file = await fileWithBuiltViews(1000, word);
    expect(rawCopies(file, word), "fixture: the word stands in the view pages").toBeGreaterThan(0);
    const chunks: Array<{ rows: number; bytes: number }> = [];
    purgeHooks.setRecallPurgeChunkBytesForTest?.(CHUNK_BOUND);
    purgeHooks.onRecallPurgeChunkForTest?.((rows, bytes) => { chunks.push({ rows, bytes }); });
    database();
    await closed();
    expectNoViews(file, "W-UPGRADE-CHUNK first open");
    expect({ what: "W-UPGRADE-CHUNK chunks", committed: chunks.length >= 2 ? "2+" : chunks.length, overBound: chunks.filter(chunk => chunk.rows <= 0 || chunk.bytes > CHUNK_BOUND) })
      .toEqual({ what: "W-UPGRADE-CHUNK chunks", committed: "2+", overBound: [] });
    expect({ what: "W-UPGRADE-CHUNK raw copies", copies: rawCopies(file, word) }).toEqual({ what: "W-UPGRADE-CHUNK raw copies", copies: 0 });
    expect({ what: "W-UPGRADE-CHUNK mark", mark: markOf(file) }).toEqual({ what: "W-UPGRADE-CHUNK mark", mark: { done: 1, skipped: 1 } });
  }, 300_000);

  // W-UPGRADE-CHUNK-WIDE (Opus r7 Medium, recall-view-schema.ts: "one row over the bound: the final transaction takes the rest"): the
  // first term row in key order is larger than the bound. It must go alone in its own chunk, and what is left for the final transaction
  // (the drop and the mark) must fit the bound; before the fix no chunk ran at all and the final transaction took every row.
  it("W-UPGRADE-CHUNK-WIDE one term row over the bound first in key order: it is a chunk of its own and the final transaction stays within the bound", async () => {
    const lead = `!${"w".repeat(CHUNK_BOUND + 4 * KiB)}`;
    const file = await fileWithBuiltViews(1000, undefined, lead);
    const reader = new DatabaseSync(file, { readOnly: true, ...WAIT });
    let sizes: number[];
    try {
      // the purge's own byte measure (recall-view-schema.ts TERM_BYTES), per row in its key order
      sizes = (reader.prepare(`SELECT length(CAST(view_id AS BLOB))+length(CAST(generation AS BLOB))+length(CAST(term AS BLOB))+length(CAST(record_id AS BLOB))+16 AS b
        FROM memory_recall_view_terms ORDER BY view_id,generation,term,sequence,record_id,version`).all() as Array<{ b: number }>).map(row => Number(row.b));
    } finally { reader.close(); }
    expect({ what: "fixture: the lead row is first and over the bound", over: sizes[0] > CHUNK_BOUND, rest: sizes.slice(1).reduce((a, b) => a + b, 0) > 2 * CHUNK_BOUND })
      .toEqual({ what: "fixture: the lead row is first and over the bound", over: true, rest: true });
    const chunks: Array<{ rows: number; bytes: number }> = [];
    purgeHooks.setRecallPurgeChunkBytesForTest?.(CHUNK_BOUND);
    purgeHooks.onRecallPurgeChunkForTest?.((rows, bytes) => { chunks.push({ rows, bytes }); });
    database();
    await closed();
    expectNoViews(file, "W-UPGRADE-CHUNK-WIDE first open");
    const chunked = chunks.reduce((n, chunk) => n + chunk.rows, 0);
    const finalBytes = sizes.slice(chunked).reduce((a, b) => a + b, 0);
    // q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 D-A2): the open's chunks are bounded by ROWS (RECALL_PURGE_CHUNK_ROWS), not by the
    // byte measure this row was written for, so a wide first row is one of the first chunk's rows; what this row guards stays: every term
    // row goes in a chunk, and the final transaction (the drop and the mark) deletes none (finalBytes 0)
    expect({ what: "W-UPGRADE-CHUNK-WIDE", firstChunkWithinRows: (chunks[0]?.rows ?? 0) > 0 && (chunks[0]?.rows ?? 0) <= viewSchema.RECALL_PURGE_CHUNK_ROWS, finalBytes, overRows: chunks.filter(chunk => chunk.rows <= 0 || chunk.rows > viewSchema.RECALL_PURGE_CHUNK_ROWS) })
      .toEqual({ what: "W-UPGRADE-CHUNK-WIDE", firstChunkWithinRows: true, finalBytes: 0, overRows: [] });
    expect({ what: "W-UPGRADE-CHUNK-WIDE mark", mark: markOf(file) }).toEqual({ what: "W-UPGRADE-CHUNK-WIDE mark", mark: { done: 1, skipped: 1 } });
  }, 300_000);

  it("W-UPGRADE-CHUNK-RESUME a stop after the first committed chunk leaves the rest for the next open, which purges it all", async () => {
    const file = await fileWithBuiltViews(1000);
    const before = viewState(file).rows.memory_recall_view_terms;
    let seen = 0;
    purgeHooks.setRecallPurgeChunkBytesForTest?.(CHUNK_BOUND);
    purgeHooks.onRecallPurgeChunkForTest?.(() => { seen++; throw new Error("fixture stop between chunks"); });
    // the open sets memory aside for this run on the stop (database.ts, 1.0.22 startmem) instead of ending the start
    try { database(); } catch { /* a build that ends the start on it is judged by the rows below all the same */ }
    await closed();
    const left = viewState(file).rows.memory_recall_view_terms;
    expect({ what: "W-UPGRADE-CHUNK-RESUME stop", seen, partial: left > 0 && left < before })
      .toEqual({ what: "W-UPGRADE-CHUNK-RESUME stop", seen: 1, partial: true });
    purgeHooks.onRecallPurgeChunkForTest?.();
    database();
    await closed();
    expectNoViews(file, "W-UPGRADE-CHUNK-RESUME reopen");
    expect({ what: "W-UPGRADE-CHUNK-RESUME mark", mark: markOf(file) }).toEqual({ what: "W-UPGRADE-CHUNK-RESUME mark", mark: { done: 1, skipped: 1 } });
  }, 300_000);
});

describe("1.0.25 booted server (child process: production defaults, no test hooks)", () => {
  let run: Run | undefined;
  afterEach(async () => { if (run && run.exited() === undefined) { run.child.kill("SIGTERM"); await waitExited(run, 30_000); } run = undefined; });

  /** Booted row at N=1000: bot and a routine made on a first boot, history written while down, then `act` on a second boot. */
  async function bootRow(what: string, act: (port: number, headers: Record<string, string>, ids: { bot: string; routine: string }) => Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "rv-boot-")), data = join(home, ".murage"), port = await freePortBlock([0, 1]); // probed, below the ephemeral range (H88)
    mkdirSync(data, { recursive: true });
    try {
      run = startServer(home, port);
      expect(await healthOk(port, run, 120_000), run.out().slice(-2000)).toBe(true);
      let headers = await desktopHeaders(port);
      expect((await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "Fixture Reader" }) })).status).toBe(201);
      const bots = (await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers })).json()) as { bots: Array<{ id: string; name: string }> };
      const bot = bots.bots.find(entry => entry.name === "Fixture Reader")!.id;
      const made = await fetch(`http://127.0.0.1:${port}/api/routines`, { method: "POST", headers, body: JSON.stringify({ botId: bot, name: "Morning digest", prompt: "Please answer briefly.", schedule: { type: "once", at: Date.now() + 3_600_000 } }) });
      expect(made.status, "fixture: routine made").toBeLessThan(300);
      const routine = ((await made.json()) as { routine: { id: string } }).routine.id;
      run.child.kill("SIGTERM"); expect(await waitExited(run, 60_000)).toBe(true);
      const file = join(data, "messages.db");
      { // history, written while the server is down
        const db = new DatabaseSync(file, WAIT);
        try { const scope = String((db.prepare("SELECT id FROM memory_scopes ORDER BY rowid LIMIT 1").get() as { id: string }).id); seed(db, scope, 1000); }
        finally { db.close(); }
      }
      run = startServer(home, port);
      expect(await healthOk(port, run, 120_000), run.out().slice(-2000)).toBe(true);
      headers = await desktopHeaders(port);
      await act(port, headers, { bot, routine });
      await sleep(6000);
      run.child.kill("SIGTERM"); expect(await waitExited(run, 60_000)).toBe(true);
      expectNoViews(file, what);
    } finally { removeTempDirSync(home); }
  }

  // W-SESSION-BOOT (q1025-memraw-cutover r8): the session riders rode the recall-view upkeep this file deletes; with it gone nothing ran
  // them (4f61b4c227). On a booted server (server/index.ts loads session-upkeep.ts, which starts on the open's wake install) two session
  // checks written while the server was down, already past the 30-day expiry, are expired with their cite rows, with no request.
  it("W-SESSION-BOOT session checks past the 30-day expiry, written while the server was down, are expired after the next boot with no request", async () => {
    const home = mkdtempSync(join(tmpdir(), "rv-sess-")), data = join(home, ".murage"), port = await freePortBlock([0, 1]); // probed, below the ephemeral range (H88)
    mkdirSync(data, { recursive: true });
    const file = join(data, "messages.db");
    const count = () => { const db = new DatabaseSync(file, { readOnly: true, ...WAIT }); try { return (["memory_session_checks", "memory_session_check_cites"] as const).map(table => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n)); } finally { db.close(); } };
    try {
      run = startServer(home, port);
      expect(await healthOk(port, run, 120_000), run.out().slice(-2000)).toBe(true);
      run.child.kill("SIGTERM"); expect(await waitExited(run, 60_000)).toBe(true);
      { // written while the server is down: two sessions, each one check 31 days old and 3 cites
        const db = new DatabaseSync(file, WAIT), old = Date.now() - 31 * 24 * 60 * 60 * 1000;
        try {
          for (const session of ["s1", "s2"]) {
            db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) VALUES('thread','driver',?,1,1)").run(session);
            db.prepare(`INSERT INTO memory_session_checks(thread_id,driver_instance,native_session,reader_key,up_to,log_seq,recall_epoch,policy_revision,deletion_epoch,footprint,cites,seeding,checked)
              VALUES('thread','driver',?,'reader',0,0,0,0,0,'{}',0,0,?)`).run(session, old);
            for (let n = 0; n < 3; n++) db.prepare("INSERT INTO memory_session_check_cites VALUES('thread','driver',?,'record',?,1,'bundle')").run(session, `r${n}`);
          }
        } finally { db.close(); }
      }
      expect(count(), "fixture: checks and cites stand before the boot").toEqual([2, 6]);
      run = startServer(home, port);
      expect(await healthOk(port, run, 120_000), run.out().slice(-2000)).toBe(true);
      const until = Date.now() + 75_000; // idle DO LESS may hold the riders to the next budget minute
      while (Date.now() < until && count().some(n => n > 0)) await sleep(250);
      const left = count();
      run.child.kill("SIGTERM"); expect(await waitExited(run, 60_000)).toBe(true);
      expect({ what: "W-SESSION-BOOT", checksAndCites: left }).toEqual({ what: "W-SESSION-BOOT", checksAndCites: [0, 0] });
    } finally { removeTempDirSync(home); }
  }, 300_000);

  it("W-BOOT a new task through POST /api/bots/:id/tasks on a server with history writes no view row", async () => {
    await bootRow("W-BOOT", async (port, headers, { bot }) => {
      const created = await fetch(`http://127.0.0.1:${port}/api/bots/${bot}/tasks`, { method: "POST", headers, body: JSON.stringify({ title: "booted work" }) });
      expect(created.status).toBeLessThan(300);
    });
  }, 400_000);

  it("W-ROUTINE a routine run through POST /api/routines/:id/run (index.ts route -> RoutineRunner.runNow -> its task thread) writes no view row", async () => {
    await bootRow("W-ROUTINE", async (port, headers, { routine }) => {
      const started = await fetch(`http://127.0.0.1:${port}/api/routines/${routine}/run`, { method: "POST", headers });
      expect(started.status, "fixture: the run started").toBe(201);
      let made = false;
      for (let n = 0; n < 40 && !made; n++) {
        const runs = ((await (await fetch(`http://127.0.0.1:${port}/api/routines`, { headers })).json()) as { runs?: Array<{ routineId: string; threadId?: string }> }).runs ?? [];
        made = runs.some(entry => entry.routineId === routine && !!entry.threadId);
        if (!made) await sleep(250);
      }
      expect(made, "fixture: the routine run made its task thread").toBe(true);
    });
  }, 400_000);
});
