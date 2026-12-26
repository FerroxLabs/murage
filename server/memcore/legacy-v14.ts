// 1.0.25 memory core: the frozen 1.0.24 (rc14b, memory format 15) reader, the bring-over of its live records into notes, and the purge
// of the rollback copy (DESIGN-MEMRAW-1025 section 9 steps 2 and 4).
// Owners: this file = lane q1025-memraw-migrate; its callers (door.ts openMemcore, the forget doors, the recovery command) = lane
// q1025-memraw-migrate until the cutover lane (q1025-memraw-cutover) moves them. The legacy layer (server/memory) is NOT imported:
// it is deleted bucket by bucket by the cutover, and this reader must keep reading a 1.0.24 file after that.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { directPlace, sharedPlace, WORKSPACE_PLACE } from "./places.ts";
import { redactSecretsInText } from "../redact.ts";
import { foldLogWithin } from "../sqlite-checkpoint.ts";
import { FORGET_KEYS_SCHEMA } from "./legacy-removal.ts";
import { BUMP_EPOCH_SQL } from "./note-store.ts";

/** "Live" as 1.0.24 read it: server/memory/eligibility.ts CURRENT_MEMORY AND REACHABLE_RECORD at 55df47ee8c, expanded and frozen
 * (a guard row in legacy-v14.test.ts compares it with the live text while server/memory still exists). Alias r = memory_records. */
export const LEGACY_V14_LIVE_SQL = "r.kind NOT IN ('continuity-brief','commitment','self-trait','relation','pip-proposal','pip-counter','concern','episode') AND r.state='active' AND NOT EXISTS(SELECT 1 FROM memory_checkpoint_members cm WHERE cm.record_id=r.id AND NOT EXISTS(SELECT 1 FROM memory_checkpoint_heads ch WHERE ch.family_id=cm.family_id AND ch.record_id=r.id AND ch.record_version=r.version AND ch.state='active')) AND NOT (EXISTS (SELECT 1 FROM memory_deny) AND EXISTS (SELECT 1 FROM memory_deny dn WHERE dn.kind='scope' AND dn.id=r.scope_id)) AND NOT EXISTS (\n  SELECT 1 FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id\n  WHERE e.record_id=r.id AND e.record_version=r.version AND (s.state!='active' OR s.revision!=e.source_revision OR ((EXISTS (SELECT 1 FROM memory_deny) AND (EXISTS (SELECT 1 FROM memory_deny dn WHERE dn.kind='thread' AND dn.id=s.thread_id) OR EXISTS (SELECT 1 FROM memory_deny dn WHERE dn.kind='scope' AND dn.id=s.scope_id))) OR (EXISTS (SELECT 1 FROM branch_change) AND EXISTS (SELECT 1 FROM branch_change bc WHERE bc.thread_id=s.thread_id)) OR (s.kind='bring-in' AND EXISTS (\n  SELECT 1 FROM memory_source_versions ov, json_each(ov.payload,'$.broughtFrom.sources') oj LEFT JOIN memory_sources o ON o.id=json_extract(oj.value,'$.id')\n  WHERE ov.source_id=s.id AND ov.revision=s.revision AND (o.id IS NULL OR o.state='deleted'\n    OR EXISTS (SELECT 1 FROM memory_tombstones ot WHERE ot.target_type='source' AND ot.target_id=o.id AND (ot.revision IS NULL OR ot.revision=json_extract(oj.value,'$.revision')))\n    OR (EXISTS (SELECT 1 FROM memory_deny) AND (EXISTS (SELECT 1 FROM memory_deny dn WHERE dn.kind='thread' AND dn.id=o.thread_id) OR EXISTS (SELECT 1 FROM memory_deny dn WHERE dn.kind='scope' AND dn.id=o.scope_id))))))))) AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND (t.revision IS NULL OR t.revision=r.version))\n  AND (r.assertion='owner-statement' OR EXISTS (SELECT 1 FROM memory_evidence ev WHERE ev.record_id=r.id AND ev.record_version=r.version))";

/** A chat the owner excluded in 1.0.24 (memory settings, excludedThreadIds) gives no note, whatever its records say (fail closed). */
const EXCLUDED_SOURCE_SQL = `EXISTS (SELECT 1 FROM memory_evidence xe JOIN memory_sources xs ON xs.id=xe.source_id, memory_scope_bindings b, json_each(b.intent,'$.excludedThreadIds') x
  WHERE xe.record_id=r.id AND xe.record_version=r.version AND b.id='memory-owner-settings' AND x.value=xs.thread_id)`;

/** q1026-ownerholdfix (MAIN-RULING :33425 (4)): a record resting on an owner-masked reply (messages.json ownerMasked: the owner's own words
 * of a reply every other audience reads as withheld, store.ts) gives no note: a note carries no evidence row, so no reader rule could hold
 * it back afterwards (a thread checkpoint quotes the reply as working notes). So does every record derived from one (memory_derivations: a
 * Copy to, memory/settings.ts promote, carries the words with no evidence of its own), as the reader rule walks that chain
 * (memory/replay-lineage.ts recordRestsOnWithheldMessageWork). Fail closed, whatever audience later reads the note. */
const OWNER_MASKED_RECORDS_SQL = `WITH RECURSIVE masked(id,version) AS (
    SELECT me.record_id,me.record_version FROM memory_evidence me JOIN memory_sources ms ON ms.id=me.source_id JOIN messages mm ON mm.thread_id=ms.thread_id AND mm.id=ms.message_id
    WHERE json_extract(mm.json,'$.ownerMasked')=1
    UNION SELECT d.child_id,d.child_version FROM memory_derivations d JOIN masked m ON d.parent_id=m.id AND d.parent_version=m.version)
  SELECT id,version FROM masked`;

export interface LegacyLive {id:string;version:number;text:string;pinned:boolean;ownerSaved:boolean;kind:string;at:number;scopeKind:string;scopeOwner:string;scopeId:string;thread:string|null}

const has=(db:DatabaseSync,name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
/** The legacy content is there to read: a 1.0.24 file whose copy was not purged. */
export const legacyV14Present=(db:DatabaseSync)=>has(db,"memory_meta")&&has(db,"memory_records");

/** Every live 1.0.24 record, oldest first. Candidates, superseded, archived, denied, retired, forgotten and excluded records are not read. */
export function readLegacyV14Live(db:DatabaseSync):LegacyLive[] {
  if(!legacyV14Present(db))return [];
  const masked=has(db,"messages")&&has(db,"memory_derivations")?new Set(db.prepare(OWNER_MASKED_RECORDS_SQL).all().map(row=>`${String(row.id)}\u0000${Number(row.version)}`)):new Set<string>();
  return db.prepare(`SELECT r.id AS id,r.version AS version,r.text AS text,r.owner_pinned AS pinned,r.assertion AS assertion,r.kind AS kind,r.created_at AS at,
      s.kind AS scope_kind,s.owner_key AS scope_owner,s.id AS scope_id,
      (SELECT ts.thread_id FROM memory_evidence te JOIN memory_sources ts ON ts.id=te.source_id WHERE te.record_id=r.id AND te.record_version=r.version AND ts.thread_id IS NOT NULL ORDER BY ts.thread_id LIMIT 1) AS thread
    FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE ${LEGACY_V14_LIVE_SQL} AND NOT ${EXCLUDED_SOURCE_SQL} ORDER BY r.created_at,r.id,r.version`).all()
    .filter(row=>!masked.has(`${String(row.id)}\u0000${Number(row.version)}`))
    .map(row=>({id:String(row.id),version:Number(row.version),text:String(row.text),pinned:Number(row.pinned)===1,ownerSaved:String(row.assertion)==="owner-statement",
      kind:String(row.kind),at:Number(row.at),scopeKind:String(row.scope_kind),scopeOwner:String(row.scope_owner),scopeId:String(row.scope_id),thread:row.thread==null?null:String(row.thread)}));
}

/** The bots a legacy scope was granted to (its v14 bindings), plus the bot a bot scope names. */
function scopeBots(db:DatabaseSync,record:LegacyLive):string[] {
  const bound=db.prepare("SELECT DISTINCT subject_id AS id FROM memory_scope_bindings WHERE scope_id=? AND subject_type='bot' AND state='granted' ORDER BY subject_id").all(record.scopeId).map(row=>String(row.id));
  return [...new Set([...record.scopeKind==="bot"?[record.scopeOwner]:[],...bound])].filter(Boolean);
}
/** Legacy scope kind -> place. bot/conversation -> the bot's direct place; room/team/project -> that shared place; workspace and
 * preferences -> the workspace place (owner-alone turns only). A kind 1.0.24 did not have maps to no place. */
export function legacyPlace(record:LegacyLive,bot:string):string|null {
  switch(record.scopeKind){
    case "bot": case "conversation": return directPlace(bot);
    case "room": case "team": case "project": return sharedPlace(record.scopeKind,record.scopeOwner);
    case "workspace": case "preferences": return WORKSPACE_PLACE;
    default: return null;
  }
}
/** A live record with no bot to read it is kept as a note of no bot: never loaded or recalled, listed for the owner (fail closed). */
export const UNPLACED_BOT="";
export const MIGRATED_KIND="migrated", MIGRATED_LESSON_KIND="lesson";
export const BRING_OVER_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_bring_over(one INTEGER PRIMARY KEY CHECK(one=1),done_at INTEGER NOT NULL,notes INTEGER NOT NULL,pinned INTEGER NOT NULL,unplaced INTEGER NOT NULL)";

export interface BroughtOver {notes:number;pinned:number;unplaced:number;already:boolean}
/**
 * UPGRADE STEP 2 (design section 9): every live 1.0.24 record becomes a note, once, in ONE transaction on the core file, before the
 * core answers anything. A note per bot that could read the record; owner-saved or pinned records become pinned notes, extracted
 * ones unpinned notes of kind "migrated"; lessons keep kind "lesson". `record` = legacy:<id>:<version> and `idem` the same, so a rerun after
 * a crash writes nothing twice. The state row is written in the same transaction: until it exists the bring-over runs again. `within`
 * runs in that transaction too (the re-upgrade's notebook notes), so it also happens once per core file.
 * The ids a restore or an Undo kept in messages.db because the folder had no core file then (forgotten_core_ids, written by
 * restore-forgets.ts carryCoreForgets; memory/forgotten-phrases.ts FORGET_CORE_IDS, named here as server/memory is not imported) join this
 * core's forgotten_ids in the same transaction, so a later restore or Undo still takes those notes out; a record among them gives no note
 * (MC63 n1, fail closed: the carry also tombstoned it). So do the ids a downgrade kept as tombstones when it dropped that table (MC63 n2).
 */
export function bringOverLegacyV14(core:DatabaseSync,legacy:DatabaseSync,within?:(core:DatabaseSync)=>void):BroughtOver {
  core.exec(BRING_OVER_SCHEMA);
  const done=core.prepare("SELECT notes,pinned,unplaced FROM legacy_bring_over WHERE one=1").get();
  if(done)return {notes:Number(done.notes),pinned:Number(done.pinned),unplaced:Number(done.unplaced),already:true};
  const live=readLegacyV14Live(legacy);
  // (H100) forgotten-phrases.ts forgetRows(legacy, FORGET_CORE_IDS), the same query: rows of transcript_index_state, and an earlier 1.0.26 build's table
  const carried=[...has(legacy,"transcript_index_state")?legacy.prepare("SELECT json_extract(substr(name,24),'$[0]') AS kind,json_extract(substr(name,24),'$[1]') AS id FROM transcript_index_state WHERE name>'forgotten_core_id_1026:' AND name<'forgotten_core_id_1026;'").all():[],
    ...has(legacy,"forgotten_core_ids")?legacy.prepare("SELECT kind,id FROM forgotten_core_ids").all():[],
    // the same ids after a downgrade dropped that table, kept as tombstones (MC63 n2; forgotten-phrases.ts CORE_ID_TOMBSTONE_SQL, the same query)
    ...has(legacy,"memory_tombstones")?legacy.prepare("SELECT substr(target_id,9,instr(substr(target_id,9),':')-1) AS kind,substr(target_id,9+instr(substr(target_id,9),':')) AS id FROM memory_tombstones WHERE target_type='record' AND reason='memcore-forgotten-id' AND target_id LIKE 'memcore:%:%'").all():[]].map(row=>({kind:String(row.kind),id:String(row.id)}));
  const forgotten=new Set(carried.filter(row=>row.kind==="record").map(row=>row.id));
  let notes=0,pinned=0,unplaced=0;
  core.exec("BEGIN IMMEDIATE");
  try {
    // a hidden chat line (kind line, restore-forgets.ts) is hidden in this core too, never a note id
    if(carried.length){const adopt=core.prepare("INSERT OR IGNORE INTO forgotten_ids(kind,id) VALUES(?,?)");core.exec("CREATE TABLE IF NOT EXISTS win_hidden(id TEXT PRIMARY KEY) WITHOUT ROWID");const hide=core.prepare("INSERT OR IGNORE INTO win_hidden(id) VALUES(?)");
      for(const row of carried)if(row.kind==="line")hide.run(row.id);else adopt.run(row.kind==="record"?"record":"note",row.id);}
    const insert=core.prepare("INSERT OR IGNORE INTO notes(id,bot,place,text,at,pinned,archived,replaces,kind,record,idem,called) VALUES(?,?,?,?,?,?,0,NULL,?,?,?,NULL)");
    for(const record of live){
      const keep=record.pinned||record.ownerSaved, kind=record.kind==="lesson"?MIGRATED_LESSON_KIND:keep?"note":MIGRATED_KIND, key=`legacy:${record.id}:${record.version}`;
      if(forgotten.has(key))continue;
      const bots=scopeBots(legacy,record);
      const targets=bots.map(bot=>({bot,place:legacyPlace(record,bot)})).filter((t):t is {bot:string;place:string}=>t.place!==null);
      if(!targets.length){targets.push({bot:UNPLACED_BOT,place:`legacy:${record.scopeKind}`});unplaced++;}
      for(const {bot,place} of targets){
        // q1026-sinkclass (Astra pre-push): a 1.0.24 record saved before its words were masked is masked as it becomes a note (door.ts notes-list shows it)
        const wrote=insert.run(randomUUID(),bot,place,redactSecretsInText(record.text),record.at,keep?1:0,kind,key,key).changes;
        notes+=Number(wrote);if(keep)pinned+=Number(wrote);
      }
    }
    within?.(core); // the re-upgrade's notebook notes (re-upgrade.ts), once per core file, in this transaction
    core.prepare("INSERT INTO legacy_bring_over(one,done_at,notes,pinned,unplaced) VALUES(1,?,?,?,?)").run(Date.now(),notes,pinned,unplaced);
    core.exec("COMMIT");
  }catch(error){core.exec("ROLLBACK");throw error;}
  return {notes,pinned,unplaced,already:false};
}

/** The 1.0.24 content tables the purge empties: every row that holds or points at what was said or learned. Schema objects, memory_meta
 * (mode), memory_scopes, memory_scope_bindings (the excluded list) and the deny and tombstone rows stay, so the file keeps 1.0.24's format 15
 * schema and a 1.0.24 build opens it with its mode and exclusions (W12). */
export const LEGACY_V14_CONTENT_TABLES=["memory_evidence","memory_derivations","memory_record_details","memory_record_lsn","memory_checkpoint_members",
  "memory_checkpoint_heads","memory_checkpoint_publications","memory_recall_view_records","memory_recall_view_terms","memory_recall_contexts",
  "memory_disclosure_outputs","memory_disclosure_refs","memory_disclosures","memory_lessons","memory_episodes","memory_learning_events",
  "memory_feedback","memory_outcomes","memory_jobs","memory_records","memory_source_versions"] as const;
export const PURGE_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_purged(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)";
/** design-forgetd4 C1: this core file's brought-over notes could be keyed (written once, at the first open of the file on this build). No ids, no words. */
/** The pairs a brought-over note reaches only through a derivation ancestor or a bring-in copy's origin (keyPairsSql own=0). Same four word-free
 * values as legacy_forget_keys, but read only by the owner's source Forget (memory/settings.ts) and erased with the note (index.ts
 * forgetRowsInTransaction): the open-time removal (legacy-removal.ts) reads legacy_forget_keys only, and 1.0.24 kept such a note live when an
 * ancestor's or origin's chat or bot was deleted, so these pairs must never remove a note by themselves (r15 self-review H1). */
export const FORGET_REACH_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_forget_reach(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS legacy_forget_reach_record ON legacy_forget_reach(record_id,record_version)";
export const KEYS_KEPT_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_keys_kept(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)";
/** design-forgetd4 C1: the other marker, an install whose links a purge emptied before any key was kept. No ids, no words. */
export const KEYS_LOST_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_keys_lost(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)";
/** design-forgetd4 C5: the ids of the owner source-Forget tombstones already applied to this core file (random ids, no words). */
export const FORGET_SEEN_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_forget_seen(tombstone_id TEXT PRIMARY KEY) WITHOUT ROWID";
/** The (source, revision) pairs a brought-over note `legacy:<id>:<v>` rests on, the exact inverse of the Settings source Forget's read
 * (memory/settings.ts `migrated`): evidence of that record version and of every derivation ancestor; for an evidence source that is a bring-in
 * copy, each origin of that copy (memory_source_origins, or a non-copy source of the same message) at the revisions its head revision cites
 * in broughtFrom, or at every revision the origin has when it cites none (the Forget then takes the copy's records at any revision).
 * `own` (an open-time removal key, legacy-removal.ts): the note's own evidence, and (design-forgetd4 answer 2) each origin CITED in the head
 * broughtFrom of a bring-in copy that is its own evidence, listed or not, as LEGACY_V14_LIVE_SQL drops the record when that origin goes. */
const keyPairsSql=(origins:boolean)=>`WITH RECURSIVE anc(id,v) AS (SELECT $id,$v UNION SELECT d.parent_id,d.parent_version FROM memory_derivations d JOIN anc ON d.child_id=anc.id AND d.child_version=anc.v),
  ev(sid,srev) AS (SELECT e.source_id,e.source_revision FROM memory_evidence e JOIN anc ON e.record_id=anc.id AND e.record_version=anc.v),
  own(sid,srev) AS (SELECT source_id,source_revision FROM memory_evidence WHERE record_id=$id AND record_version=$v),
  copies(id,rev) AS (SELECT c.id,c.revision FROM memory_sources c WHERE c.kind='bring-in' AND c.id IN (SELECT sid FROM ev)),
  cited(id,cid,rev) AS (SELECT c.id,json_extract(ref.value,'$.id'),json_extract(ref.value,'$.revision') FROM copies c JOIN memory_source_versions sv ON sv.source_id=c.id AND sv.revision=c.rev, json_each(sv.payload,'$.broughtFrom.sources') ref
    WHERE ref.type='object' AND json_type(ref.value,'$.id')='text' AND json_type(ref.value,'$.revision')='integer'),
  origins(id,oid) AS (${origins?"SELECT o.bring_in_id,o.origin_id FROM memory_source_origins o JOIN copies c ON c.id=o.bring_in_id\n    UNION ":""}SELECT c.id,s.id FROM copies c JOIN memory_sources cs ON cs.id=c.id JOIN memory_sources s ON s.thread_id=cs.thread_id AND s.message_id=cs.message_id AND s.kind<>'bring-in')
  SELECT sid AS source_id,srev AS source_revision,EXISTS (SELECT 1 FROM own WHERE own.sid=ev.sid AND own.srev=ev.srev) AS own FROM ev
  UNION SELECT cited.cid,cited.rev,EXISTS (SELECT 1 FROM own WHERE own.sid=cited.id) FROM cited JOIN origins o ON o.id=cited.id AND o.oid=cited.cid
  UNION SELECT cited.cid,cited.rev,1 FROM cited WHERE EXISTS (SELECT 1 FROM own WHERE own.sid=cited.id)
  UNION SELECT o.oid,sv.revision,0 FROM origins o JOIN memory_source_versions sv ON sv.source_id=o.oid WHERE NOT EXISTS (SELECT 1 FROM cited WHERE cited.id=o.id AND cited.cid=o.oid)`;
/** D1 (design-forgetpins-r2): every brought-over note's key pairs, read from the 1.0.24 file before the purge deletes them, in ONE core commit with synchronous=FULL. Only adds rows. Run inside the purge's open 1.0.24 transaction: if it throws nothing is purged. */
function keepForgetKeys(core:DatabaseSync,legacy:DatabaseSync):void {
  core.exec(FORGET_KEYS_SCHEMA);core.exec(FORGET_REACH_SCHEMA);
  const records=has(core,"notes")?core.prepare("SELECT DISTINCT record FROM notes WHERE record LIKE 'legacy:%'").all().map(row=>String(row.record)):[];
  const linked=has(legacy,"memory_evidence")&&has(legacy,"memory_derivations")&&has(legacy,"memory_sources")&&has(legacy,"memory_source_versions");
  const pairs=linked?legacy.prepare(keyPairsSql(has(legacy,"memory_source_origins"))):null;
  const rows:Array<[string,number,string,number,boolean]>=[];
  for(const record of records){
    const at=record.lastIndexOf(":"),id=record.slice("legacy:".length,at),version=Number(record.slice(at+1));
    if(!id||!Number.isSafeInteger(version))continue;
    if(!pairs)continue;
    for(const row of pairs.all({$id:id,$v:version}))
      rows.push([String(row.source_id),Number(row.source_revision),id,version,Number(row.own)===1]);
  }
  const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
  core.exec("PRAGMA synchronous=FULL");
  try {
    core.exec("BEGIN IMMEDIATE");
    try {
      // the note's own evidence: the open-time removal's keys (1.0.24 dropped a record whose own source went); the rest: the Forget's reach only
      const put=core.prepare("INSERT OR IGNORE INTO legacy_forget_keys(source_id,source_revision,record_id,record_version) VALUES(?,?,?,?)");
      const reach=core.prepare("INSERT OR IGNORE INTO legacy_forget_reach(source_id,source_revision,record_id,record_version) VALUES(?,?,?,?)");
      for(const [source,revision,id,version,own] of rows)(own?put:reach).run(source,revision,id,version);
      core.exec("COMMIT");
    }catch(error){core.exec("ROLLBACK");throw error;}
  } finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
}

/** The tables a purge empties, in an order the foreign keys accept: the content tables above plus every legacy table that references one of
 * them (a 1.0.24 file has projection receipts and checkpoint rows pointing at records), each deleted after every table that points at it. */
export function legacyPurgeOrder(db:DatabaseSync):string[] {
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory\\_%' ESCAPE '\\'").all().map(row=>String(row.name));
  const parents=new Map(names.map(name=>[name,db.prepare("SELECT DISTINCT \"table\" AS parent FROM pragma_foreign_key_list(?)").all(name).map(row=>String(row.parent))]));
  const set=new Set<string>(LEGACY_V14_CONTENT_TABLES.filter(name=>parents.has(name)));
  for(let grew=true;grew;){grew=false;for(const name of names)if(!set.has(name)&&parents.get(name)!.some(parent=>set.has(parent))){set.add(name);grew=true;}}
  const order:string[]=[];
  while(set.size){
    const free=[...set].filter(name=>![...set].some(child=>child!==name&&parents.get(child)!.includes(name)));
    if(!free.length)throw new Error("LEGACY_PURGE_CYCLE");
    for(const name of free){order.push(name);set.delete(name);}
  }
  return order;
}

const SECURE_DELETE_NAMES=["OFF","ON","FAST"] as const;
/** Run `work` with secure_delete ON on this connection and put back exactly what was set (memory-index.db's connection and the step back's
 * own messages.db connection do not run ON). */
export function withSecureDelete<T>(db:DatabaseSync,work:()=>T):T {
  const prior=Number(db.prepare("PRAGMA secure_delete").get()?.secure_delete??0);
  db.exec("PRAGMA secure_delete=ON");
  try { return work(); } finally { db.exec(`PRAGMA secure_delete=${SECURE_DELETE_NAMES[prior]??"ON"}`); }
}

/** How long the purge waits for a lock of either file, each time it needs one. */
const PURGE_WAIT_MS=1000;
const FTS_SHADOW_PARTS=["data","idx","content","docsize","config"];
/** 1.0.24's record index (memory-index.db, derived from the records; it holds their words) is emptied the same way: every table but the
 * FTS shadow tables (the virtual table's own delete clears them) and the read-only fts5vocab views of an FTS table (posting_vocab: it holds
 * no row of its own, and a delete from it is refused). False when it could not be emptied and folded. */
function clearLegacyRecordIndex(dataDir:string):boolean {
  const path=join(dataDir,"memory-index.db");
  if(!existsSync(path))return true;
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink())return false;
  const db=openSqlite(path);
  try {
    db.exec(`PRAGMA busy_timeout=${PURGE_WAIT_MS}`);
    const tables=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map(row=>({name:String(row.name),sql:String(row.sql)}));
    const virtuals=tables.filter(table=>/^CREATE VIRTUAL TABLE/i.test(table.sql)).map(table=>table.name);
    // a shadow table is an ordinary table named <virtual>_<FTS part>; any other table is cleared, so 1.0.24's word tables that only share the
    // prefix (lexical_age and lexical_retired are fts5 tables of their own, lexical_keys and lexical_age_keys ordinary ones) are emptied too
    const shadow=(table:{name:string})=>!virtuals.includes(table.name)&&virtuals.some(name=>FTS_SHADOW_PARTS.some(part=>table.name===`${name}_${part}`));
    const clear=tables.filter(table=>!shadow(table));
    // 1.0.24's postings (server/memory/postings.ts): posting_vocab is an fts5vocab view (no rows of its own; it refuses a delete) and
    // posting_words a contentless fts5 table (it refuses DELETE; 'delete-all' empties it). Ordinary tables first, again until a pass deletes
    // nothing (the entries triggers write into the posting tables), then the full-text tables.
    const name=(table:{name:string})=>`"${table.name.replaceAll('"','""')}"`;
    const plain=clear.filter(table=>!virtuals.includes(table.name)),fulltext=clear.filter(table=>virtuals.includes(table.name)&&!/USING\s+fts5vocab\b/i.test(table.sql));
    withSecureDelete(db,()=>{
      db.exec("BEGIN IMMEDIATE");
      try {
        for(let pass=0,left=1;left>0&&pass<4;pass++){left=0;for(const table of plain)left+=Number(db.prepare(`DELETE FROM ${name(table)}`).run().changes);}
        // a DELETE on an fts5 table with content leaves terms in its _data pages (1.0.24's age fill makes lexical_age with automerge 0 and
        // without FTS secure-delete, age-index.ts startStep, so even rows it deleted long ago keep theirs): DELETE, then 'rebuild' from the
        // now empty content drops every index row (secure_delete zeroes them)
        for(const table of fulltext){
          if(/content\s*=\s*''/i.test(table.sql)){db.exec(`INSERT INTO ${name(table)}(${name(table)}) VALUES('delete-all')`);continue;}
          db.exec(`DELETE FROM ${name(table)}`);
          db.exec(`INSERT INTO ${name(table)}(${name(table)}) VALUES('rebuild')`);
        }
        db.exec("COMMIT");
      }catch(error){db.exec("ROLLBACK");throw error;}
    });
    // a row 1.0.24 deleted before (without secure_delete) left its bytes in free space no DELETE above reaches: rewrite the now empty file
    db.exec("VACUUM");
    return foldLogWithin(db,PURGE_WAIT_MS);
  } finally { db.close(); }
}

/**
 * ROLLBACK COPY PURGE (design section 9 step 4): empties the 1.0.24 content tables of messages.db (and every table pointing at them) with
 * secure_delete on, in one transaction, folds the log so no freed page or WAL frame keeps the words, and empties 1.0.24's record index.
 * The core file records that it ran (legacy_purged), so the step back knows to export every note. `flushed` is false when any part failed
 * or a log could not be folded (a reader holds it): the caller then does not report the forget stored.
 */
export function purgeLegacyV14(core:DatabaseSync,legacy:DatabaseSync,dataDir:string):{purged:number;flushed:boolean;tables:string[]} {
  core.exec(PURGE_SCHEMA);
  let purged=0,tables:string[]=[];
  // It runs at the start before any turn, or in the step back, never beside a turn. It is not alone on the file there: its own commit wakes
  // the log's checkpointer (wal-maintenance.ts), which holds the log for some milliseconds. So it waits a bounded time for each lock; giving up
  // at once left the forgotten words on disk until the next start. A lock held longer: not flushed, still owed.
  const wait=Number(legacy.prepare("PRAGMA busy_timeout").get()?.timeout??0);
  legacy.exec(`PRAGMA busy_timeout=${PURGE_WAIT_MS}`);
  try {
    if(legacyV14Present(legacy)){
      tables=legacyPurgeOrder(legacy);
      withSecureDelete(legacy,()=>{
        legacy.exec("BEGIN IMMEDIATE");
        // D1: the keys commit in the core before the first delete; if they cannot, the 1.0.24 side rolls back and the purge stays owed
        try { keepForgetKeys(core,legacy); for(const table of tables)purged+=Number(legacy.prepare(`DELETE FROM ${table}`).run().changes); legacy.exec("COMMIT"); }
        catch(error){legacy.exec("ROLLBACK");throw error;}
      });
    }
    const folded=foldLogWithin(legacy,PURGE_WAIT_MS);
    // the record index holds the words in a file of its own: emptied also when the log above is still held
    const flushed=clearLegacyRecordIndex(dataDir)&&folded;
    // recorded only when nothing is left in a page or a log: until then the next forget, and the step back, run it again
    if(flushed)core.prepare("INSERT OR IGNORE INTO legacy_purged(one,at) VALUES(1,?)").run(Date.now());
    return {purged,flushed,tables};
  } finally { legacy.exec(`PRAGMA busy_timeout=${wait}`); }
}
/** The 1.0.24 record id and version of a brought-over note's `legacy:<id>:<v>`. */
const legacyRecordOf=(record:string)=>{const at=record.lastIndexOf(":");return {id:record.slice("legacy:".length,at),version:Number(record.slice(at+1))};};
const oneRow=(db:DatabaseSync,table:string)=>has(db,table)&&Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE one=1`).get());
/**
 * design-forgetd4 C1: CLASSIFY ONCE, at the first open of a core file on this build (door.ts openMemcore, right after the bring-over; the step
 * back when its core has no marker), into one durable marker, in ONE core commit with synchronous=FULL. LOST iff the core has a brought-over
 * note AND (L1) a purge completed on it (legacy_purged), or (L2) a core forget or take-back happened (legacy_purge_owed, or note_epoch n>0) and
 * none of the brought-over notes' (id, version) is left in the 1.0.24 memory_records (a purge empties it whole, all or nothing). KEPT otherwise:
 * a missing row is never read as proof. Never runs again for that core file.
 */
export function classifyLegacyKeys(core:DatabaseSync,legacy:DatabaseSync):"kept"|"lost" {
  core.exec(KEYS_KEPT_SCHEMA);core.exec(KEYS_LOST_SCHEMA);
  if(oneRow(core,"legacy_keys_lost"))return "lost";
  if(oneRow(core,"legacy_keys_kept"))return "kept";
  const records=has(core,"notes")?core.prepare("SELECT DISTINCT record FROM notes WHERE record LIKE 'legacy:%'").all().map(row=>String(row.record)):[];
  let lost=false;
  if(records.length&&oneRow(core,"legacy_purged"))lost=true;
  else if(records.length&&(oneRow(core,"legacy_purge_owed")||has(core,"note_epoch")&&Boolean(core.prepare("SELECT 1 FROM note_epoch WHERE n>0 LIMIT 1").get()))){
    const alive=has(legacy,"memory_records")?legacy.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=? LIMIT 1"):null;
    lost=!alive||!records.some(record=>{const {id,version}=legacyRecordOf(record);return Boolean(alive.get(id,version));});
  }
  const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
  core.exec("PRAGMA synchronous=FULL");
  try {
    core.exec("BEGIN IMMEDIATE");
    try { core.prepare(`INSERT OR IGNORE INTO ${lost?"legacy_keys_lost":"legacy_keys_kept"}(one,at) VALUES(1,?)`).run(Date.now()); core.exec("COMMIT"); }
    catch(error){core.exec("ROLLBACK");throw error;}
  } finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
  return lost?"lost":"kept";
}
/**
 * D4, narrowed by design-forgetd4 C3: only a core classified LOST (C1, legacy_keys_lost) can no longer name which brought-over notes rest on a
 * source. On a source Forget there, and at the open that applies a new one (C5): every brought-over note with no key or reach row is archived
 * (never loaded, pinned or recalled; still listed, door.ts notes-list), one epoch bump per bot that loses one, in ONE core commit with
 * synchronous=FULL. Nothing is deleted. Returns null on a core not classified LOST, else how many such notes are held (a repeat archives
 * nothing new and still answers the count, so the caller never says stored).
 */
export function holdUnkeyedLegacyNotes(core:DatabaseSync):number|null {
  if(!has(core,"notes")||!oneRow(core,"legacy_keys_lost"))return null;
  const keyedBy=(table:string)=>has(core,table)?` AND NOT EXISTS (SELECT 1 FROM ${table} k WHERE 'legacy:'||k.record_id||':'||k.record_version=notes.record)`:"";
  const unkeyedNotes=`FROM notes WHERE record LIKE 'legacy:%'${keyedBy("legacy_forget_keys")}${keyedBy("legacy_forget_reach")}`;
  const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
  core.exec("PRAGMA synchronous=FULL");
  try {
    core.exec("BEGIN IMMEDIATE");
    try {
      for(const row of core.prepare(`SELECT DISTINCT bot ${unkeyedNotes} AND archived=0`).all())core.prepare(BUMP_EPOCH_SQL).run(String(row.bot));
      core.prepare(`UPDATE notes SET archived=1 WHERE id IN (SELECT id ${unkeyedNotes} AND archived=0)`).run();
      const held=Number(core.prepare(`SELECT count(*) AS n ${unkeyedNotes}`).get()?.n);
      core.exec("COMMIT");
      return held;
    }catch(error){core.exec("ROLLBACK");throw error;}
  } finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
}
/** C5 step 2 (a): the records a source Forget's evidence closure reaches (the Settings source Forget's query, memory/settings.ts, with one change: a
 * deleted bring-in copy counts as citing any revision, as the restore merge deletes the copies citing the forgotten revision and blanks their
 * payloads), kept only where 1.0.24 itself ended the record (state 'deleted'), so a record with no evidence path to the source never goes. */
const closureEndedSql=(origins:boolean)=>`WITH RECURSIVE candidates(id) AS (
    ${origins?"SELECT bring_in_id FROM memory_source_origins WHERE origin_id=$source\n    UNION ":""}SELECT c.id FROM memory_sources s JOIN memory_sources c ON c.thread_id=s.thread_id AND c.message_id=s.message_id
      WHERE s.id=$source AND s.kind<>'bring-in' AND c.kind='bring-in'
  ), copies(id,hit) AS (
    SELECT c.id, CASE WHEN c.state='deleted' THEN 1 ELSE (
      SELECT max($rev IS NULL OR json_extract(ref.value,'$.revision')=$rev)
      FROM memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') ref
      WHERE v.source_id=c.id AND v.revision=c.revision AND ref.type='object'
        AND json_extract(ref.value,'$.id')=$source AND json_type(ref.value,'$.revision')='integer'
    ) END FROM candidates JOIN memory_sources c ON c.id=candidates.id
  ), r(id,v) AS (SELECT record_id,record_version FROM memory_evidence WHERE source_id=$source AND ($rev IS NULL OR source_revision=$rev)
    UNION SELECT record_id,record_version FROM memory_evidence WHERE source_id IN (SELECT id FROM copies WHERE hit IS NOT 0)
    UNION SELECT d.child_id,d.child_version FROM memory_derivations d JOIN r ON d.parent_id=r.id AND d.parent_version=r.v)
  SELECT r.id AS id,r.v AS v FROM r JOIN memory_records m ON m.id=r.id AND m.version=r.v WHERE m.state='deleted'`;
/**
 * design-forgetd4 C5: RECONCILE EVERY NEW OWNER SOURCE FORGET, at every open before the core answers anything (door.ts openMemcore) and in the
 * step back before the forgotten ids are kept (step-back.ts). A restore or an Undo swaps in a core file that never saw a Forget made elsewhere,
 * while its tombstone travels in messages.db (memory/restore.ts, installation-restore.ts). T = the owner-forget source tombstones not yet in
 * legacy_forget_seen. For each: the pins its evidence closure reaches among the records 1.0.24 ended, plus its key and reach rows, are forgotten
 * through `forget` (the owner-Forget body); on a LOST core the unkeyed notes are held (C3); then T's ids are marked seen in one commit. On the
 * first open of a core file (no seen table yet) the existing tombstones are only marked seen (the build that wrote them applied them; replaying
 * reach could remove a note made after them that 1.0.24 kept live), and the hold still runs on a LOST core. A throw is the caller's to fail on;
 * a stop before the seen commit reruns it at the next open, which forgets nothing twice. Nothing new: one read of the tombstone ids and one
 * PK probe each, no write.
 */
export function reconcileForgottenSources(core:DatabaseSync,legacy:DatabaseSync,forget:(pins:string[])=>void):{tombstones:number;pins:number;held:number|null} {
  // the seen table is created in the SAME commit as the first open's seen ids (step 5): a first open stopped before that commit stays a first
  // open, so the next one never replays the older tombstones (an empty seen table beside them would read as "none applied yet")
  const first=!has(core,"legacy_forget_seen");
  if(!has(legacy,"memory_tombstones")){if(first)core.exec(FORGET_SEEN_SCHEMA);return {tombstones:0,pins:0,held:null};}
  const seen=first?null:core.prepare("SELECT 1 FROM legacy_forget_seen WHERE tombstone_id=?");
  const fresh=legacy.prepare("SELECT id,target_id,revision FROM memory_tombstones WHERE target_type='source' AND reason='owner-forget'").all()
    .filter(row=>!seen?.get(String(row.id))).map(row=>({id:String(row.id),source:String(row.target_id),revision:row.revision==null?null:Number(row.revision)}));
  if(!fresh.length){if(first)core.exec(FORGET_SEEN_SCHEMA);return {tombstones:0,pins:0,held:null};}
  const pins=new Set<string>();
  if(!first&&has(core,"notes")){
    const closure=["memory_evidence","memory_derivations","memory_sources","memory_source_versions","memory_records"].every(table=>has(legacy,table))
      ?legacy.prepare(closureEndedSql(has(legacy,"memory_source_origins"))):null;
    const keyed=["legacy_forget_keys","legacy_forget_reach"].filter(table=>has(core,table))
      .map(table=>core.prepare(`SELECT DISTINCT record_id AS id,record_version AS v FROM ${table} WHERE source_id=$source AND ($rev IS NULL OR source_revision=$rev)`));
    for(const t of fresh)for(const read of [...closure?[closure]:[],...keyed])
      for(const row of read.all({$source:t.source,$rev:t.revision}))pins.add(`legacy:${String(row.id)}:${Number(row.v)}`);
  }
  const isNote=has(core,"notes")?core.prepare("SELECT 1 FROM notes WHERE record=? LIMIT 1"):null;
  const live=[...pins].filter(pin=>isNote?.get(pin));
  if(live.length)forget(live);
  const held=holdUnkeyedLegacyNotes(core);
  const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
  core.exec("PRAGMA synchronous=FULL");
  try {
    core.exec("BEGIN IMMEDIATE");
    try { core.exec(FORGET_SEEN_SCHEMA); const mark=core.prepare("INSERT OR IGNORE INTO legacy_forget_seen(tombstone_id) VALUES(?)"); for(const t of fresh)mark.run(t.id); core.exec("COMMIT"); }
    catch(error){core.exec("ROLLBACK");throw error;}
  } finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
  return {tombstones:fresh.length,pins:live.length,held};
}
export const PURGE_OWED_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)";
/** A forget through the core happened: the 1.0.24 copy must be purged before anything else reads the folder (the next start of the server,
 * before any turn, or the step back). Written before the forget's own transaction, so no crash leaves a forget without it. Every forget
 * owes a purge again, even after one ran: while the old layer is live it keeps writing to its copy (r3, runs/diag4.log: memory_recall_contexts
 * after the purge), so an earlier purge says nothing about the words of this one. */
export function markLegacyPurgeOwed(core:DatabaseSync):void {
  core.exec(PURGE_OWED_SCHEMA);core.exec(PURGE_SCHEMA);
  core.exec("BEGIN IMMEDIATE");
  try {
    core.prepare("INSERT OR IGNORE INTO legacy_purge_owed(one,at) VALUES(1,?)").run(Date.now());
    core.exec("DELETE FROM legacy_purged");
    core.exec("COMMIT");
  }catch(error){core.exec("ROLLBACK");throw error;}
}
/** A purge is owed and has not been recorded as done. */
export function legacyPurgeOwed(core:DatabaseSync):boolean {
  core.exec(PURGE_OWED_SCHEMA);
  return Boolean(core.prepare("SELECT 1 FROM legacy_purge_owed WHERE one=1").get())&&!legacyPurged(core);
}
/** What a forget answers while the 1.0.24 copy is not purged yet (D-M8, Astra pass 1 High on e72ee2307c): a pending "legacy-copy", so the
 * owner is never told the words are gone while that copy may hold them. True when a purge is owed (every forget owes one, markLegacyPurgeOwed)
 * and a 1.0.24 copy is there: its schema in messages.db or its record index file. No row count is asked: a purged row can still sit in an
 * unfolded log or a free page until the purge folds it (r3 self-review M2). Anything it cannot read counts as there (fail closed). */
export function legacyCopyPending(core:DatabaseSync,legacy:DatabaseSync,dataDir:string):boolean {
  if(!legacyPurgeOwed(core))return false;
  try { return legacyV14Present(legacy)||existsSync(join(dataDir,"memory-index.db")); } catch { return true; }
}
/** The copy was purged and folded (legacy_purged): nothing is left to do. */
export const legacyPurged=(core:DatabaseSync)=>{core.exec(PURGE_SCHEMA);return Boolean(core.prepare("SELECT 1 FROM legacy_purged WHERE one=1").get());};
