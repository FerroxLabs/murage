// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer: store-patchbot owns structural roster revisions. Consumer: recall-scope owns this durable fence and derived views.
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { beginWrite, endWrite, undoWrite } from '../write-tx.ts';
import { onWakeInstall } from './wake.ts';

/** Derived data only. The original scopes, evidence and grants remain authority. */
// The storage charge of one derived table: every row costs 512 bytes (a term row also its term), counted in memory_recall_storage.
function storageTriggers(table:string):string {
 const cost=(row:string)=>table==='memory_recall_view_terms'?`(512+4*length(CAST(${row}.term AS BLOB)))`: '512';
 return `CREATE TRIGGER IF NOT EXISTS ${table}_storage_i BEFORE INSERT ON ${table} BEGIN
 SELECT CASE WHEN (SELECT bytes FROM memory_recall_storage WHERE id=1)+${cost('NEW')}>536870912 THEN RAISE(ABORT,'MEMORY_RECALL_STORAGE_LIMIT') END;
 UPDATE memory_recall_storage SET bytes=bytes+${cost('NEW')} WHERE id=1; END;
 CREATE TRIGGER IF NOT EXISTS ${table}_storage_d AFTER DELETE ON ${table} BEGIN UPDATE memory_recall_storage SET bytes=bytes-${cost('OLD')} WHERE id=1; END;`;
}
export const RECALL_VIEW_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_recall_epoch(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,projection_floor INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO memory_recall_epoch(id,epoch) VALUES(1,0);
CREATE TABLE IF NOT EXISTS memory_recall_roster_proof(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_recall_thread_readers(view_id TEXT NOT NULL,generation TEXT NOT NULL,eligible INTEGER NOT NULL,PRIMARY KEY(view_id,generation)) WITHOUT ROWID;
${['INSERT','UPDATE','DELETE'].map(event=>{
 const rows=event==='UPDATE'?['OLD','NEW']:[event==='DELETE'?'OLD':'NEW'];
 return `CREATE TRIGGER IF NOT EXISTS memory_recall_roster_proof_${event.toLowerCase()} AFTER ${event} ON memory_scope_bindings WHEN ${rows.map(row=>`${row}.id='memory-roster-policy'`).join(' OR ')} BEGIN DELETE FROM memory_recall_roster_proof; END;`;
}).join('\n')}
CREATE TABLE IF NOT EXISTS memory_recall_views(view_id TEXT NOT NULL,generation TEXT NOT NULL,authority_epoch INTEGER NOT NULL,roster_revision INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('building','ready')),scope_count INTEGER NOT NULL,digest TEXT NOT NULL,room_reader INTEGER NOT NULL,watermark INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(view_id,generation)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_recall_contexts(context_key TEXT PRIMARY KEY,view_id TEXT NOT NULL,generation TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_context_view ON memory_recall_contexts(view_id,generation);
CREATE TABLE IF NOT EXISTS memory_recall_view_scopes(view_id TEXT NOT NULL,generation TEXT NOT NULL,scope_id TEXT NOT NULL,lineage_only INTEGER NOT NULL DEFAULT 0,person_scope INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(view_id,generation,scope_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_scopes_reverse ON memory_recall_view_scopes(scope_id,view_id,generation);
CREATE TABLE IF NOT EXISTS memory_recall_view_records(view_id TEXT NOT NULL,generation TEXT NOT NULL,record_id TEXT NOT NULL,version INTEGER NOT NULL,sequence INTEGER NOT NULL,kind TEXT NOT NULL,pinned INTEGER NOT NULL,state TEXT NOT NULL,scope_id TEXT NOT NULL,PRIMARY KEY(view_id,generation,record_id,version)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_records_recent ON memory_recall_view_records(view_id,generation,sequence DESC,record_id,version);
CREATE INDEX IF NOT EXISTS memory_recall_records_pins ON memory_recall_view_records(view_id,generation,pinned,state,record_id,version);
CREATE INDEX IF NOT EXISTS memory_recall_records_kind ON memory_recall_view_records(view_id,generation,kind,record_id,version);
CREATE TABLE IF NOT EXISTS memory_recall_view_terms(view_id TEXT NOT NULL,generation TEXT NOT NULL,term TEXT NOT NULL,sequence INTEGER NOT NULL,record_id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(view_id,generation,term,sequence,record_id,version)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_terms_record ON memory_recall_view_terms(view_id,generation,record_id,version,term);
CREATE INDEX IF NOT EXISTS memory_recall_terms_source ON memory_recall_view_terms(record_id,version,view_id,generation,term,sequence);
CREATE TABLE IF NOT EXISTS memory_recall_view_pending(view_id TEXT NOT NULL,generation TEXT NOT NULL,sequence INTEGER NOT NULL,record_id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(view_id,generation,sequence,record_id,version)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_pending_record ON memory_recall_view_pending(view_id,generation,record_id,version);
CREATE TABLE IF NOT EXISTS memory_recall_view_jobs(view_id TEXT NOT NULL,generation TEXT NOT NULL,sequence INTEGER NOT NULL,job_id TEXT NOT NULL,PRIMARY KEY(view_id,generation,sequence,job_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_recall_jobs_id ON memory_recall_view_jobs(view_id,generation,job_id);
CREATE TABLE IF NOT EXISTS memory_recall_contains(view_id TEXT NOT NULL,generation TEXT NOT NULL,prior_view_id TEXT NOT NULL,prior_generation TEXT NOT NULL,PRIMARY KEY(view_id,generation,prior_view_id,prior_generation)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_recall_excluded(thread_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_recall_changes(sequence INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,object_id TEXT NOT NULL,version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memory_recall_change_cover(id INTEGER PRIMARY KEY CHECK(id=1),sequence INTEGER NOT NULL,lo_id TEXT NOT NULL,lo_version INTEGER NOT NULL,hi_id TEXT NOT NULL,hi_version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memory_recall_storage(id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL CHECK(bytes>=0));
INSERT OR IGNORE INTO memory_recall_storage VALUES(1,0);
CREATE TRIGGER IF NOT EXISTS memory_recall_change_trim AFTER INSERT ON memory_recall_changes BEGIN
 UPDATE memory_recall_epoch SET projection_floor=max(projection_floor,NEW.sequence-1000000) WHERE id=1;
 DELETE FROM memory_recall_changes WHERE sequence=NEW.sequence-1000000; END;
${['memory_recall_view_scopes','memory_recall_view_records','memory_recall_view_terms','memory_recall_view_pending','memory_recall_view_jobs','memory_recall_contains'].map(storageTriggers).join('\n')}
CREATE TRIGGER IF NOT EXISTS memory_recall_record_i AFTER INSERT ON memory_records BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',NEW.id,NEW.version); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_record_u AFTER UPDATE ON memory_records BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',OLD.id,OLD.version); INSERT INTO memory_recall_changes(kind,object_id,version) SELECT 'record',NEW.id,NEW.version WHERE NEW.id IS NOT OLD.id OR NEW.version IS NOT OLD.version; END;
CREATE TRIGGER IF NOT EXISTS memory_recall_record_d AFTER DELETE ON memory_records BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',OLD.id,OLD.version); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_job_i AFTER INSERT ON memory_jobs BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('job',NEW.id,0); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_job_u AFTER UPDATE ON memory_jobs BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('job',NEW.id,0); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_job_d AFTER DELETE ON memory_jobs BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('job',OLD.id,0); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_projection_i AFTER INSERT ON memory_projection_receipts BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',NEW.record_id,NEW.record_version); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_projection_u AFTER UPDATE OF record_id,record_version,lexical_status ON memory_projection_receipts WHEN OLD.record_id IS NOT NEW.record_id OR OLD.record_version IS NOT NEW.record_version OR OLD.lexical_status IS NOT NEW.lexical_status AND NOT EXISTS(SELECT 1 FROM memory_recall_change_cover c WHERE c.id=1 AND c.sequence=(SELECT max(sequence) FROM memory_recall_changes) AND (NEW.record_id,NEW.record_version)>=(c.lo_id,c.lo_version) AND (NEW.record_id,NEW.record_version)<=(c.hi_id,c.hi_version)) BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',NEW.record_id,NEW.record_version); INSERT INTO memory_recall_changes(kind,object_id,version) SELECT 'record',OLD.record_id,OLD.record_version WHERE OLD.record_id IS NOT NEW.record_id OR OLD.record_version IS NOT NEW.record_version; END;
CREATE TRIGGER IF NOT EXISTS memory_recall_projection_d AFTER DELETE ON memory_projection_receipts BEGIN INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',OLD.record_id,OLD.record_version); END;
${['INSERT','UPDATE','DELETE'].map(event=>`CREATE TRIGGER IF NOT EXISTS memory_recall_scope_${event.toLowerCase()} AFTER ${event} ON memory_scopes BEGIN UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1; END;`).join('\n')}
${['INSERT','UPDATE','DELETE'].map(event=>{
 const rows=event==='UPDATE'?['OLD','NEW']:[event==='DELETE'?'OLD':'NEW'];
 const relevant=rows.map(row=>`(${row}.id IN ('memory-owner-settings','memory-roster-policy') OR ${row}.subject_type IN ('human-thread','human-binding','room','bot','person'))`).join(' OR ');
 return `CREATE TRIGGER IF NOT EXISTS memory_recall_binding_${event.toLowerCase()} AFTER ${event} ON memory_scope_bindings WHEN ${relevant} BEGIN
 UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1;
 DELETE FROM memory_recall_excluded;
 INSERT INTO memory_recall_excluded SELECT DISTINCT CAST(e.value AS TEXT) FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings'; END;`;
}).join('\n')}
CREATE TRIGGER IF NOT EXISTS memory_recall_binding_replace BEFORE INSERT ON memory_scope_bindings
 WHEN NEW.id IN ('memory-owner-settings','memory-roster-policy') OR NEW.subject_type IN ('human-thread','human-binding','room','bot','person')
 OR EXISTS(SELECT 1 FROM memory_scope_bindings previous WHERE previous.id=NEW.id AND previous.subject_type IN ('human-thread','human-binding','room','bot','person'))
 BEGIN UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS memory_recall_membership_i BEFORE INSERT ON memory_recall_view_scopes WHEN EXISTS(SELECT 1 FROM memory_recall_views WHERE view_id=NEW.view_id AND generation=NEW.generation AND state='ready') BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECALL_MEMBERSHIP'); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_membership_u BEFORE UPDATE ON memory_recall_view_scopes WHEN EXISTS(SELECT 1 FROM memory_recall_views WHERE (view_id=NEW.view_id AND generation=NEW.generation OR view_id=OLD.view_id AND generation=OLD.generation) AND state='ready') BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECALL_MEMBERSHIP'); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_membership_d BEFORE DELETE ON memory_recall_view_scopes WHEN EXISTS(SELECT 1 FROM memory_recall_views WHERE view_id=OLD.view_id AND generation=OLD.generation AND state='ready') BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECALL_MEMBERSHIP'); END;
CREATE TRIGGER IF NOT EXISTS memory_recall_meta AFTER UPDATE OF policy_revision,deletion_epoch ON memory_meta WHEN OLD.policy_revision!=NEW.policy_revision OR OLD.deletion_epoch!=NEW.deletion_epoch BEGIN UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1; END;
`;
let expected: Map<string,{type:string;name:string;tbl_name:string;sql:string|null}> | undefined;
export function recallSchemaObjects() {
  if (expected) return expected;
  const db = openSqlite(':memory:');
  try {
    // Triggers need target tables; only the named derived objects are registered.
    db.exec(`CREATE TABLE memory_scopes(id,kind,owner_key); CREATE TABLE memory_scope_bindings(id,subject_type,intent);
      CREATE TABLE memory_records(id,version); CREATE TABLE memory_jobs(id); CREATE TABLE memory_projection_receipts(record_id,record_version,lexical_status);
      CREATE TABLE memory_meta(policy_revision,deletion_epoch);`);
    db.exec(RECALL_VIEW_SCHEMA);
    expected = new Map((db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name LIKE 'memory_recall_%' OR tbl_name LIKE 'memory_recall_%'").all() as unknown as Array<{type:string;name:string;tbl_name:string;sql:string|null}>).map(row=>[row.name,row]));
    return expected;
  } finally { db.close(); }
}
/** The pending table stays exactly as 1.0.19 shipped it and is still written (recall-view.ts projectRecord), though the pending page reads the
 * receipts' own index (recall-view-index.ts): 1.0.19 refuses a file without it (MEMORY_SCHEMA_UNSUPPORTED, then its restore page), and a
 * 1.0.19 that opens a view built here reads that table. Retiring it waits for a release that bumps MEMORY_SCHEMA_VERSION. */
export const RECALL_PENDING_OBJECTS=['memory_recall_view_pending','memory_recall_pending_record','memory_recall_view_pending_storage_i','memory_recall_view_pending_storage_d'] as const;
/** A 1.0.20 candidate build dropped the pending table. Such a file gets it back empty, and every view goes stale in the same step (the
 * authority epoch moves), so no reader of either release trusts a view whose pending rows were never written. Whole or not at all. */
function restoreDroppedPending(db: DatabaseSync): boolean {
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_view_pending'").get()
    || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_epoch'").get())return false;
  beginWrite(db, 'recall_pending_restore');
  try {
    db.exec(RECALL_VIEW_SCHEMA);
    db.exec('UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1');
    endWrite(db, 'recall_pending_restore');
  } catch(error) { undoWrite(db, 'recall_pending_restore');throw error; }
  return true;
}
/** mem-f1 (MEMAUDIT F1, 1.0.21). A view stores a job as (job rowid, job id) and reads its conversation through the job's source. A lease,
 * a heartbeat, a settle or a cancel changes none of those, yet memory_recall_job_u journaled every one of them, and every view then read
 * each row: about half of a turn's journal. The persisted trigger keeps its exact text (1.0.19 and 1.0.20 refuse a file whose recall
 * objects differ, MEMORY_SCHEMA_UNSUPPORTED), so the guard is connection-local, like the other temp fences:
 *   - before a job UPDATE that keeps the row, the id and the source, the job id is noted;
 *   - the journal insert that the persisted trigger then makes for exactly that job is dropped (RAISE(IGNORE) abandons that one insert and
 *     nothing else; the UPDATE itself goes on), and the note is cleared, so it lets one row through for one update, never more;
 *   - a job INSERT or DELETE, or an UPDATE that moves the job to another source or id, clears the note first, so those are always journaled.
 * A connection without the guard (another process, an older build) journals every update as before, which the consumer still accepts. */
export const RECALL_JOB_GUARD=`
CREATE TEMP TABLE IF NOT EXISTS recall_job_same(id INTEGER PRIMARY KEY CHECK(id=1),job_id TEXT);
INSERT OR IGNORE INTO recall_job_same VALUES(1,NULL);
CREATE TEMP TRIGGER IF NOT EXISTS recall_job_same_u BEFORE UPDATE ON main.memory_jobs BEGIN
 UPDATE recall_job_same SET job_id=CASE WHEN OLD.rowid IS NEW.rowid AND OLD.id IS NEW.id AND OLD.source_id IS NEW.source_id THEN NEW.id END WHERE id=1; END;
CREATE TEMP TRIGGER IF NOT EXISTS recall_job_same_i BEFORE INSERT ON main.memory_jobs BEGIN UPDATE recall_job_same SET job_id=NULL WHERE id=1 AND job_id IS NOT NULL; END;
CREATE TEMP TRIGGER IF NOT EXISTS recall_job_same_d BEFORE DELETE ON main.memory_jobs BEGIN UPDATE recall_job_same SET job_id=NULL WHERE id=1 AND job_id IS NOT NULL; END;
CREATE TEMP TRIGGER IF NOT EXISTS recall_job_same_c BEFORE INSERT ON main.memory_recall_changes
 WHEN NEW.kind='job' AND NEW.version=0 AND NEW.object_id IS (SELECT job_id FROM recall_job_same WHERE id=1) BEGIN
 UPDATE recall_job_same SET job_id=NULL WHERE id=1; SELECT RAISE(IGNORE); END;
`;
/** 1.0.25: the job guard is the only connection-local recall object left. The old-scope notes, the view charge counters and the reclaim
 *  wake triggers fed the applier and the reclaimer, which are deleted: nothing would drain them (Astra d1930da1ec). */
export function ensureRecallJobGuard(db: DatabaseSync): void {
  if(Number(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('memory_jobs','memory_recall_changes')").get()!.n)===2)db.exec(RECALL_JOB_GUARD);
}
// M0, lane A's part: the schema pass of an open runs before the bus is installed, so lane A's TEMP objects are (re)installed by the bus's
// own open hook, on every open (they die with the handle). No scan: two catalogue reads and IF NOT EXISTS statements.
onWakeInstall(db=>{ensureRecallJobGuard(db);});
/** Owners: q1025-del-recallview (this purge and its mark); the schema-14 step below = q1023-oneindex. Rulings = MAIN.
 * The mark is a row in transcript_index_state (the per-file progress table older releases already carry and ignore by name); its
 * `skipped` column 1 makes a 1.0.23/1.0.24 that opens the file after a step back warm-active-only (it builds a view only for a reader
 * that asks). The `recall_built_1022:` notes of older builds are cleared with the views. */
export const RECALL_UPGRADE_MARK='recall_views_1022';
const BUILT='recall_built_1022:';
export const RECALL_DERIVED_TABLES=['memory_recall_view_terms','memory_recall_view_records','memory_recall_view_pending','memory_recall_view_jobs',
  'memory_recall_view_scopes','memory_recall_contains','memory_recall_thread_readers','memory_recall_contexts','memory_recall_views'] as const;
/** Most term-row bytes one purge transaction deletes when the open runs in no caller transaction (DESIGN-WRITESTORM A2 rig rule). */
export const RECALL_PURGE_CHUNK_BYTES=16*1024*1024;
let purgeChunkBytes=RECALL_PURGE_CHUNK_BYTES,purgeChunkObserver:((rows:number,bytes:number)=>void)|undefined;
export function setRecallPurgeChunkBytesForTest(bytes?: number): void { purgeChunkBytes=bytes??RECALL_PURGE_CHUNK_BYTES; }
export function onRecallPurgeChunkForTest(observer?: (rows:number,bytes:number)=>void): void { purgeChunkObserver=observer; }
const TERM_KEY='view_id,generation,term,sequence,record_id,version';
const TERM_BYTES='length(CAST(view_id AS BLOB))+length(CAST(generation AS BLOB))+length(CAST(term AS BLOB))+length(CAST(record_id AS BLOB))+16';
/** Whether any view table holds a row (the open's purge below has work). */
export function leftoverRecallViews(db: DatabaseSync): boolean {
  return RECALL_DERIVED_TABLES.some(table=>db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
}
/** 1.0.25 builds and maintains no per-thread recall view, so ANY row in a view table is a leftover: a 1.0.23/1.0.24 new-install file
 *  (views built and marked by that release, which the 1.0.22 drop kept), a room view, or views an older build wrote after a step back.
 *  (DESIGN-WRITESTORM A2 + A3, the purge of fix/1024-wsA-opus aacc574b02.) They go whole at every writable open that finds one, Forget
 *  work owed or not, in the secure form the schema-14 step shipped (dropRecallViewsAtSchema14: EVERY term row deleted with secure_delete
 *  ON, then the tables dropped and recreated empty, meter 0, built notes cleared, mark skipped=1), so no word of a record live now and
 *  forgotten later stays in a freed page. Outside a caller transaction the term delete is cut into key-range chunks of at most
 *  RECALL_PURGE_CHUNK_BYTES (a single row over the bound is a chunk of its own), each committed on its own (a crash between chunks leaves the rest for the next open; nothing reads the views
 *  meanwhile); the last chunk, the drop and the mark share one transaction. A file with nothing to drop only gets the mark (once).
 *  Read-only opens change nothing. Returns the pages freed (0 if none). */
export function dropLeftoverRecallViews(db: DatabaseSync): number|undefined {
  if(Number((db.prepare('PRAGMA query_only').get() as {query_only?:number}|undefined)?.query_only??0))return undefined;
  db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID");
  if(!leftoverRecallViews(db)) {
    const mark=db.prepare('SELECT done,skipped FROM transcript_index_state WHERE name=?').get(RECALL_UPGRADE_MARK) as {done?:number;skipped?:number}|undefined;
    if(Number(mark?.done)!==1 || Number(mark?.skipped)!==1)
      db.prepare('INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,1) ON CONFLICT(name) DO UPDATE SET done=1,skipped=1').run(RECALL_UPGRADE_MARK);
    return 0;
  }
  const secure=Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0);
  const restore=()=>db.exec(`PRAGMA secure_delete=${secure===2?'FAST':secure?'ON':'OFF'}`);
  const free=()=>Number((db.prepare('PRAGMA freelist_count').get() as {freelist_count?:number}|undefined)?.freelist_count??0);
  const before=free();
  if(!db.isTransaction) {
    const chunk=db.prepare(`SELECT ${TERM_KEY},run FROM (SELECT ${TERM_KEY},sum(${TERM_BYTES}) OVER (ORDER BY ${TERM_KEY}) AS run
      FROM (SELECT * FROM memory_recall_view_terms ORDER BY ${TERM_KEY} LIMIT 262144)) WHERE run<=? ORDER BY run DESC LIMIT 1`);
    const first=db.prepare(`SELECT ${TERM_KEY},${TERM_BYTES} AS run FROM memory_recall_view_terms ORDER BY ${TERM_KEY} LIMIT 1`);
    const after=db.prepare(`SELECT 1 FROM memory_recall_view_terms WHERE (${TERM_KEY})>(?,?,?,?,?,?) LIMIT 1`);
    const cut=db.prepare(`DELETE FROM memory_recall_view_terms WHERE (${TERM_KEY})<=(?,?,?,?,?,?)`);
    for(;;) {
      // one row over the bound goes alone in its own chunk (the smallest unit), so the rest stays chunked and the final transaction bounded
      const last=(chunk.get(purgeChunkBytes)??first.get()) as Record<string,string|number>|undefined;
      if(!last)break; // empty
      const key=[last.view_id,last.generation,last.term,last.sequence,last.record_id,last.version];
      if(!after.get(...key))break; // what is left fits one chunk: it goes with the drop
      db.exec('BEGIN IMMEDIATE');
      try {db.exec('PRAGMA secure_delete=ON');let rows=0;try{rows=Number(cut.run(...key).changes);}finally{restore();}db.exec('COMMIT');purgeChunkObserver?.(rows,Number(last.run));}
      catch(error){try{db.exec('ROLLBACK');}catch{/* already rolled back */}throw error;}
    }
  }
  beginWrite(db, 'recall_purge');
  try {
    dropRecallViewsAtSchema14(db);
    const freed=Math.max(0,free()-before);
    db.prepare('UPDATE transcript_index_state SET cursor=? WHERE name=?').run(freed,RECALL_UPGRADE_MARK);
    endWrite(db, 'recall_purge');
    return freed;
  } catch(error) {
    try {undoWrite(db, 'recall_purge');} catch { /* no savepoint left */ }
    throw error;
  }
}
/** 13 -> 14 (q1023-oneindex; MAIN: the shared bump 14 is q1023-denyrule's and oneindex adds its step to the same migration). Runs inside
 *  the one schema transaction of migrateMemorySchema, after denyRuleUpgradeRows. Recall reads the one shared index through the computed
 *  scope set (oneindex.ts), so every per-view copy goes in that transaction, forget work owed or not (the 1.0.22 dropLeftoverRecallViews waited while
 *  a walk is owed; a 1.0.22 file with a stuck revoke queue never dropped them). PRIVACY: while a forget's walk is owed its words cannot be
 *  told apart from live ones, so EVERY term row is deleted with secure_delete ON (freed pages zeroed) before the tables drop; the other
 *  derived tables hold ids only. The tables come back empty, the storage meter reads 0 and the upgrade mark is written with skipped=1
 *  (warm-active-only: a view is built only for a reader that asks). A crash before the commit leaves the file at 13 with its views. */
export function dropRecallViewsAtSchema14(db: DatabaseSync): { terms: number; views: number } {
  if(!db.isTransaction)throw new Error('MEMORY_RECALL_DROP_NO_TRANSACTION');
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_views'").get())return { terms: 0, views: 0 };
  const secure=Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0);
  const restore=()=>db.exec(`PRAGMA secure_delete=${secure===2?'FAST':secure?'ON':'OFF'}`);
  const free=()=>Number((db.prepare('PRAGMA freelist_count').get() as {freelist_count?:number}|undefined)?.freelist_count??0);
  const before=free(),views=Number((db.prepare('SELECT count(*) AS n FROM memory_recall_views').get() as {n:number}).n);
  let terms=0;
  db.exec('PRAGMA secure_delete=ON');
  try {terms=Number(db.prepare('DELETE FROM memory_recall_view_terms').run().changes);for(const table of RECALL_DERIVED_TABLES)db.exec(`DROP TABLE IF EXISTS ${table}`);}
  finally {restore();}
  db.exec(RECALL_VIEW_SCHEMA);
  db.exec('UPDATE memory_recall_storage SET bytes=0 WHERE id=1');
  db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID");
  db.prepare('DELETE FROM transcript_index_state WHERE name>=? AND name<?').run(BUILT,BUILT.slice(0,-1)+';');
  db.prepare('INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,?,1)').run(RECALL_UPGRADE_MARK,Math.max(0,free()-before));
  return { terms, views };
}
export function ensureRecallViewSchema(db: DatabaseSync) {
  if(!restoreDroppedPending(db))db.exec(RECALL_VIEW_SCHEMA);
  dropLeftoverRecallViews(db);
  ensureRecallJobGuard(db);
  db.exec(`INSERT OR IGNORE INTO memory_recall_excluded SELECT DISTINCT CAST(e.value AS TEXT) FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings'`);
}
/** One change row of kind 'receipts' stands for a producer chunk of receipt flips (FIX3-DESIGN, MAIN 2026-11-17T00:49Z). It names the chunk's
 * receipt key range [lo,hi] (SQLite order) and the highest receipt rowid at the time; the consumer re-checks every receipt in that range up to
 * that rowid, which covers every member. It is used only when the range holds at most RECALL_CHANGE_SET receipts (one bounded seek to count);
 * otherwise the chunk's flips log one row each as before. In the caller's transaction: the range row, the one-row cover naming its sequence,
 * the chunk's updates, then the cover leaves. projection_u skips a flip only inside the range and only while the cover names the newest
 * change row, so any other change ends the coalescing (fail closed). */
export const RECALL_CHANGE_SET=256;
export function coverReceiptChanges(db: DatabaseSync,members: ReadonlyArray<readonly [string,number]>,run: ()=>void): void {
  if(!members.length){run();return;}
  if(members.length>RECALL_CHANGE_SET)throw new Error('MEMORY_RECALL_CHANGE_SET_TOO_LARGE');
  const json=JSON.stringify(members.map(([id,version])=>[id,version]));
  const bound=(order:'ASC'|'DESC')=>db.prepare(`SELECT CAST(json_extract(value,'$[0]') AS TEXT) AS id,CAST(json_extract(value,'$[1]') AS INTEGER) AS version FROM json_each(?) ORDER BY 1 ${order},2 ${order} LIMIT 1`).get(json) as {id:string;version:number};
  const lo=bound('ASC'),hi=bound('DESC');
  const held=Number(db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM memory_projection_receipts WHERE (record_id,record_version)>=(?,?) AND (record_id,record_version)<=(?,?) LIMIT ?)').get(lo.id,lo.version,hi.id,hi.version,RECALL_CHANGE_SET+1)!.n);
  if(held>RECALL_CHANGE_SET){run();return;}
  const ceiling=Number(db.prepare('SELECT coalesce(max(rowid),0) AS n FROM memory_projection_receipts').get()!.n);
  const sequence=Number(db.prepare("INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('receipts',?,?)").run(JSON.stringify([lo.id,lo.version,hi.id,hi.version,ceiling]),held).lastInsertRowid);
  db.prepare('INSERT OR REPLACE INTO memory_recall_change_cover VALUES(1,?,?,?,?,?)').run(sequence,lo.id,lo.version,hi.id,hi.version);
  try { run(); }
  finally { db.prepare('DELETE FROM memory_recall_change_cover').run(); }
}
export function dropRecallViewSchema(db: DatabaseSync): boolean {
  const objects=new Map([...recallSchemaObjects(),...recallExternalObjects()]);
  const present=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_recall_epoch'").get();
  for (const row of objects.values()) if (row.type==='trigger') db.exec(`DROP TRIGGER IF EXISTS ${row.name}`);
  for (const row of [...objects.values()].reverse()) if (row.type==='table') db.exec(`DROP TABLE IF EXISTS ${row.name}`);
  return present;
}

/** Additional structural inputs are application tables initialized after the memory schema. */
export const RECALL_EXTERNAL_SCHEMA=['team_identities','project_settings'].flatMap(table=>['INSERT','UPDATE','DELETE'].map(event=>
  `CREATE TRIGGER IF NOT EXISTS memory_recall_external_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN UPDATE memory_recall_epoch SET epoch=epoch+1 WHERE id=1; END;`)).join('\n');
let external: ReturnType<typeof recallSchemaObjects> | undefined;
export function recallExternalObjects(): ReturnType<typeof recallSchemaObjects> {
  if(external)return external;
  const db=openSqlite(':memory:');
  try {db.exec('CREATE TABLE team_identities(id);CREATE TABLE project_settings(id);CREATE TABLE memory_recall_epoch(id,epoch);');db.exec(RECALL_EXTERNAL_SCHEMA);
    return external=new Map((db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name LIKE 'memory_recall_external_%'").all() as unknown as Array<{type:string;name:string;tbl_name:string;sql:string|null}>).map(row=>[row.name,row]));
  } finally {db.close();}
}
export function ensureExternalRecallEpoch(db: DatabaseSync): void {if(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_recall_epoch'").get())db.exec(RECALL_EXTERNAL_SCHEMA);}
