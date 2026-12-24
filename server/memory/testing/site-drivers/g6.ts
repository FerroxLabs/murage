// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-COMMIT per-site drivers (commit-site-harness.ts) for the committing sites added after the g1..g5 groups: the memory core file (memcore
// index, the 1.0.24 bring-over and purge, the step back), skill first-seen and phone calls on their own files.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "../../../config.ts";
import { closeDatabase } from "../../../database.ts";
import { memcoreFile } from "../../../memcore/door.ts";
import { MemoryIndex } from "../../../memcore/index.ts";
import { bringOverLegacyV14, classifyLegacyKeys, FORGET_SEEN_SCHEMA, holdUnkeyedLegacyNotes, KEYS_LOST_SCHEMA, markLegacyPurgeOwed, purgeLegacyV14, reconcileForgottenSources } from "../../../memcore/legacy-v14.ts";
import { FORGET_KEYS_SCHEMA, removeCoveredLegacyNotes } from "../../../memcore/legacy-removal.ts";
import { recordStepBackLines } from "../../../memcore/re-upgrade.ts";
import { excludeFlaggedChats, stepBackMemcoreTo1024 } from "../../../memcore/step-back.ts";
import { DENY_RULE_ADDED_TABLES } from "../../deny-rule-schema.ts";
import { resetHiddenRules } from "../../reset-hidden-rules.ts";
import { SqliteCallStore } from "../../../phone-calls/store.ts";
import { insertMessage } from "../../../message-db.ts";
import { recordSkillsSeen } from "../../../skill-first-seen.ts";
import { openSqlite } from "../../../sqlite-open.ts";
import type { SiteDriver } from "../commit-site-harness.ts";
import { offline } from "./g7.ts";

type Db = DatabaseSync;
/** A memory core file opened as a MemoryIndex (production: memcore/door.ts, memcore/index.sqlite); the sites run on its own handle. */
const corePath = () => { mkdirSync(join(DATA_DIR, "memcore"), { recursive: true }); return join(DATA_DIR, "memcore", "index.sqlite"); };
const withIndex = <T>(work: (index: MemoryIndex) => T): T => { const index = new MemoryIndex(corePath()); try { return work(index); } finally { index.close(); } };
/** messages.db on a handle of its own, as the offline step back and the hidden-rules command open it (not the server's database()). */
const withMessagesFile = <T>(work: (db: Db) => T): T => { const db = new DatabaseSync(join(DATA_DIR, "messages.db")); try { db.exec("PRAGMA busy_timeout=1000"); return work(db); } finally { db.close(); } };
const one = (file: string, sql: string) => { const db = new DatabaseSync(file); try { return db.prepare(sql).get(); } finally { db.close(); } };
const RECORD = { id: "r-site", version: 1, scopeId: "s-site", text: "the site driver note", deleted: false, at: 1 };
const CALL = { id: "call-site", vendorId: "v-site", revision: 1, assistantId: "a-site", createdAt: 1, status: "scheduled", language: "en", to: "+10000000000",
  goal: "g", details: "d", limits: "l" } as const;
/** A note brought over from 1.0.24 (its record is `legacy:<id>:<version>`), as memcore/legacy-v14.ts bringOverLegacyV14 writes it. */
const legacyNote = (core: Db, id: string) => core.prepare("INSERT INTO notes(id,bot,place,text,at,pinned,archived,kind,record,idem) VALUES(?,'bot-site','direct:bot-site','site words',0,0,0,'migrated',?,?)").run(`n-${id}`, `legacy:${id}:1`, `legacy:${id}:1`);
/** An owner's Forget of a whole source, as the 1.0.24 ledger in messages.db keeps it. */
const sourceForget = (db: Db, id: string, source: string) => db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES(?,'source',?,1,NULL,0,'owner-forget',0)").run(id, source);
/** A site that throws has committed nothing: no evidence, so the harness's evidence assertion is the one that fails. */
const landed = (work: () => unknown): boolean => { try { work(); return true; } catch { return false; } };

export const DRIVERS: Record<string, SiteDriver> = {
  "memcore/index.ts MemoryIndex.constructor#2": {
    conn: "own", why: "the memory core file is its own database (memcore/door.ts), not messages.db",
    // a core file from before lexical_keys: the first open backfills the keys in one transaction
    setup: () => { const db = new DatabaseSync(corePath()); try { db.exec("CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61'); INSERT INTO lexical VALUES('r-old',1,'old words')"); } finally { db.close(); } },
    run: () => { withIndex(() => undefined); return one(corePath(), "SELECT 1 AS ok FROM sqlite_schema WHERE name='lexical_keys'") && one(corePath(), "SELECT 1 AS ok FROM lexical_keys WHERE id='r-old'"); },
  },
  "memcore/index.ts MemoryIndex.atomic#1": {
    conn: "own", why: "the memory core file is its own database (memcore/door.ts), not messages.db",
    run: () => { withIndex(index => index.upsert([RECORD])); return one(corePath(), "SELECT 1 AS ok FROM entries WHERE id='r-site'"); },
  },
  "memcore/index.ts MemoryIndex.forget#1": {
    conn: "own", why: "the memory core file is its own database (memcore/door.ts), not messages.db",
    setup: () => withIndex(index => index.upsert([RECORD])),
    // a forget that throws has no evidence: the harness's evidence assertion is the one that fails
    run: () => { let removed = 0; try { removed = withIndex(index => index.forget(["r-site"]).entries); } catch { /* not landed */ } return removed === 1 && !one(corePath(), "SELECT 1 AS ok FROM entries WHERE id='r-site'"); },
  },
  "memcore/index.ts MemoryIndex.finishForget#1": {
    conn: "own", why: "the memory core file is its own database (memcore/door.ts), not messages.db",
    // a keyed forget whose answer was kept but not proven stored (the process stopped before `stored` was written): the repeat finishes it
    setup: () => withIndex(index => {
      index.upsert([RECORD]);
      index.forget(["r-site"], [], undefined, { key: "k-site", shape: "s-site", issued: Date.now() });
      index.database.exec("UPDATE forget_replay SET stored=0 WHERE key='k-site'");
    }),
    run: () => landed(() => withIndex(index => index.forgotBefore({ key: "k-site", shape: "s-site", issued: Date.now() }, { records: ["r-site"], notes: [] })))
      && one(corePath(), "SELECT 1 AS ok FROM forget_replay WHERE key='k-site' AND stored=1"),
  },
  "memcore/legacy-v14.ts keepForgetKeys#1": {
    conn: "own", why: "the source keys of the brought-over notes are kept in the memory core file, before the purge empties messages.db (purgeLegacyV14)",
    setup: (db: Db) => {
      withIndex(index => legacyNote(index.database, "r-site-key"));
      // the purge deletes this row, so the key can only come from the commit before it
      db.exec("PRAGMA foreign_keys=OFF"); try { db.exec("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES('r-site-key',1,'src-site',1,0,1)"); } finally { db.exec("PRAGMA foreign_keys=ON"); }
    },
    run: (db: Db) => landed(() => withIndex(index => purgeLegacyV14(index.database, db, DATA_DIR)))
      && one(corePath(), "SELECT 1 AS ok FROM legacy_forget_keys WHERE source_id='src-site' AND source_revision=1 AND record_id='r-site-key' AND record_version=1"),
  },
  "memcore/legacy-v14.ts classifyLegacyKeys#1": {
    conn: "own", why: "the one-time mark is written in the memory core file; messages.db is only read (memcore/door.ts openMemcore)",
    run: (db: Db) => landed(() => withIndex(index => classifyLegacyKeys(index.database, db))) && one(corePath(), "SELECT 1 AS ok FROM legacy_keys_kept WHERE one=1"),
  },
  "memcore/legacy-v14.ts holdUnkeyedLegacyNotes#1": {
    conn: "own", why: "the notes that can no longer name their source are archived in the memory core file (memcore/door.ts, memory/settings.ts)",
    setup: () => withIndex(index => { legacyNote(index.database, "r-site-hold"); index.database.exec(`${KEYS_LOST_SCHEMA}; INSERT INTO legacy_keys_lost(one,at) VALUES(1,1)`); }),
    run: () => landed(() => withIndex(index => holdUnkeyedLegacyNotes(index.database))) && one(corePath(), "SELECT 1 AS ok FROM notes WHERE id='n-r-site-hold' AND archived=1"),
  },
  "memcore/legacy-v14.ts reconcileForgottenSources#1": {
    conn: "own", why: "the applied source Forgets are marked in the memory core file; messages.db is only read (memcore/door.ts openMemcore)",
    setup: (db: Db) => { sourceForget(db, "t-site-seen", "src-site"); },
    run: (db: Db) => landed(() => withIndex(index => reconcileForgottenSources(index.database, db, () => {}))) && one(corePath(), "SELECT 1 AS ok FROM legacy_forget_seen WHERE tombstone_id='t-site-seen'"),
  },
  "memcore/legacy-v14.ts markLegacyPurgeOwed#1": {
    conn: "own", why: "the purge-owed mark is written in the memory core file (memcore/door.ts beforeForget)",
    run: () => { withIndex(index => markLegacyPurgeOwed(index.database)); return one(corePath(), "SELECT 1 AS ok FROM legacy_purge_owed"); },
  },
  "memcore/legacy-v14.ts bringOverLegacyV14#1": {
    conn: "own", why: "the bring-over commits in the memory core file; messages.db is only read (memcore/door.ts)",
    run: (db: Db) => { withIndex(index => bringOverLegacyV14(index.database, db)); return one(corePath(), "SELECT 1 AS ok FROM legacy_bring_over WHERE one=1"); },
  },
  "memcore/legacy-removal.ts removeCoveredLegacyNotes#1": {
    conn: "own", why: "the SR07 removal step commits in the memory core file; messages.db is the ledger and is only read (memcore/door.ts openMemcore, step-back.ts)",
    setup: (db: Db) => { db.exec("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('t-site-rm','record','r-site-rm',1,NULL,0,'owner-forget',0)"); },
    run: (db: Db) => {
      withIndex(index => {
        index.database.prepare("INSERT INTO notes(id,bot,place,text,at,pinned,archived,kind,record,idem) VALUES('n-site-rm','bot-site','direct:bot-site','site words',0,0,1,'migrated','legacy:r-site-rm:1','legacy:r-site-rm:1')").run();
        removeCoveredLegacyNotes(index.database, db);
      });
      return one(corePath(), "SELECT count(*) = 0 AS ok FROM notes WHERE record='legacy:r-site-rm:1'")?.ok;
    },
  },
  "memcore/re-upgrade.ts recordStepBackLines#1": {
    conn: "own", why: "the step back records its notebook lines in the memory core file (step-back.ts)",
    run: () => { withIndex(index => recordStepBackLines(index.database, "bot-site", ["kept line"], ["- exported line"])); return one(corePath(), "SELECT count(*) = 2 AS ok FROM step_back_lines WHERE bot='bot-site'")?.ok; },
  },
  "memcore/legacy-v14.ts purgeLegacyV14#1": {
    // the 1.0.24 copy is messages.db itself (memcore/door.ts passes database()): its content tables are emptied on the main handle
    conn: "main",
    setup: (db: Db) => { db.exec("INSERT INTO memory_record_lsn(id,version,created_lsn) VALUES('r-site',1,1)"); },
    commit: (db: Db) => withIndex(index => purgeLegacyV14(index.database, db, DATA_DIR)),
  },
  "skill-first-seen.ts recordSkillsSeen#1": {
    conn: "own", sharedEnd: "write-tx.ts endWrite#2", why: "skill first-seen keeps its own small database (skill-first-seen.db), never messages.db",
    // read back on a second handle: the map the entry returns comes from its own connection, which sees its own uncommitted rows
    run: () => recordSkillsSeen(["skill-site"], "1.0.26").get("skill-site")?.version === "before" && one(join(DATA_DIR, "skill-first-seen.db"), "SELECT 1 AS ok FROM first_seen WHERE id='skill-site'"),
  },
  "phone-calls/store.ts SqliteCallStore.atomic#1": {
    conn: "own", why: "phone calls keep their own database (index.ts startPhoneCalls opens phone-calls.db)",
    // an opener or a put that throws has no evidence: the harness's evidence assertion is the one that fails
    run: () => { try { const file = openSqlite(join(DATA_DIR, "phone-calls.db")); try { new SqliteCallStore(file).put(CALL as never); } finally { file.close(); } } catch { return false; } return one(join(DATA_DIR, "phone-calls.db"), "SELECT 1 AS ok FROM phone_calls WHERE id='call-site'"); },
  },
  "memcore/step-back.ts excludeFlaggedChats#1": {
    conn: "own", why: "the step back is offline (installation-recovery-command.ts) and opens messages.db on its own handle (step-back.ts stepBackMemcoreTo1024)",
    setup: () => { insertMessage("chat-off", { id: "m1", role: "user", kind: "text", text: "not this one", at: 1, memoryOff: true } as never); },
    run: () => withMessagesFile(own => excludeFlaggedChats(own)) === 1
      && one(join(DATA_DIR, "messages.db"), "SELECT 1 AS ok FROM memory_scope_bindings WHERE id='memory-owner-settings' AND intent LIKE '%chat-off%'"),
  },
  "memcore/step-back.ts stepBackMemcoreTo1024#1": {
    conn: "own", why: "the step back is offline (installation-recovery-command.ts) and opens the memory core file on its own handle",
    // an owner's source Forget this core has not applied yet reaches one brought-over note through its kept key
    setup: (db: Db) => {
      sourceForget(db, "t-site-back", "src-back");
      mkdirSync(dirname(memcoreFile(DATA_DIR)), { recursive: true });
      const index = new MemoryIndex(memcoreFile(DATA_DIR));
      try {
        legacyNote(index.database, "r-site-back");
        index.database.exec(`${FORGET_SEEN_SCHEMA}; ${FORGET_KEYS_SCHEMA}; INSERT INTO legacy_forget_keys(source_id,source_revision,record_id,record_version) VALUES('src-back',1,'r-site-back',1)`);
      } finally { index.close(); }
    },
    // the core file goes at the end; the note's id, forgotten in that commit, is kept as a tombstone in messages.db, which only it leaves
    run: () => { closeDatabase(); return landed(() => stepBackMemcoreTo1024(DATA_DIR)) && one(join(DATA_DIR, "messages.db"), "SELECT 1 AS ok FROM memory_tombstones WHERE target_id LIKE '%r-site-back%'"); },
  },
  "memory/deny-rule-migrate.ts inOwnTransaction#1": {
    // the production path: the step back to 13 from a current file runs the 14 -> 13 deny-rule step (schema.ts downgradeMemorySchema ->
    // denyRuleDowngrade14to13) in this helper's own transaction; the seeded deny point comes back as a 1.0.22 line mark and the schema 14
    // tables go, which only that commit leaves
    conn: "own", why: "the offline downgrade runs the memory step on its own handle (installation-memory-downgrade.ts:479, :580)",
    setup: (db: Db) => { db.exec("INSERT INTO memory_revoke_audience(revoke_id) VALUES(77); INSERT INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES('t-deny',1,77,1,'site')"); },
    run: () => offline(13, file => file.prepare("SELECT 1 AS ok FROM memory_deny_line WHERE thread_id='t-deny' AND lsn=1 AND revoke_id=77").get()?.ok === 1
      && DENY_RULE_ADDED_TABLES.every(name => !file.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))),
  },
  "memory/reset-hidden-rules.ts inTransaction#1": {
    // the hidden one-time clean-up: SWEEP clears the pending row no job owns, then the cover rows, then bumps the deny generation, each in
    // its own transaction through the same helper
    conn: "own", why: "the hidden-rules command is offline and opens messages.db on its own handle (memory-reset-hidden-rules.ts)",
    setup: (db: Db) => { db.exec("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('t-orphan',1,999)"); },
    // a clean-up that throws has no evidence: the harness's evidence assertion is the one that fails
    run: () => { let cleared = 0; try { cleared = withMessagesFile(own => resetHiddenRules(own, { forgottenMessages: () => undefined } as never).orphansCleared); } catch { /* not landed */ } return cleared === 1
        && !one(join(DATA_DIR, "messages.db"), "SELECT 1 AS ok FROM memory_deny_pending WHERE thread_id='t-orphan'"); },
  },
};
