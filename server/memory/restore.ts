import "../../shared/win-hide-child-process.mjs";
import { dropSessionProofSchema, ensureSessionProofSchema } from './session-proof-schema.ts';
// Offline helpers: no runtime configuration, Store or provider imports.
import { existsSync, lstatSync } from "node:fs";
import { mergeDestinationHighLevelMarks } from "../highlevel/thread-marks-restore.ts";
import { join } from "node:path";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { dropRecallViewSchema, ensureRecallViewSchema, ensureExternalRecallEpoch } from './recall-view-schema.ts';
import { migrateMemorySchema, validateMemorySchema } from "./schema.ts";
import { reconcilePipStances } from "./pip-stance.ts";
import { purgeForgottenEvolutionCopies } from "./evolution-forgetting.ts";
import { RESTORE_REVIEW_FILE, readRestoreReview } from "../../electron/restore-review.mjs";
import { writeFileAtomic } from "../atomic.ts";
import { detachRestoredLedgerAccounts, mergeDestinationConnectedLedger } from "../connected-app-journal.ts";
import { bumpWriteEpoch } from "../app-write-revision.ts";
import { PARK_SQL, parkRetiredLeasedJobs } from "./park.ts";
import { addTarget, blankSourcePayloads, bringInCopiesOf, forgetClosureSql, MEMBER_BRING_IN_SQL, TOMBSTONE_ID, deferRecordsScan, endSourceWork, forgetJob, INLINE_REVOCATION, noteSource, startRevocationJob, type RevocationJob, type RevocationTarget } from "./memory-revocation.ts";
import { noteRevocation, RECORD_TOMBSTONE_AFFECTED, RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL, revocationIndexReady, revokeAllDisclosures } from "./revocation.ts";
import { cleanSetAside } from "./set-aside.ts";
import { REF_MATCH } from "./revocation-ref-match.ts";
import { completeLegacyForgetsBeforeRestore } from "./legacy-forget-keys.ts";
import { blankKeyedLines, forgottenLineKeys } from "./line-keys.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { randomUUID } from "node:crypto";
import { inheritEdge } from "./revoke-commit.ts";
import { markProjectDerivedStale } from "../project-tables.ts";
export { RECORD_TOMBSTONE_AFFECTED, RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL };

/** Main holds both stopped installations' leases until selection publication. */
export function mergeOriginalMemoryDeletions(original: string, candidate: string) {
  const review=readRestoreReview(candidate);
  if(review?.version!==1||review.status!=="review-required"||!Array.isArray(review.modifications))throw new Error("INVALID_RESTORE_MEMORY_REVIEW");
  const marksRetained=mergeDestinationHighLevelMarks(original,candidate);
  const result=mergeDestinationMemoryDeletions(original,candidate);
  // A connected-app action the original left unresolved keeps blocking its repeat in the restored installation.
  const ledger=mergeDestinationConnectedLedger(original,candidate);
  detachRestoredLedgerAccounts(candidate);
  const modifications=[...review.modifications,{component:"messages.db",action:`Current original memory ledger: ${result.history}; ${result.merged} tombstones retained before selection`},
    ...(marksRetained?[{component:"messages.db",action:`${marksRetained} permanent HighLevel conversation marks retained before selection`}]:[]),
    ...(ledger.merged?[{component:"connected-app-ledger.db",action:`${ledger.merged} connected app records from the original installation kept, still marked as possibly sent`}]:[])];
  writeFileAtomic(join(candidate,RESTORE_REVIEW_FILE),JSON.stringify({...review,modifications})+"\n",{mode:0o600});
  return result;
}

/** Forgotten material leaves memory everywhere it went: records resting on
 * it, records derived from those, and (0.1.61 lane M) a note brought into a
 * project from it (bring-in.ts: its source names what it came from). */
export function applyMemoryTombstones(db: DatabaseSync) {
  // MAIN :18094 (1): a backup made after the kept notebook's import and before a record Forget holds the forgotten line in the notebook's
  // stored text, and the import never reads an unchanged MEMORY.md again: every line a merged line key names is blanked in every notebook
  // revision and each live chunk version holding one is ended and replaced from the blanked revision, the end state the live Forget left
  // (forget.ts). First (DESIGN-FORGETHEADINGS-1026 D4): before the tombstoned versions end below, so it reads V's state and pin from the backup;
  // a backup that already holds the successor has blanked revisions, nothing overlaps and nothing is written.
  forgetNotebookLines(db,storedLineKeys(db));
  // a deleted conversation's or bot's deny rows (memory_deny, schema REVOKE_LATE_SQL) end its sources, and a bot's records
  const deny = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_deny'").get());
  if (deny) db.exec(`UPDATE memory_sources SET state='deleted' WHERE state!='deleted' AND (thread_id IN (SELECT id FROM memory_deny WHERE kind='thread') OR scope_id IN (SELECT id FROM memory_deny WHERE kind='scope'));`);
  reconcilePipStances(db);
  db.exec(`
    -- fd-forgetsimple4-ARB W3 arm S (Cloud e5956f116d): the closure of every owner-forgotten record version (forget.ts forgetClosure, the
    -- same SQL), from a ledger whose Forget gave its members no tombstone of their own or a backup that holds a member the live file lacks,
    -- and the bring-in sources the members rest on, as the Forget's commit tombstones them: they end below with every source tombstone
    INSERT INTO memory_tombstones SELECT ${TOMBSTONE_ID},'record',c.id,NULL,NULL,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'forgotten-copy',CAST(strftime('%s','now') AS INTEGER)*1000
      FROM (${forgetClosureSql(FORGET_SEED_SQL)}) c WHERE NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=c.id AND t.revision IS NULL);
    INSERT INTO memory_tombstones SELECT ${TOMBSTONE_ID},'source',b.id,NULL,NULL,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'forgotten-copy',CAST(strftime('%s','now') AS INTEGER)*1000
      FROM (${MEMBER_BRING_IN_SQL}) b WHERE NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=b.id AND t.revision IS NULL);
    UPDATE memory_sources SET state='deleted' WHERE EXISTS (
    SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=memory_sources.id
    AND (t.revision IS NULL OR t.revision=memory_sources.revision));
    UPDATE memory_sources SET state='deleted' WHERE kind='bring-in' AND state!='deleted' AND EXISTS (
      SELECT 1 FROM memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') j
      WHERE v.source_id=memory_sources.id AND v.revision=memory_sources.revision AND (
        EXISTS (SELECT 1 FROM memory_sources o WHERE o.id=json_extract(j.value,'$.id') AND (o.state='deleted' OR o.revision!=json_extract(j.value,'$.revision')))
        OR NOT EXISTS (SELECT 1 FROM memory_sources o WHERE o.id=json_extract(j.value,'$.id'))
        OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=json_extract(j.value,'$.id') AND (t.revision IS NULL OR t.revision=json_extract(j.value,'$.revision')))));
    -- a version a line Forget ended as a copy of the line (a per-version 'forgotten-copy' tombstone, written only by forgetNotebookLines,
    -- run above) ends alone: what was derived from it and still holds a keyed line was ended there, and the rest is the owner's own words,
    -- which the live Forget keeps too (memory-revocation.ts affect queues no children of a version already deleted; ASTRA r11 pre-check)
    UPDATE memory_records SET state='deleted',owner_pinned=0 WHERE state!='deleted' AND EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record'
      AND t.target_id=memory_records.id AND t.revision=memory_records.version AND t.reason='forgotten-copy');
    ${affectedSql(deny)} UPDATE memory_records SET state='deleted',owner_pinned=0 WHERE (id,version) IN (SELECT id,version FROM affected);
    -- a restored record that is forgotten keeps no words, the same end state a live Forget leaves (memory-revocation.ts affect);
    -- this also clears a backup made before Forget scrubbed text
    UPDATE memory_records SET text='' WHERE state='deleted' AND text!='';
    -- and a forgotten source's words (1.0.25 MAIN :17070 (2c)): every version a source tombstone names, and every bring-in copy of a
    -- tombstoned source or of a forgotten record (the source of a record derived from it at any depth), and copies of those copies; the end state a live Forget
    -- leaves (blankSourcePayloads). A payload a live delete already blanked keeps its label
    UPDATE memory_source_versions SET payload='{"deleted":"forgotten"}' WHERE json_extract(payload,'$.deleted') IS NULL AND (EXISTS (
      SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=memory_source_versions.source_id AND (t.revision IS NULL OR t.revision=memory_source_versions.revision))
      OR source_id IN (WITH RECURSIVE kin(id,version) AS (
        SELECT d.child_id,d.child_version FROM memory_derivations d JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=d.parent_id AND (t.revision IS NULL OR t.revision=d.parent_version)
        UNION SELECT d.child_id,d.child_version FROM kin k JOIN memory_derivations d ON d.parent_id=k.id AND d.parent_version=k.version
      ), copied(id) AS (
        SELECT s.id FROM memory_sources s WHERE s.kind='bring-in' AND (EXISTS (SELECT 1 FROM memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') j WHERE v.source_id=s.id
            AND EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=json_extract(j.value,'$.id') AND (t.revision IS NULL OR t.revision=json_extract(j.value,'$.revision'))))
          OR EXISTS (SELECT 1 FROM memory_evidence e JOIN kin k ON k.id=e.record_id AND k.version=e.record_version WHERE e.source_id=s.id))
        UNION SELECT v.source_id FROM copied c, memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') j
          WHERE json_extract(j.value,'$.id')=c.id AND v.source_id IN (SELECT id FROM memory_sources WHERE kind='bring-in')
      ) SELECT id FROM copied));
    UPDATE memory_jobs SET status='cancelled',lease_generation=lease_generation+1,lease_owner=NULL,lease_until=0
      WHERE status!='cancelled' AND (source_id IN (SELECT id FROM memory_sources WHERE state='deleted') OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=memory_jobs.source_id AND (t.revision IS NULL OR t.revision=memory_jobs.source_revision)));
    ${PARK_SQL.forgetTombstoned};
    -- Completed deletion work stays completed (scale finding A6): a receipt the worker already
    -- marked 'deleted' (it sets that, for both indexes, only on a deleted record) is not queued
    -- again by every later forget. A restore first resets every receipt that is not
    -- delete-pending (pauseRestoredMemory), so a restored file's deleted records are still scrubbed.
    UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending'
      WHERE lexical_status!='deleted' AND (record_id,record_version) IN (SELECT id,version FROM memory_records WHERE state='deleted');
    `);
  // Tombstones end exactly the receipts that cite forgotten material: a
  // deleted record at the version cited, or a source that is deleted or
  // tombstoned at the revision cited. Read through the revocation index
  // (schema v8; revocation.ts), which holds only receipts not yet revoked,
  // once it is ready; until then, the 1.0.1 scan of every receipt's JSON.
  noteRevocation("records","tombstones",Number(db.prepare(revocationIndexReady(db)?TOMBSTONE_REVOCATION_SQL:TOMBSTONE_REVOCATION_SCAN_SQL).run().changes));
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_learning_events'").get())db.exec(`DELETE FROM memory_learning_events WHERE
    source_id IN (SELECT id FROM memory_sources WHERE state='deleted')
    OR EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=source_id AND (t.revision IS NULL OR t.revision=source_revision))
    OR (record_id,record_version) IN (SELECT id,version FROM memory_records WHERE state='deleted')
    OR (prior_id,prior_version) IN (SELECT id,version FROM memory_records WHERE state='deleted');`);
  purgeForgottenEvolutionCopies(db);
  // fd-forgetsimple4-ARB W3 (F2): a backup made before a Forget brings its project notes back with their words: every message a forget
  // tombstone names (a forgotten source, or a source an owner-forgotten record rested on) marks the derived text citing it again, the
  // note keeping its flag and losing its words (project-tables.ts), as the live Forget's hook did (forgotten-messages-hook.ts)
  markProjectDerivedStale(db, db.prepare(`SELECT DISTINCT s.message_id AS m FROM memory_sources s WHERE s.message_id IS NOT NULL AND s.message_id<>'' AND s.kind!='bring-in' AND (
      EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id)
      OR EXISTS (SELECT 1 FROM memory_evidence e JOIN memory_tombstones t ON t.target_type='record' AND t.reason='owner-forget' AND t.target_id=e.record_id
        AND (t.revision IS NULL OR t.revision=e.record_version) JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version AND r.kind!='checkpoint' WHERE e.source_id=s.id))`).all().map(row => String(row.m)));
}

/** A record's project copies: the bring-in sources that records derived from it, at any depth (a promoted copy's own project copy),
 * rest on (bring-in.ts). Every one (no cap: a copy left out keeps the forgotten words), read by the derivations' primary key (parent first). */
const RECORD_COPIES = `WITH RECURSIVE kin(id,version) AS (SELECT child_id,child_version FROM memory_derivations WHERE parent_id=?1 AND (?2 IS NULL OR parent_version=?2)
    UNION SELECT d.child_id,d.child_version FROM kin k JOIN memory_derivations d ON d.parent_id=k.id AND d.parent_version=k.version)
  SELECT DISTINCT e.source_id AS id FROM kin k JOIN memory_evidence e ON e.record_id=k.id AND e.record_version=k.version
  JOIN memory_sources s ON s.id=e.source_id AND s.kind='bring-in' AND s.state!='deleted'`;

/** Every owner-forgotten record version, the seed of forgetClosureSql in a restore (a room's notes and line records stay out, 0.1.61 N2). */
const FORGET_SEED_SQL = `SELECT r.id,r.version FROM memory_records r WHERE r.kind NOT IN ('checkpoint','source') AND EXISTS (SELECT 1 FROM memory_tombstones t
  WHERE t.target_type='record' AND t.target_id=r.id AND (t.revision IS NULL OR t.revision=r.version) AND t.reason='owner-forget')`;

/** What one forget just tombstoned: the sources (revision null: every revision) and records it names. */
export type ForgetTargets = { sources: Array<{ id: string; revision: number | null }>; records: Array<{ id: string; revision: number | null }> };

/** Every stored line key (any scope), the set the live Forget (D12) and the restore (D4) pass to forgetNotebookLines. One seek first (D6): a
 * store with no notebook copy reads no 'import' row. */
export function storedLineKeys(db: DatabaseSync): Set<string> {
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return new Set();
  return new Set(db.prepare("SELECT content_hash AS h FROM memory_tombstones WHERE target_type='import' AND content_hash>='line:' AND content_hash<'line;'").all().map(row=>String(row.h)));
}

/** MAIN-RULING n4:21287 (2): a forget of words (memory/forget-one.ts, the live call and the start's finish pass) keys each line of a notebook
 * copy (any stored revision) that `holds` the words, in that copy's scope, as a record Forget keys its lines (forget.ts); applyStoredLineKeysAtStart
 * then takes those lines out of every copy. Every notebook copy, whatever bot it came from (fail closed: a copy is not read for its bot).
 * Answers how many keys it wrote. */
export function keyNotebookLinesHolding(db: DatabaseSync, holds: (line: string) => boolean): number {
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return 0;
  const epoch=Number((db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get() as { deletion_epoch?: number } | undefined)?.deletion_epoch ?? 0);
  const have=db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND target_id=? AND content_hash=? LIMIT 1"),put=db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,?,'owner-forget',?)");
  let written=0;
  const key=(scope:unknown,text:string)=>{for(const k of forgottenLineKeys(text.split("\n").filter(holds).join("\n")))if(!have.get(String(scope),k)){put.run(randomUUID(),String(scope),k,epoch,Date.now());written++;}};
  for(const row of db.prepare("SELECT s.scope_id AS scope,v.payload FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id WHERE v.source_id>='legacy:' AND v.source_id<'legacy;'").all() as Array<{scope:unknown;payload:unknown}>){
    let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{continue;}
    if(typeof text==="string")key(row.scope,text);
  }
  // an owner-edited chunk version (authority.ts correctMemory) holds its own words, not its revision's: its lines are keyed too, so the
  // edited-chunk sweep (forgetNotebookLines) ends it (ASTRA pre-check r20 pass 2)
  for(const row of db.prepare("SELECT scope_id AS scope,text FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND text!=''").all() as Array<{scope:unknown;text:unknown}>)key(row.scope,String(row.text));
  return written;
}

/** ASTRA :21377 High 1, MAIN-RULING :21381 (reach = the asking bot's copies only): a words forget from one bot's turn takes the lines holding
 * the words out of that bot's own notebook copies (its bot scopes) and no other bot's. The keys are this pass's own, never stored: a stored key
 * leaves every copy of every bot at the next start (applyStoredLineKeysAtStart). The owner's reach (bots null) keys and applies as before.
 * Answers how many copy versions it ended. */
export function forgetCopyLinesHolding(db: DatabaseSync, holds: (line: string) => boolean, bots: readonly string[] | null): number {
  if(bots===null){
    db.exec("BEGIN IMMEDIATE");
    try{keyNotebookLinesHolding(db,holds);db.exec("COMMIT");}catch(error){try{db.exec("ROLLBACK");}catch{/* the error below is the one that counts */}throw error;}
    return applyStoredLineKeysAtStart(db);
  }
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return 0;
  const scopes=new Set((db.prepare("SELECT id,owner_key AS k FROM memory_scopes WHERE kind='bot'").all() as Array<{id:unknown;k:unknown}>)
    .filter(row=>bots.some(bot=>String(row.k)===bot||String(row.k).startsWith(`${bot}#`))).map(row=>String(row.id)));
  const keyed=new Set<string>(),key=(scope:unknown,text:string)=>{if(scopes.has(String(scope)))for(const k of forgottenLineKeys(text.split("\n").filter(holds).join("\n")))keyed.add(k);};
  for(const row of db.prepare("SELECT s.scope_id AS scope,v.payload FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id WHERE v.source_id>='legacy:' AND v.source_id<'legacy;'").all() as Array<{scope:unknown;payload:unknown}>){
    let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{continue;}
    if(typeof text==="string")key(row.scope,text);
  }
  for(const row of db.prepare("SELECT scope_id AS scope,text FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND text!=''").all() as Array<{scope:unknown;text:unknown}>)key(row.scope,String(row.text));
  return applyLineKeys(db,keyed,scopes);
}

/** DESIGN-FORGETHEADINGS-1026 r3 D11 (MAIN-RULING :20083 open question): at every writable open, before listen (database.ts), the stored
 * line keys are applied to the notebook copies by the same function a Forget runs, so a heading an older build's key names leaves recall
 * without waiting for the owner's next Forget. No marker: the function is repeatable, so a store it already cleaned writes nothing. One
 * seek for a notebook copy and one read of the keys first (none = return). One transaction: a kill leaves nothing of it or all of it. When
 * it ended a chunk version, the epoch moves and one revocation job carries a 'q' target per ended version, as the Forget's (forget.ts). */
export function applyStoredLineKeysAtStart(db: DatabaseSync): number {
  return applyLineKeys(db,storedLineKeys(db));
}
/** The line pass over every notebook copy, or only the copies in `scopes` (forgetCopyLinesHolding). */
function applyLineKeys(db: DatabaseSync, keyed: ReadonlySet<string>, scopes?: ReadonlySet<string>): number {
  if(!keyed.size)return 0;
  db.exec("BEGIN IMMEDIATE");
  try{
    const epoch=1+Number((db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get() as { deletion_epoch?: number } | undefined)?.deletion_epoch ?? 0);
    const before=Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
    const copies=forgetNotebookLines(db,keyed,epoch,scopes);
    if(Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n)===before){db.exec("ROLLBACK");return 0;}
    if(copies.length){
      db.prepare("UPDATE memory_meta SET deletion_epoch=?,policy_revision=policy_revision+1 WHERE id=1").run(epoch);
      const id=randomUUID();
      for(const [record,version] of copies)addTarget(db,{id} as RevocationJob,"q",record,version);
      applyForgetTombstones(db,{sources:[],records:[]},{job:{id}});
    }
    db.exec("COMMIT");
    return copies.length;
  }catch(error){try{db.exec("ROLLBACK");}catch{/* the error below is the one that counts */}throw error;}
}

/** DESIGN-FORGETHEADINGS-1026 r2 D2-D6 (MAIN-RULING :19871, RULING-FIT :19968): the notebook copies an older build imported (legacy sources)
 * lose the keyed lines, and only them. Every stored revision holding one is blanked first (blankKeyedLines, same byte length, so evidence
 * offsets stay true); then each live chunk version V whose bytes overlap a keyed line is ended as before (a 'forgotten-copy' tombstone, words
 * gone, state deleted, receipts delete-pending) and replaced in the same commit, never rewritten in place (an index batch sent before the
 * Forget would mark the old words indexed, worker-controller.ts): when V is its id's newest version, active or archived, cites the
 * notebook's current revision, the notebook is active and not tombstoned and the id is not forgotten whole, successor S is cut from the
 * blanked revision (the importer's writes) with V's state and pin, above every stored and every tombstoned version of the id (a restored
 * older backup never reuses a denied version). No S when no words are left. Shared by the live Forget and the restore (which runs it before
 * it ends tombstoned versions, so it sees V live). Returns the versions ended here. */
export function forgetNotebookLines(db: DatabaseSync, keyed: ReadonlySet<string>, epoch = Number((db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get() as { deletion_epoch?: number } | undefined)?.deletion_epoch ?? 0), scopes?: ReadonlySet<string>): Array<[string, number]> {
  const copies:Array<[string,number]>=[],now=Date.now(),inReach=(scope:unknown)=>!scopes||scopes.has(String(scope));
  if(!keyed.size)return copies;
  const holding=new Map<string,Map<number,Array<[number,number]>>>(),ended=new Map<string,[string,Array<[number,number]>]>();
  // one payload held at a time (D6): the walk reads every stored notebook revision once
  for(const row of db.prepare("SELECT v.source_id AS id,v.revision,v.payload,s.scope_id AS scope FROM memory_source_versions v LEFT JOIN memory_sources s ON s.id=v.source_id WHERE v.source_id>='legacy:' AND v.source_id<'legacy;'").iterate() as Iterable<{id:string;revision:number;payload:unknown;scope:unknown}>){
    if(!inReach(row.scope))continue;
    let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{continue;}
    if(typeof text!=="string")continue;
    const ranges:Array<[number,number]>=[];let at=0;
    for(const line of text.split("\n")){const stop=at+Buffer.byteLength(line);if(forgottenLineKeys(line).some(key=>keyed.has(key)))ranges.push([at,stop]);at=stop+1;}
    if(ranges.length){const id=String(row.id);if(!holding.has(id))holding.set(id,new Map());holding.get(id)!.set(Number(row.revision),ranges);}
  }
  const put=db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?");
  for(const [source,revisions] of holding){
    const notebook=db.prepare("SELECT revision,state FROM memory_sources WHERE id=?").get(source) as {revision?:number;state?:string}|undefined,current=Number(notebook?.revision??-1);
    const refused=notebook?.state!=="active"||Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1").get(source,current));
    let cut:Buffer|undefined;
    for(const revision of revisions.keys()){
      const payload=blankKeyedLines(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(source,revision)?.payload,keyed);
      if(payload===undefined)continue;
      put.run(payload,source,revision);
      if(revision===current)cut=Buffer.from(String(JSON.parse(payload).text));
    }
    const done=new Set<string>();
    for(const row of db.prepare("SELECT r.id,r.version,r.text,r.scope_id AS scope,r.kind,r.assertion,r.state,r.owner_pinned AS pin,e.source_revision AS sr,e.start_byte AS b,e.end_byte AS e,(SELECT max(n.version) FROM memory_records n WHERE n.id=r.id) AS newest FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id>=? AND r.id<? AND r.text!='' AND e.source_id=?").all(`${source}:chunk:`,`${source}:chunk;`,source)){
      const id=String(row.id),version=Number(row.version),b=Number(row.b),e=Number(row.e);
      if(done.has(`${id}\0${version}`)||!(revisions.get(Number(row.sr))??[]).some(([from,to])=>from<e&&b<to))continue;
      done.add(`${id}\0${version}`);
      ended.set(`${id}\0${version}`,[String(row.text),forgottenSpans(String(row.text),b,e,revisions.get(Number(row.sr))!)]);
      db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,?,'forgotten-copy',?)").run(randomUUID(),id,version,epoch,now);
      db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(id,version);
      db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status!='deleted'").run(id,version);
      copies.push([id,version]);
      if(refused||!cut||(row.state!=="active"&&row.state!=="archived")||version!==Number(row.newest)||Number(row.sr)!==current)continue;
      if(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL LIMIT 1").get(id))continue;
      const text=cut.subarray(b,e).toString();
      if(!forgottenLineKeys(text).length)continue;
      const next=1+Math.max(version,Number((db.prepare("SELECT max(revision) AS m FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(id) as {m?:number|null}).m??0));
      insertMemoryRecord(db,{id,version:next,scopeId:String(row.scope),kind:String(row.kind),text,assertion:String(row.assertion),state:row.state==="archived"?"archived":"active",ownerPinned:Number(row.pin)?1:0,validFrom:now,createdAt:now});
      db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)").run(id,next,source,current,b,e);
      inheritEdge(db,{kind:"record",id,version:next},{kind:"source",id:source});
      db.prepare(row.state==="archived"?"INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending-archive','pending-archive',NULL)":"INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL)").run(id,next);
      db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    }
  }
  // an owner-edited chunk version (authority.ts correctMemory) holds its own words, not the bytes its evidence cites: one whose text holds a
  // keyed line is ended whole, with no successor (it has no blanked bytes to cut from); read first, written after the cursor (ASTRA pre-check r7)
  const edited:Array<[string,number]>=[];
  for(const row of db.prepare("SELECT id,version,text,scope_id AS scope FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND text!=''").iterate() as Iterable<{id:string;version:number;text:string;scope:unknown}>)
    if(inReach(row.scope)&&forgottenLineKeys(String(row.text)).some(key=>keyed.has(key)))edited.push([String(row.id),Number(row.version)]);
  // D8 (ASTRA r7 promoted-copy High): a record derived from a chunk under another id (Copy to, settings.ts promote; a copy of that copy; an
  // edit of the copy) holds the chunk's words, not its bytes: ended whole the same way when its own text holds a keyed line. A derived
  // record without one (the owner's own words) is kept (r7 D23: ending every derived record lost owner corrections). An unedited copy (Copy
  // to: the chunk's text; bring-in.ts: trimmed, cut at 1000 chars or an excerpt) is a verbatim piece of an ended chunk version's text, and
  // for a line cut by a chunk edge holds only a fragment with no key of its own (ASTRA c934153a17): ended too when that piece overlaps the line.
  // A chunk version an earlier Forget ended (any build, v1.0.25 included: text '' and a 'forgotten-copy' tombstone) has no words left, but its
  // blanked revision still holds its other lines: a copy matches that cut with each blanked byte as any byte but a newline (ASTRA r12).
  // That byte match applies only to a machine copy (every step a version 1 of a new id that supersedes nothing: Copy to, settings.ts
  // promote; bring-in.ts; never a proposal, routes.ts:206 / consolidate.ts:731): an owner edit (a version >= 2 anywhere on the chain,
  // authority.ts correctMemory) holds the owner's words and is ended only by a keyed line or a verbatim piece of the line (r13, FABLE
  // :20578). Both piece rules compare a record with its own root chunk only, never another notebook's (ASTRA 2966950780).
  const blanked=new Map<string,ReturnType<typeof blankedCut>>();
  for(const row of db.prepare("WITH RECURSIVE d(id,version,root,rv,copy) AS (SELECT child_id,child_version,parent_id,parent_version,child_version=1 AND child_id<>parent_id AND (SELECT supersedes_id FROM memory_records WHERE id=child_id AND version=1) IS NULL FROM memory_derivations WHERE parent_id>='legacy:' AND parent_id<'legacy;' UNION SELECT m.child_id,m.child_version,d.root,d.rv,d.copy AND m.child_version=1 AND m.child_id<>m.parent_id AND (SELECT supersedes_id FROM memory_records WHERE id=m.child_id AND version=1) IS NULL FROM memory_derivations m JOIN d ON m.parent_id=d.id AND m.parent_version=d.version) SELECT r.id,r.version,r.text,r.scope_id AS scope,d.root,d.rv,d.copy FROM d JOIN memory_records r ON r.id=d.id AND r.version=d.version WHERE NOT (r.id>='legacy:' AND r.id<'legacy;') AND r.text!=''").iterate() as Iterable<{id:string;version:number;text:string;scope:unknown;root:string;rv:number;copy:number}>){
    if(!inReach(row.scope))continue;
    const root=`${row.root}\0${row.rv}`;
    if(Number(row.copy)&&!blanked.has(root))blanked.set(root,blankedCut(db,String(row.root),Number(row.rv)));
    if((Number(row.copy)&&matchesBlankedCut(String(row.text),blanked.get(root)))||holdsEndedLine(String(row.text),ended.get(root))||forgottenLineKeys(String(row.text)).some(key=>keyed.has(key)))edited.push([String(row.id),Number(row.version)]);
  }
  // a bring-in copy's own source (bring-in.ts:186-189) holds the copied text too: its words leave with the record (ASTRA 0b8f863a2a)
  const brought=db.prepare("SELECT e.source_id AS s,e.source_revision AS r FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id AND s.kind='bring-in' WHERE e.record_id=? AND e.record_version=?");
  for(const [id,version] of new Map(edited.map(pair=>[`${pair[0]}\0${pair[1]}`,pair])).values()){
    for(const src of brought.all(id,version) as Array<{s:string;r:number}>)db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(JSON.stringify({deleted:"forgotten-copy"}),src.s,src.r);
    db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,?,'forgotten-copy',?)").run(randomUUID(),id,version,epoch,now);
    db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(id,version);
    db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status!='deleted'").run(id,version);
    copies.push([id,version]);
  }
  return copies;
}


/** The character spans of chunk text `text` (bytes [b,e) of its notebook revision) that a keyed line's byte range covers. */
function forgottenSpans(text:string,b:number,e:number,ranges:Array<[number,number]>):Array<[number,number]>{
  const bytes=Buffer.from(text),at=(n:number)=>bytes.subarray(0,n).toString().length;
  if(bytes.length!==e-b)return [[0,text.length]];
  return ranges.filter(([from,to])=>from<e&&b<to).map(([from,to])=>[at(Math.max(from,b)-b),at(Math.min(to,e)-b)]);
}
/** For a chunk version a line Forget ended (text '', its own 'forgotten-copy' tombstone): the blanked bytes its evidence cites and which of
 * them were a forgotten line (an all-space line of the revision); undefined when none was. */
function blankedCut(db:DatabaseSync,id:string,version:number):{bytes:Buffer;mask:Uint8Array}|undefined{
  const row=db.prepare("SELECT v.payload,e.start_byte AS b,e.end_byte AS e FROM memory_records r JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=r.id AND t.revision=r.version AND t.reason='forgotten-copy' JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision WHERE r.id=? AND r.version=? AND r.text='' LIMIT 1").get(id,version) as {payload?:unknown;b?:number;e?:number}|undefined;
  if(!row)return undefined;
  let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{return undefined;}
  if(typeof text!=="string")return undefined;
  const all=Buffer.from(text),b=Number(row.b),e=Number(row.e),mask=new Uint8Array(e-b);let at=0,any=false;
  for(const line of text.split("\n")){const stop=at+Buffer.byteLength(line);if(/^ +$/.test(line))for(let i=Math.max(at,b);i<Math.min(stop,e);i++){mask[i-b]=1;any=true;}at=stop+1;}
  return any?{bytes:all.subarray(b,e),mask}:undefined;
}
/** True when a machine copy's `text` (trimmed) lines up with the cut at some offset: equal on kept bytes, no newline on blanked ones, covering
 * a blanked byte (a bring-in cut of a chunk that is all forgotten line has no kept byte, ASTRA r12 pass 3), unless the piece is also the
 * cut's own kept bytes verbatim (a copy of kept words that merely fits a blanked run). */
function matchesBlankedCut(text:string,cut:{bytes:Buffer;mask:Uint8Array}|undefined):boolean{
  const piece=Buffer.from(text.trim());
  if(!cut||!piece.length||piece.length>cut.bytes.length)return false;
  let blanked=false;
  for(let k=0;k+piece.length<=cut.bytes.length;k++){
    let fits=true,blank=false;
    for(let i=0;i<piece.length&&fits;i++){
      if(cut.mask[k+i]){blank=true;fits=piece[i]!==10;}
      else fits=piece[i]===cut.bytes[k+i];
    }
    if(fits&&!blank)return false;
    blanked||=fits&&blank;
  }
  return blanked;
}
/** True when `text`, trimmed, is a verbatim piece of the copy's own root chunk version (ended by this pass) overlapping a span of the
 * forgotten line. */
function holdsEndedLine(text:string,root:[string,Array<[number,number]>]|undefined):boolean{
  const piece=text.trim();
  if(!piece||!root)return false;
  const [chunk,spans]=root;
  for(let at=chunk.indexOf(piece);at>=0;at=chunk.indexOf(piece,at+1))
    if(spans.some(([from,to])=>from<at+piece.length&&at<to))return true;
  return false;
}

/** Tombstone application for ONE forget (forget.ts), a deleted conversation or a deleted bot (capture.ts): the same end state as
 * applyMemoryTombstones for what it names, with nothing proportional to history before the commit. Inside the caller's
 * transaction: the named sources end (primary keys) with their own work, and copies brought in from them by their origin
 * (bounded). Everything else (more copies, PIP stances, the records resting on or derived from what ended, the receipts citing
 * them, evaluation bindings, what was learned) is a durable job (memory-revocation.ts): a small one finishes here within
 * INLINE_REVOCATION, a large one is left to the runner and resumes after a restart. Readers already refuse the material from
 * the caller's commit: the deletion-epoch bump, the tombstones and deny rows, read by ancestry (deny.ts). */
export function applyForgetTombstones(db: DatabaseSync, targets: ForgetTargets, options: { inline?: { rows: number; ms: number }; job?: Partial<RevocationJob>; before?: RevocationJob["phases"]; tail?: "all"; messages?: string; blank?: true; copiesOf?: readonly string[] } = {}): { sourceIds: string[]; pending: boolean; job: RevocationJob } {
  const markSource = db.prepare("UPDATE memory_sources SET state='deleted' WHERE id=? AND state!='deleted' AND (? IS NULL OR revision=?)");
  for (const t of targets.sources) markSource.run(t.id, t.revision, t.revision);
  const ended: RevocationTarget[] = targets.sources.map(t => ({ id: t.id, rev: t.revision }));
  // an owner Forget's record copies (MAIN :17070 (2b), bring-in.ts: a record derived from the forgotten one, resting on a bring-in source
  // that holds its text): found by the derivation, so also when none of the record's sources ends (a sibling keeps them, a room's notes).
  // And the copies of the records the Forget blanked beside it (forget.ts: the line record and same-byte copies on a message a sibling keeps).
  // They end and lose their words below; their message is not told to the learning purge (it is the original's, which may stay)
  const recordCopies: RevocationTarget[] = options.blank ? [...new Set([...targets.records.map(r => [r.id, r.revision] as const), ...(options.copiesOf ?? []).map(id => [id, null] as const)]
    .flatMap(([id, rev]) => db.prepare(RECORD_COPIES).all(id, rev).map(row => String(row.id))))].map(id => ({ id, rev: null })) : [];
  for (const t of recordCopies) markSource.run(t.id, null, null);
  endSourceWork(db, [...ended, ...recordCopies]);
  ended.push(...bringInCopiesOf(db, [...ended, ...recordCopies]));
  const job = forgetJob({ epoch: Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch), ...options.job });
  if (options.before) job.phases.unshift(...options.before);
  if (options.tail === "all") job.phases.splice(job.phases.indexOf("done"), 0, "all");
  for (const t of ended) noteSource(db, job, t.id, t.rev);
  // the records derived from the line record or a same-byte copy (their project copies, bring-in.ts, and promoted copies, settings.ts
  // promote: no source of their own) end with their words in the job's expand phase, as those derived from the forgotten record do (affect)
  for (const id of options.copiesOf ?? []) for (const row of db.prepare("SELECT version FROM memory_records WHERE id=?").all(id)) addTarget(db, job, "p", id, Number(row.version));
  // an owner Forget (1.0.25 MAIN :16579, :17070 (2) a/b): the forgotten source's own versions, a forgotten record's sources (the inline
  // ones here, the rest in its supporting phase: supportingTombstones) and their bring-in copies lose their words in this job, as a
  // deleted conversation's do, before the job row is written, so a restart resumes the rest with it. First: the words never wait on a
  // later phase (the learning purge waits on the background budget at a start)
  if (options.blank) for (const t of [...ended, ...recordCopies]) blankSourcePayloads(db, job, t.id, t.rev, JSON.stringify({ deleted: "forgotten" }));
  if (options.blank && job.phases.includes("sourcework")) job.phases = ["sourcework", ...job.phases.filter(phase => phase !== "sourcework")];
  // a deleted conversation's message ids, for the learning purge (one statement: the messages go in the same transaction)
  if (options.messages && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get())
    db.prepare("INSERT OR IGNORE INTO memory_revocation_targets(job_id,kind,id,rev) SELECT ?,'m',id,-1 FROM messages WHERE thread_id=?").run(job.id, options.messages);
  for (const t of targets.records) if (!job.record) job.record = { id: t.id, rev: t.revision, notes: false };
  const pending = startRevocationJob(db, job, options.inline ?? INLINE_REVOCATION);
  return { sourceIds: ended.map(t => t.id), pending, job };
}
export { addTarget };

/** Bounded tombstone application for ONE record id (PIP owner delete): marks
 * that record's versions (and anything derived from them) deleted, sets only
 * their projection receipts to delete-pending where they have not already been
 * deleted, and revokes only the disclosures that carried them. Nothing else is
 * touched, so other records' completed deletion receipts stay `deleted`.
 * applyMemoryTombstones keeps its installation-wide behaviour for every other
 * caller. Caller owns the surrounding transaction. */
export function applyRecordTombstone(db: DatabaseSync, recordId: string) {
  const affected=RECORD_TOMBSTONE_AFFECTED;
  db.prepare(`${affected} UPDATE memory_records SET state='deleted',owner_pinned=0 WHERE (id,version) IN (SELECT id,version FROM affected)`).run(recordId);
  // an owner identity delete forgets the words too, the same end state as every other forget (memory-revocation.ts affect)
  db.prepare(`${affected} UPDATE memory_records SET text='' WHERE (id,version) IN (SELECT id,version FROM affected) AND text!=''`).run(recordId);
  db.prepare(`${affected} UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending'
    WHERE lexical_status!='deleted' AND (record_id,record_version) IN (SELECT id,version FROM affected)`).run(recordId);
  // and the receipts that were shown one of their evidence sources (a quoted
  // reply, working context) without citing the record (revocation.ts)
  // index not ready: the request reads a bounded window of receipt rowids and a durable job the rest, never a scan of every receipt
  const deferred=revocationIndexReady(db)?null:deferRecordsScan(db,{recordIds:[recordId],sourceIds:[],via:1,cause:"record-tombstone",tombstoneOf:recordId});
  if(deferred){noteRevocation("records",deferred.deferred?"record-tombstone-deferred":"record-tombstone",deferred.revoked);return;}
  noteRevocation("records","record-tombstone",Number(db.prepare(`${affected} ${revocationIndexReady(db)?RECORD_TOMBSTONE_REVOCATION_TAIL:RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL}`).run(recordId).changes));
}

/** The receipts that cite forgotten material, read through the revocation
 * index. The *_SCAN_* statements are the 1.0.1 full scans of every receipt's
 * JSON: the path while the index is not ready, and the equivalence tests'
 * reference. Each index statement compares `+x.ref_id`/`+x.ref_version` where
 * the scan compared json_extract (no affinity on either), and reaches the rows
 * through CAST(x.ref_id AS TEXT), which every TEXT id it is compared with
 * implies (revocation.ts REF_MATCH). */
export const TOMBSTONE_REVOCATION_SQL = `UPDATE memory_disclosures SET state='revoked' WHERE state!='revoked' AND bundle_id IN (
    SELECT x.bundle_id FROM memory_records r CROSS JOIN memory_disclosure_refs x ON x.kind='record' AND CAST(x.ref_id AS TEXT)=r.id
      AND r.id=+x.ref_id AND r.version=+x.ref_version WHERE r.state='deleted'
    UNION SELECT x.bundle_id FROM memory_sources s CROSS JOIN memory_disclosure_refs x ON x.kind='source' AND CAST(x.ref_id AS TEXT)=s.id
      AND s.id=+x.ref_id WHERE s.state='deleted'
    UNION SELECT x.bundle_id FROM memory_tombstones t CROSS JOIN memory_disclosure_refs x ON x.kind='source' AND CAST(x.ref_id AS TEXT)=t.target_id
      WHERE t.target_type='source' AND EXISTS (SELECT 1 FROM memory_sources s WHERE s.id=+x.ref_id AND t.target_id=s.id AND (t.revision IS NULL OR t.revision=+x.ref_version)))`;
export const TOMBSTONE_REVOCATION_SCAN_SQL = `UPDATE memory_disclosures SET state='revoked' WHERE state!='revoked' AND (EXISTS (
      SELECT 1 FROM json_each(memory_disclosures.record_versions) j JOIN memory_records r
      ON r.id=json_extract(j.value,'$.id') AND r.version=json_extract(j.value,'$.version') WHERE r.state='deleted'
    ) OR EXISTS (SELECT 1 FROM json_each(memory_disclosures.source_versions) j JOIN memory_sources s
      ON s.id=json_extract(j.value,'$.id') WHERE s.state='deleted' OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id AND (t.revision IS NULL OR t.revision=json_extract(j.value,'$.revision')))))`;
/** After RECORD_TOMBSTONE_AFFECTED: the receipts citing one of its versions' ids, or an evidence source of one. */
export const RECORD_TOMBSTONE_REVOCATION_TAIL = `UPDATE memory_disclosures SET state='revoked' WHERE state!='revoked' AND bundle_id IN (
    SELECT x.bundle_id FROM memory_disclosure_refs x WHERE x.kind='record' AND ${REF_MATCH("SELECT id FROM affected")}
    UNION SELECT x.bundle_id FROM memory_disclosure_refs x WHERE x.kind='source' AND ${REF_MATCH("SELECT e.source_id FROM memory_evidence e JOIN affected a ON e.record_id=a.id AND e.record_version=a.version")})`;


/** Caller owns the surrounding offline restore transaction. */
export function pauseRestoredMemory(db: DatabaseSync) {
  // Recall rows and even an incomplete recall schema in a backup are disposable.
  // Remove only the closed registered derived inventory, before validating authority.
  dropSessionProofSchema(db); dropRecallViewSchema(db);
  if (!validateMemorySchema(db).size) return false;
  ensureRecallViewSchema(db); ensureSessionProofSchema(db);
  if (Number(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('team_identities','project_settings')").get()!.n)===2) ensureExternalRecallEpoch(db);
  db.exec("UPDATE memory_meta SET mode='paused',policy_revision=policy_revision+1 WHERE id=1;");
  parkRetiredLeasedJobs(db);
  db.prepare("UPDATE memory_jobs SET status='pending',lease_owner=NULL,lease_until=0,lease_generation=lease_generation+1 WHERE status='leased'").run();
  revokeAllDisclosures(db,"restore");
  db.prepare("UPDATE memory_projection_receipts SET lexical_status=CASE WHEN (SELECT r.state FROM memory_records r WHERE r.id=record_id AND r.version=record_version)='active' THEN 'pending' ELSE 'pending-archive' END,embedding_status='pending' WHERE lexical_status!='delete-pending'").run();
  applyMemoryTombstones(db);
  return true;
}

/** Existing destination is held by the installation restore lease. */
export function mergeDestinationMemoryDeletions(destination: string, candidate: string) {
  completeLegacyForgetsBeforeRestore(join(destination,"messages.db")); // cause10 v2 r4: an older build's queued Forget is keyed before its ledger is read (legacy-forget-keys.ts)
  const original=join(destination,"messages.db"), target=join(candidate,"messages.db");
  if(!existsSync(original))return {merged:0,history:"backup-only"};
  const stat=lstatSync(original);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error("UNSAFE_MEMORY_LEDGER");
  let rows: Array<Record<string,unknown>>, denyRows: Array<Record<string,unknown>> = [], exclusionRows: Array<Record<string,unknown>> = [], familyRows: Array<Record<string,unknown>> = [], identity:string, epoch:number;
  // A damaged or newer-schema destination is exactly the case the app tells
  // people to restore for (audit A-2): memory salvage may proceed, and the review
  // records that its deletion ledger could not be read. Installation replacement
  // separately requires preservation of permanent HighLevel marks.
  try {
    const source=openSqlite(original,{readOnly:true});
    try {
      if(!validateMemorySchema(source).size)return {merged:0,history:"legacy-destination"};
      rows=source.prepare("SELECT * FROM memory_tombstones").all();
      denyRows=source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_deny'").get()?source.prepare("SELECT * FROM memory_deny").all():[];
      // Exclusion producer: live family Forget (recall-s1s2k). Restore consumer: recall-fix-b.
      // Transcript sources deliberately survive N2; record tombstones alone cannot stop a new publication identity.
      if(source.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_checkpoint_exclusions'").get()) {
        exclusionRows=source.prepare('SELECT * FROM memory_checkpoint_exclusions').all();
        familyRows=source.prepare('SELECT h.* FROM memory_checkpoint_heads h WHERE EXISTS(SELECT 1 FROM memory_checkpoint_exclusions e WHERE e.family_id=h.family_id)').all();
      }
      const meta=source.prepare("SELECT installation_id,deletion_epoch FROM memory_meta WHERE id=1").get()!;
      identity=String(meta.installation_id);epoch=Number(meta.deletion_epoch);
    } finally {source.close();}
  } catch {
    return {merged:0,history:"destination-ledger-unreadable"};
  }
  const db=openSqlite(target);
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    if(!existsSync(target)||!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages'").get()) {
      db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY,active_leaf_id TEXT);");
    }
    migrateMemorySchema(db);
    db.exec("BEGIN IMMEDIATE");
    const insert=db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,?,?,?,?,?,?,?)");
    for(const row of rows)insert.run(String(row.id),String(row.target_type),String(row.target_id),row.revision as number|null,row.content_hash as string|null,Number(row.epoch),String(row.reason),Number(row.created_at));
    // a deleted conversation's or bot's deny rows travel with the tombstones (the target was migrated above: the table exists)
    const deny=db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES(?,?,?,?)");
    for(const row of denyRows)deny.run(String(row.kind),String(row.id),Number(row.epoch),Number(row.created_at));
    // Carry only family identity and its sequence watermark, never a positive head from the destination.
    // The backup may predate the first publication, but exclusions still need their foreign-key parent.
    const family=db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,state) VALUES(?,?,?,?,'forgotten') ON CONFLICT(family_id) DO UPDATE SET sequence=max(sequence,excluded.sequence)");
    for(const row of familyRows)family.run(String(row.family_id),String(row.scope_id),String(row.thread_id),Number(row.sequence));
    const exclusion=db.prepare('INSERT OR IGNORE INTO memory_checkpoint_exclusions(family_id,source_id,source_revision) VALUES(?,?,?)');
    for(const row of exclusionRows)exclusion.run(String(row.family_id),String(row.source_id),Number(row.source_revision));
    db.prepare("UPDATE memory_meta SET installation_id=?,deletion_epoch=max(deletion_epoch,?),policy_revision=policy_revision+1 WHERE id=1").run(identity,epoch);
    pauseRestoredMemory(db);
    // A promoted child can be set aside while its parent and the evidence linking it to a project copy stay live.
    cleanSetAside(() => db.prepare(`${affectedSql(true)}
      SELECT target_id FROM memory_tombstones WHERE target_type='source' AND revision IS NULL
      UNION SELECT id FROM memory_sources WHERE kind='bring-in' AND state='deleted'
      UNION SELECT id FROM affected`).all().map(row => String(row.target_id)), { dir: candidate });
    bumpWriteEpoch(db); // the candidate is a different file from any whose figures were cached
    db.exec("COMMIT");
    return {merged:rows.length,history:"destination-ledger-preserved"};
  } catch(error) {try{db.exec("ROLLBACK");}catch{/* no transaction */}throw error;}
  finally{db.close();}
}

function affectedSql(deny: boolean) {
  return `WITH RECURSIVE affected(id,version) AS (
      SELECT r.id,r.version FROM memory_records r WHERE EXISTS (
        SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND (t.revision IS NULL OR (t.revision=r.version AND t.reason<>'forgotten-copy')))
      UNION SELECT e.record_id,e.record_version FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id WHERE s.state='deleted' OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=e.source_id AND (t.revision IS NULL OR t.revision=e.source_revision))
      ${deny ? "UNION SELECT r.id,r.version FROM memory_records r WHERE r.scope_id IN (SELECT id FROM memory_deny WHERE kind='scope')" : ""}
      UNION SELECT d.child_id,d.child_version FROM memory_derivations d JOIN affected a ON d.parent_id=a.id AND d.parent_version=a.version
    )`;
}
