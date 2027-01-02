// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-COMMIT per-site drivers (commit-site-harness.ts) for the committing sites g1..g6 left without one: the downgrade and backup set-aside
// steps, the revocation runner's own transactions, the leftover recall-view purge, the open stamp, the session collector, and the memory
// core's chat windows, rebuild and 1.0.24 record index on their own files.
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { downgradeL5hObjects, L5H_OBJECTS } from "../../../app-trigger-store.ts";
import { DATA_DIR } from "../../../config.ts";
import { setExecutionStore } from "../../../execution-audience.ts";
import { closeDatabase, database } from "../../../database.ts";
import { setAsideUnprovenMemoryRows, setAsideUnreadableRows } from "../../../installation-database-snapshot.ts";
import { downgradeInstallationMemorySchema } from "../../../installation-memory-downgrade.ts";
import { chatWindowsLinesForgotten, setChatWindowHost } from "../../../memcore/chat-windows.ts";
import { MemoryIndex } from "../../../memcore/index.ts";
import { purgeLegacyV14 } from "../../../memcore/legacy-v14.ts";
import { insertMessage } from "../../../message-db.ts";
import { saveProjectForgetCutForDowngrade } from "../../../project-forget.ts";
import { ownerMemoryTicket } from "../../authority.ts";
import { forgetMemory } from "../../forget.ts";
import { dropRemovedLinks, openSetAsidePlace, SET_ASIDE_FILE, SET_ASIDE_STEP_MAX, setAsideRows } from "../../set-aside.ts";
import { runIntegrityPassToEnd } from "../../integrity-pass.ts";
import { beginIntegrityPass } from "../../integrity-state.ts";
import { memoryRevocationStats, stopMemoryRevocation, wakeMemoryRevocation } from "../../memory-revocation.ts";
import { LEGACY_1026_FORGET_DDL } from "../../forgotten-phrases.ts";
import { onRecallPurgeChunkForTest, setRecallPurgeChunkRowsForTest } from "../../recall-view-schema.ts";
import { resetRevokeWriteBudget } from "../../revoke-budget.ts";
import { openBulkRevoke } from "../../revoke-commit.ts";
import { enqueueNode, JOB_BACKOFF, JOB_QUARANTINE_AFTER, writeQuarantineStamp } from "../../revoke-marker.ts";
import type { MemoryDowngradeTarget } from "../../schema.ts";
import { buildFixture, instrument, runScenario } from "../../session-collector-harness.ts";
import { collectSessionChecksSlice } from "../../session-proof-schema.ts";
import type { SiteDriver } from "../commit-site-harness.ts";
import { WritetimeFixture } from "../writetime-fixture.ts";

type Db = DatabaseSync;
/** Evidence read on a second handle (an own connection sees its own uncommitted rows); a read that fails is no evidence. */
const one = (file: string, sql: string, ...args: string[]) => { try { const db = new DatabaseSync(file); try { return db.prepare(sql).get(...args); } finally { db.close(); } } catch { return undefined; } };
const corePath = () => { mkdirSync(join(DATA_DIR, "memcore"), { recursive: true }); return join(DATA_DIR, "memcore", "index.sqlite"); };
const withFile = <T>(file: string, work: (db: Db) => T): T => { const db = new DatabaseSync(file); try { db.exec("PRAGMA busy_timeout=1000"); return work(db); } finally { db.close(); } };
/** The backup's staged copy of messages.db (a file of its own; the backup then settles it on its own handle). */
const staged = () => join(DATA_DIR, "staged-messages.db");
const stage = (db: Db) => { db.prepare("VACUUM INTO ?").run(staged()); };
const scope = (db: Db) => db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('s-site','room','s-site','[]',0)");
const asideFile = () => join(DATA_DIR, "memory-set-aside.db");
const asideLesson = (db: Db) => db.exec(`INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,created_at)
  VALUES('aside-lesson',1,'bot-site','bot','note','a lesson','typed','active',1)`);
/** Moves the lesson into the open server's place (database() set the place dir to DATA_DIR). */
const moveAsideLesson = (db: Db) => {
  const row = db.prepare("SELECT rowid FROM memory_lessons WHERE id='aside-lesson'").get();
  return setAsideRows(db, "site", [{ tbl: "memory_lessons", rowid: Number(row!.rowid) }], SET_ASIDE_STEP_MAX);
};
const asideRecord = () => one(asideFile(), "SELECT 1 FROM set_aside WHERE tbl='memory_records' AND json_extract(body,'$.id')='r-aside'");
function seedAside(db: Db): void {
  scope(db);
  db.exec(`INSERT INTO memory_sources(id,scope_id,revision,content_hash,kind,speaker,outcome,state)
    VALUES('s-aside','s-site',1,'fixture','message','owner','kept','active');
    INSERT INTO memory_records VALUES('r-aside',1,'s-site','fact','Fixture note','owner-statement','active',0,1,NULL,NULL,1);
    PRAGMA foreign_keys=OFF;
    INSERT INTO memory_evidence VALUES('r-aside',1,'s-aside',1,0,4);
    PRAGMA foreign_keys=ON;`);
}
/** Ten healthy records and one whose evidence names a source revision that is not there (a moved kind), a pass begun as an upgrade leaves it, and
 *  the store whose threads the start scrub reads: the start check moves the damaged record by itself (set-aside.ts autoMoveDamaged). */
function setupAutoMove(db: Db): void {
  seedAside(db);
  for (let i = 0; i < 10; i++) db.prepare("INSERT INTO memory_records VALUES(?,1,'s-site','fact','Fixture kept note','owner-statement','active',0,1,NULL,NULL,1)").run(`r-kept-${i}`);
  db.exec("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) SELECT id,version,'semantic','current','current' FROM memory_records");
  setExecutionStore({ threadIdsForBot: () => [] } as unknown as Parameters<typeof setExecutionStore>[0]);
  beginIntegrityPass(db);
}
const autoMove = (db: Db) => { try { if (runIntegrityPassToEnd(db)?.result !== "passed") throw new Error("expected the start check to move the record and pass"); } finally { setExecutionStore(undefined); } };
/** The start (ASTRA :15768): the leftover state is on the file, the server's handle closes and a fresh database() opens it, so the site runs
 *  where production runs it, inside the open before installWakeBus; the evidence is what the open left on the file, read on a second handle.
 *  An open that throws is no evidence. */
const boot = <T>(evidence: () => T, around: { before?: () => void; after?: () => void } = {}): T | false => {
  closeDatabase(); around.before?.();
  try { database(); } catch { return false; } finally { around.after?.(); }
  return evidence();
};
/** The offline downgrade (ARBITER arb-commitsite3 (3)): the fixture is on the file, the server's handle closes and the step back runs as the
 *  command runs it (downgradeInstallationMemorySchema, installation-memory-downgrade.ts:392), so the site commits on the command's own bare
 *  handle (:479) through the memory step (:580). The evidence is read on a second handle, with no database() first (an open migrates the
 *  file back up). A step back or a read that throws is no evidence. */
export const offline = async <T>(to: MemoryDowngradeTarget, evidence: (file: Db) => T): Promise<T | false> => {
  closeDatabase();
  try { await downgradeInstallationMemorySchema(DATA_DIR, to); } catch { return false; }
  const file = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { return evidence(file); } catch { return false; } finally { file.close(); }
};
const messagesDb = () => join(DATA_DIR, "messages.db");
const RUNNER = { busy: () => false, pauseMs: 60_000, retryMs: 60_000, busyPauseMs: 60_000 };
/** The runner (wakeMemoryRevocation) until `done` holds or a second passed, then stopped. */
async function runnerUntil(db: Db, done: () => boolean): Promise<void> {
  wakeMemoryRevocation(() => db, RUNNER);
  try { for (let i = 0; i < 200 && !done(); i++) await new Promise<void>(resolve => setTimeout(resolve, 5)); }
  finally { stopMemoryRevocation(); }
}
/** The chat-window host of memory/routes.ts on a core file of its own: every chat indexed at one place, nothing excluded or withheld. */
async function withWindows<T>(work: (core: Db) => T | Promise<T>): Promise<T> {
  const core = new DatabaseSync(corePath());
  setChatWindowHost({ core: () => core, messages: database, placeOf: () => "place-site", excluded: () => false, shown: () => true });
  try { return await work(core); } finally { setChatWindowHost(null); core.close(); }
}
const ownerLine = (id: string, at: number) => ({ id, role: "user", kind: "text", text: `owner line ${id} about kettles`, at }) as never;

/** A line job that can never step (its frontier node is unreadable), as revokehealth-1022 W-QUARANTINE; the backoff shortened so ten
 *  failures fit a test. */
const failingJob = (db: Db) => {
  const f = new WritetimeFixture(db).cert(true);
  f.source("src", "s-bot").record("rec", 1, "s-bot", ["src"]);
  f.reply("line-1", "reply", 10, { turnLsn: 9 }).job(1, 11).pending("line-1", 1, 1).pendingScope("s-bot", 1, 1);
  db.prepare("UPDATE memory_revoke_jobs SET phase='mark' WHERE revoke_id=1").run();
  enqueueNode(db, 1, { kind: "line", threadId: "line-1", lsn: 10 });
  db.exec("UPDATE memory_revoke_frontier SET node='invalid' WHERE revoke_id=1");
};
async function quarantineRun(db: Db): Promise<void> {
  const backoff = { ...JOB_BACKOFF };
  resetRevokeWriteBudget(); JOB_BACKOFF.firstMs = 1; JOB_BACKOFF.capMs = 4;
  const state = () => db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=1").get()?.state;
  const failures = memoryRevocationStats.jobBackoffs;
  wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
  try { for (let end = Date.now() + 8_000; Date.now() < end && state() !== "quarantined" && memoryRevocationStats.jobBackoffs - failures < JOB_QUARANTINE_AFTER; ) await new Promise(resolve => setTimeout(resolve, 2)); }
  finally { stopMemoryRevocation(); resetRevokeWriteBudget(); JOB_BACKOFF.firstMs = backoff.firstMs; JOB_BACKOFF.capMs = backoff.capMs; }
}

export const DRIVERS: Record<string, SiteDriver> = {
  "memory/set-aside.ts cleanSetAside#1": {
    conn: "own", why: "forget clears its matching rows in memory-set-aside.db",
    setup: db => {
      seedAside(db);
      withFile(asideFile(), place => {
        place.exec("CREATE TABLE set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
        place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_records',1,?)")
          .run(JSON.stringify({ id: "r-aside", source_id: "s-aside" }));
      });
    },
    run: () => {
      if (!asideRecord()) return false;
      forgetMemory(ownerMemoryTicket(), { kind: "source", id: "s-aside" });
      return !asideRecord();
    },
  },
  "memory/set-aside.ts dropRemovedLinks#1": {
    conn: "own", why: "the boundary drops a kept link row of a tombstoned record version from memory-set-aside.db",
    setup: db => {
      db.prepare("INSERT INTO memory_tombstones VALUES('t-link','record','r-link',1,NULL,0,'owner-forget',1)").run();
      withFile(asideFile(), place => {
        place.exec("CREATE TABLE set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
        place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_REFERENCE','memory_evidence',1,?)")
          .run(JSON.stringify({ record_id: "r-link", record_version: 1, source_id: "s-link", source_revision: 1, start_byte: 0, end_byte: 4 }));
      });
    },
    run: () => {
      if (!one(asideFile(), "SELECT 1 FROM set_aside WHERE json_extract(body,'$.record_id')='r-link'")) return false;
      dropRemovedLinks(database());
      return !one(asideFile(), "SELECT 1 FROM set_aside WHERE json_extract(body,'$.record_id')='r-link'");
    },
  },
  // the press is refused while SR07 is off (settings.ts 409); the start check's own move (integrity-pass.ts -> autoMoveDamaged) reaches both sites
  "memory/set-aside.ts copyThenDelete#1": {
    conn: "own", why: "the start check's move commits the copy in memory-set-aside.db before deleting the live row",
    setup: setupAutoMove,
    run: db => { autoMove(db); return asideRecord(); },
  },
  "memory/set-aside.ts copyThenDelete#3": {
    conn: "main", setup: setupAutoMove, commit: autoMove,
    // with every write refused the start check's own progress write (integrity-pass.ts -> writeIntegrityPass) is refused before the move's
    // transaction begins (observed with W_SITE_DEBUG), so this site's rollback half has no drive of its own
    rollback: "the start check's progress write is refused before the move's own transaction begins",
  },
  "memory/memory-revocation.ts quarantineNow#1": {
    conn: "main", realTimers: true,
    wakeOnUpdate: { table: "memory_revoke_jobs", when: "OLD.state = 'active' AND NEW.state = 'quarantined'" },
    // every failed step of the job is followed by quarantineNow's own transaction (nothing to quarantine before the tenth); the tenth
    // quarantines it and writes its mark: one end from this line per failure
    setup: failingJob, times: JOB_QUARANTINE_AFTER,
    commit: async db => { await quarantineRun(db); if (db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=1").get()?.state !== "quarantined") throw new Error("not quarantined"); },
    // no rollback drive of its own: with every write refused, the nine transactions before the tenth still write nothing and commit
    // (9 ends from this line, observed), so "no end from the line" cannot hold; the tenth's refused write rolls back through the ROLLBACK
    // of the same line (column 106) and the job stays active, which the commit drive above already tells from a quarantine
    rollback: "nine of the ten quarantine transactions write nothing and commit even with every write refused; only the tenth writes",
  },
  // "memory/revoke-commit.ts closeInherit#1" is gone with the site: DESIGN-REVOKE-SIMPLE-1026 deleted the inline inherit close
  // (revoke-commit.ts inheritMarksIn writes no mark, job or pending row), so inheritMarks opens no savepoint for this driver to see.
  "app-trigger-store.ts downgradeL5hObjects#1": {
    conn: "own", why: "the offline downgrade opens messages.db on its own handle (installation-memory-downgrade.ts new DatabaseSync(file), then downgradeL5hObjects)",
    // the L5H objects leave in one commit; read back on a second handle
    run: () => { let dropped = 0; try { dropped = withFile(join(DATA_DIR, "messages.db"), own => downgradeL5hObjects(own).dropped); } catch { /* not landed */ }
      return dropped > 0 && one(join(DATA_DIR, "messages.db"), `SELECT count(*) = 0 AS ok FROM sqlite_schema WHERE name IN (${L5H_OBJECTS.map(name => `'${name}'`).join(",")})`)?.ok
        && !one(join(DATA_DIR, "messages.db"), "SELECT 1 AS ok FROM pragma_table_info('app_event_runs') WHERE name='result_state'"); },
  },
  "installation-database-snapshot.ts setAsideUnreadableRows#1": {
    conn: "own", why: "a backup sets rows aside in its staged copy, on the copy's own handle (installation-database-snapshot.ts settleFtsCopy beforeIndex, settle-copy.ts new DatabaseSync(partial))",
    // a message row whose json does not parse, in a staged copy of messages.db: that row leaves the copy
    setup: db => { db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('th-bad','m-bad',1,'user','text','t','{not json')").run(); stage(db); },
    run: () => { let aside = 0; try { aside = withFile(staged(), own => setAsideUnreadableRows(own).length); } catch { /* not landed */ }
      return aside === 1 && !one(staged(), "SELECT 1 AS ok FROM messages WHERE id='m-bad'"); },
  },
  "installation-database-snapshot.ts setAsideUnprovenMemoryRows#1": {
    conn: "own", why: "a backup sets rows aside in its staged copy, on the copy's own handle (installation-database-snapshot.ts settleFtsCopy beforeIndex, settle-copy.ts new DatabaseSync(partial))",
    // an active lesson with no learning event fails INVALID_MEMORY_LESSON_EVENT: that one row leaves the copy
    setup: db => { db.prepare(`INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,created_at) VALUES('l-site',1,'bot-site','bot','note','a lesson','typed','active',1)`).run(); stage(db); },
    run: () => { let aside: string[] = []; try { aside = withFile(staged(), own => setAsideUnprovenMemoryRows(own)); } catch { /* not landed */ }
      return aside.includes("lesson l-site") && !one(staged(), "SELECT 1 AS ok FROM memory_lessons WHERE id='l-site'"); },
  },
  "memory/schema.ts stampAtOpen#1": {
    conn: "boot", why: "database() -> migrateMemorySchema: a current-version file is stamped in the open, before installWakeBus",
    // a current-version open that finds a pending row with no written_lsn stamps it in its own transaction
    // the row belongs to a bulk still seeding, as the U2 seed leaves it: an orphan pending row (no such job) is an older build's unfinished
    // revoke, which the open now ends after this stamp (database.ts settleOlderBuildRevokes), so the read-back would find no row
    setup: db => { db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('th-stamp',1,?)").run(openBulkRevoke(db, "fixture-stamp", false)); db.exec("UPDATE memory_deny_pending SET written_lsn=NULL WHERE thread_id='th-stamp'"); },
    run: () => boot(() => one(messagesDb(), "SELECT written_lsn IS NOT NULL AS ok FROM memory_deny_pending WHERE thread_id='th-stamp'")?.ok),
  },
  "memory/revoke-commit.ts settleOlderBuildRevokes#1": {
    conn: "boot", why: "database() ends an older build's unfinished revokes in the open (database.ts settleOlderBuildRevokes), before installWakeBus",
    // an older build's pending check whose job this build never seeds (an orphan pending row) is owed: the open ends it in one commit
    setup: db => { db.exec("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('th-settle',1,1)"); },
    run: () => boot(() => one(messagesDb(), "SELECT count(*) = 0 AS ok FROM memory_deny_pending WHERE thread_id='th-settle'")?.ok),
  },
  "memory/legacy-forget-keys.ts writeLegacyForgetKeys#1": {
    conn: "boot", why: "database() keys the forgets an earlier version left queued in the open (database.ts writeLegacyForgetKeys), before installWakeBus",
    // a forget an earlier version left queued, its record keys not yet written: the open (database.ts) writes them, one job per commit
    setup: db => {
      scope(db);
      db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES('memory-revocation:lf-site','s-site','system','memory-revocation',1,'granted',?)")
        .run(JSON.stringify({ id: "memory-revocation:lf-site", phases: ["supporting"], record: { id: "r-lf-site", rev: null } }));
    },
    // the job's record keys are marked written in the binding the open committed
    run: () => boot(() => one(messagesDb(), "SELECT json_extract(intent,'$.record.keys') = 1 AS ok FROM memory_scope_bindings WHERE id='memory-revocation:lf-site'")?.ok),
  },
  "memory/memory-revocation.ts retryQuarantinedAtStart#1": {
    conn: "main",
    // the start at listen (the wake that passes options) puts back a job an older version quarantined
    setup: db => {
      scope(db); // the stamp hangs on a scope row (revoke-marker.ts writeQuarantineStamp)
      db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(7,'line',?,100,100,'tidy','','quarantined')")
        .run(JSON.stringify({ kind: "line", cause: "forget", threadId: "th-q", lines: 1 }));
      writeQuarantineStamp(db, 7, "1.0.0");
    },
    commit: db => { wakeMemoryRevocation(() => db, RUNNER); stopMemoryRevocation();
      if (db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=7").get()?.state !== "active") throw new Error("the quarantined job was not put back"); },
    // the same start with every write refused: the pass is owed (the job stays quarantined), never thrown to the caller
    rollback: db => { wakeMemoryRevocation(() => db, RUNNER); stopMemoryRevocation(); },
  },
  "memory/memory-revocation.ts sweepOrphanPending#1": {
    conn: "main", realTimers: true,
    // a pending row whose revoke job no longer exists: the runner's first tick sweeps it in its own transaction
    setup: db => { db.exec("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('th-orphan',1,999)"); },
    commit: async db => {
      const cleared = memoryRevocationStats.orphanPendingCleared, errors = memoryRevocationStats.errorRetries;
      await runnerUntil(db, () => memoryRevocationStats.orphanPendingCleared > cleared || memoryRevocationStats.errorRetries > errors);
    },
  },
  "memory/recall-view-schema.ts purgeChunk#1": {
    conn: "boot", why: "database() -> finishRecallPurge (DESIGN-M300-FIRSTOPEN-WAL-1026 D-A2) purges leftover views in the open, before installWakeBus",
    // two leftover term rows at one row a chunk: each goes in a chunk of its own (this COMMIT, then its checked fold); the final transaction
    // (the drop and the mark) commits at this same site with no term row left
    setup: db => { db.exec("INSERT INTO memory_recall_view_terms VALUES('v','g','alpha',1,'r',1),('v','g','beta',1,'r',1)"); },
    run: () => { const chunks: number[] = [];
      return boot(() => chunks.length === 2 && chunks.every(rows => rows === 1) && one(messagesDb(), "SELECT count(*) = 0 AS ok FROM memory_recall_view_terms")?.ok,
        { before: () => { setRecallPurgeChunkRowsForTest(1); onRecallPurgeChunkForTest(rows => { chunks.push(rows); }); }, after: () => { setRecallPurgeChunkRowsForTest(); onRecallPurgeChunkForTest(); } }); },
  },
  "memory/session-proof-schema.ts orphanWindow#2": {
    conn: "main", noMark: "the orphan window's own transaction only reads (the snapshot its page and the data version share)",
    // the collector's slices: the first pass reads the cites table outside a transaction, the second table's pass runs in its own
    commit: db => { const now = Date.now(); for (let i = 0; i < 2; i++) collectSessionChecksSlice(db, now); },
  },
  "memory/session-collector-harness.ts remove#1": {
    conn: "main",
    // path D8: the ended session's checks are deleted in a transaction of the caller's own (the collector's slices then run)
    setup: db => buildFixture(db, "D8"),
    commit: db => { const meter = instrument(db); try { runScenario(db, join(DATA_DIR, "messages.db"), "D8", "present", meter); } finally { meter.restore(); } },
  },
  "memcore/chat-windows.ts tickOn#1": {
    conn: "own", why: "chat windows are written in the memory core file (memory/routes.ts setChatWindowHost core: memcoreIfOpen)",
    // an owner line committed through message-db marks its window dirty; the tick (TICK_MS timer) writes it
    run: () => withWindows(async () => {
      insertMessage("th-win", ownerLine("m-win", 1));
      for (let i = 0; i < 100 && !one(corePath(), "SELECT 1 FROM sqlite_schema WHERE name='win'"); i++) await new Promise<void>(resolve => setTimeout(resolve, 10));
      for (let i = 0; i < 100 && !one(corePath(), "SELECT 1 AS ok FROM win WHERE thread='th-win'"); i++) await new Promise<void>(resolve => setTimeout(resolve, 10));
      return one(corePath(), "SELECT 1 AS ok FROM win WHERE thread='th-win'");
    }),
  },
  "memcore/chat-windows.ts recut#1": {
    conn: "own", why: "chat windows are written in the memory core file (memcore/door.ts forget by id -> chatWindowsLinesForgotten)",
    // "Forget these too": the listed owner line is hidden for good in one transaction
    setup: () => { insertMessage("th-cut", ownerLine("m-cut", 1)); },
    // a forget that throws is refused at the door (memcore/door.ts MEMORY_FORGET_RETRY): no evidence
    run: () => withWindows(() => { try { chatWindowsLinesForgotten([{ id: "m-cut", threadId: "th-cut" }]); } catch { return false; } return one(corePath(), "SELECT 1 AS ok FROM win_hidden WHERE id='m-cut'"); }),
  },
  "memcore/index.ts MemoryIndex.constructor#1": {
    conn: "own", why: "the memory core file is its own database (memcore/door.ts), not messages.db",
    // a damaged core file that owes the 1.0.24 purge: rebuilt beside it with the purge state carried in one transaction
    setup: () => {
      const index = new MemoryIndex(corePath());
      try { index.database.exec("CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL); INSERT INTO legacy_purge_owed VALUES(1,5)"); } finally { index.close(); }
      const db = new DatabaseSync(corePath());
      let page = 0, size = 0;
      try { db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); db.exec("PRAGMA journal_mode=DELETE"); size = Number(db.prepare("PRAGMA page_size").get()!.page_size); page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='entries'").get()!.rootpage); } finally { db.close(); }
      // an invalid page type at the root page of the record table: the check fails, the purge state still reads (as memcore-migrate-crash-1025-api)
      const fd = openSync(corePath(), "r+"); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
    },
    run: () => { let rebuilt = false; try { const index = new MemoryIndex(corePath()); rebuilt = index.rebuilt; index.close(); } catch { /* not rebuilt */ }
      return rebuilt && one(corePath(), "SELECT 1 AS ok FROM legacy_purge_owed WHERE at=5"); },
  },
  "memcore/legacy-v14.ts clearLegacyRecordIndex#1": {
    conn: "own", why: "1.0.24's record index is its own file (memory-index.db), emptied by the purge (memcore/door.ts -> purgeLegacyV14)",
    setup: () => { const db = new DatabaseSync(join(DATA_DIR, "memory-index.db")); try { db.exec("CREATE TABLE entries(id TEXT, text TEXT); INSERT INTO entries VALUES('r','old words')"); } finally { db.close(); } },
    // a fold of messages.db that a reader holds reports not flushed and leaves the index for the next forget: the forget is sent again
    run: async (db: Db) => {
      const index = new MemoryIndex(corePath());
      try { for (let i = 0; i < 50 && !purgeLegacyV14(index.database, db, DATA_DIR).flushed; i++) await new Promise<void>(resolve => setTimeout(resolve, 20)); }
      catch { /* a purge that throws has no evidence */ } finally { index.close(); }
      return Boolean(one(join(DATA_DIR, "memory-index.db"), "SELECT count(*) = 0 AS ok FROM entries")?.ok);
    },
  },
  // wake-commit-sites :68: two open-time sites the lane base c77990d53a brought in with no driver (q1026-mem1019 faa2dba10e5, e668846f623)
  "memory/schema.ts repairDerivedAtOpen#1": {
    conn: "boot", why: "database() -> migrateMemorySchema repairs a derived object at the open (schema.ts repairDerivedAtOpen), before installWakeBus",
    // the checks table carries the 1.0.26 candidate column under other text (mem1019-repair-boot W-CHECKS-TEXT): the open drops it in one commit
    setup: db => { db.exec("ALTER TABLE memory_session_checks ADD COLUMN deny_generation INTEGER NOT NULL DEFAULT 0"); },
    run: () => boot(() => one(messagesDb(), "SELECT count(*) = 0 AS ok FROM pragma_table_info('memory_session_checks') WHERE name='deny_generation'")?.ok),
  },
  // fpfixD2 2cd85077bb moved the clock's own COMMIT into write-tx (beginWrite/endWrite), so this driver keeps the saved-cut witness through the shared end
  "project-forget.ts initializeProjectForgetClock#1": {
    conn: "boot", sharedEnd: "write-tx.ts endWrite#2", why: "database() -> initializeProjectTables sets the Forget clock at the open (project-tables.ts initializeProjectForgetClock), before installWakeBus",
    // a step back saved its cut beside the file, later than the clock: the open's savepoint carries it into the table
    setup: () => { saveProjectForgetCutForDowngrade(DATA_DIR, 4_102_444_800_000); },
    run: () => boot(() => one(messagesDb(), "SELECT at = 4102444800000 AS ok FROM project_forget_clock WHERE id=1")?.ok),
  },
  // H100 step back (q1026-stepback25): the open moves an earlier 1.0.26 build's state into rows of transcript_index_state, before installWakeBus
  // q1026-gategreen r46: the move's frame is beginWrite/endWrite (DBBUSY-1018), so this driver keeps its witness through the shared end
  "memory/forgotten-phrases.ts moveLegacyForgetTables#1": {
    conn: "boot", sharedEnd: "write-tx.ts endWrite#2", why: "database() -> initializeForgetTables (database.ts schemaStep): an earlier 1.0.26 build's Forget tables move in the open, before installWakeBus",
    setup: () => { closeDatabase(); withFile(messagesDb(), raw => { raw.exec(LEGACY_1026_FORGET_DDL); raw.exec("INSERT INTO forget_owed VALUES('bot-site','site-owed',3)"); }); },
    run: () => boot(() => one(messagesDb(), "SELECT (SELECT done FROM transcript_index_state WHERE name LIKE 'forget_owed_1026:%') = 3 AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table' AND name='forget_owed') AS ok")?.ok),
  },
  "sender-subject-store.ts initializeSenderSubjects#1": {
    conn: "boot", sharedEnd: "write-tx.ts endWrite#2", why: "database() -> initializeProjectTables (database.ts): an earlier 1.0.26 build's sender_subject column moves in the open, before installWakeBus",
    setup: () => { closeDatabase(); withFile(messagesDb(), raw => raw.exec("ALTER TABLE room_requests ADD COLUMN sender_subject TEXT")); },
    run: () => boot(() => one(messagesDb(), "SELECT count(*) = 0 AS ok FROM pragma_table_info('room_requests') WHERE name='sender_subject'")?.ok),
  },
  "memory/set-aside.ts syncSetAsideAtOpen#1": {
    conn: "own", why: "database() -> syncSetAsideAtOpen: a place row a deletion since refuses leaves memory-set-aside.db on that file's own handle",
    // the lesson is in the place, then its bot is deleted (as 1.0.25 does it: the bot scope denied) with the server closed
    setup: db => { asideLesson(db); moveAsideLesson(db); closeDatabase();
      withFile(messagesDb(), raw => raw.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-bot-site','bot','bot-site','[]',0); INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope','scope-bot-site',1,1)")); },
    run: () => boot(() => one(join(DATA_DIR, SET_ASIDE_FILE), "SELECT count(*) = 0 AS ok FROM set_aside")?.ok),
  },
  // the mirror copy's frame is beginWrite/endWrite too; #3 is now the place-file COMMIT below
  "memory/set-aside.ts syncSetAsideAtOpen#mirror": {
    conn: "boot", sharedEnd: "write-tx.ts endWrite#2", why: "database() -> syncSetAsideAtOpen (after migrateMemorySchema): an earlier 1.0.26 build's place rows are copied into messages.db in the open, before installWakeBus",
    setup: () => { closeDatabase(); const place = openSetAsidePlace(join(DATA_DIR, SET_ASIDE_FILE)); try { place.exec(`INSERT INTO set_aside(code,tbl,row_id,body) VALUES('site','memory_lessons',1,'{"id":"aside-lesson"}')`); } finally { place.close(); } },
    run: () => boot(() => one(messagesDb(), "SELECT count(*) = 1 AS ok FROM transcript_index_state WHERE name LIKE 'set_aside_1026:%'")?.ok),
  },
  "memory/set-aside.ts syncSetAsideAtOpen#3": {
    conn: "own", why: "database() -> syncSetAsideAtOpen: a place 1.0.25's restore left out is made again on memory-set-aside.db's own handle",
    setup: db => { asideLesson(db); moveAsideLesson(db); closeDatabase(); rmSync(join(DATA_DIR, SET_ASIDE_FILE), { force: true }); },
    run: () => boot(() => one(join(DATA_DIR, SET_ASIDE_FILE), "SELECT count(*) = 1 AS ok FROM set_aside")?.ok),
  },
};
