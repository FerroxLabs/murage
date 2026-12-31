import "../../shared/win-hide-child-process.mjs";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { dropSessionProofSchema, ensureSessionProofSchema } from './session-proof-schema.ts';
// Offline helpers: no runtime configuration, Store or provider imports.
import { existsSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { mergeDestinationHighLevelMarks, missingHighLevelMarks } from "../highlevel/thread-marks-restore.ts";
import { join } from "node:path";
import { clearAlarmConsent } from "../phones/alarm-consent.ts";
import { carrySharedMark, missingSharedMark } from "../phones/shared-mark.ts";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { dropRecallViewSchema, ensureRecallViewSchema, ensureExternalRecallEpoch } from './recall-view-schema.ts';
import { migrateMemorySchema, validateMemorySchema } from "./schema.ts";
import { reconcilePipStances } from "./pip-stance.ts";
import { purgeForgottenEvolutionCopies } from "./evolution-forgetting.ts";
import { RESTORE_REVIEW_FILE, readRestoreReview } from "../../electron/restore-review.mjs";
import { writeFileAtomic } from "../atomic.ts";
import { detachRestoredLedgerAccounts, mergeDestinationConnectedLedger, missingConnectedLedgerRecords, readJournalFile } from "../connected-app-journal.ts";
import { indexQuarantines, MOVED_SUFFIXES } from "./index-quarantine.ts";
import { bumpWriteEpoch } from "../app-write-revision.ts";
import { PARK_SQL, parkRetiredLeasedJobs } from "./park.ts";
import { addTarget, blankSourcePayloads, scrubForgottenSpans, bringInCopiesOf, forgetClosureSql, MEMBER_BRING_IN_SQL, TOMBSTONE_ID, deferRecordsScan, endSourceWork, forgetJob, INLINE_REVOCATION, noteSource, startRevocationJob, type RevocationJob, type RevocationTarget } from "./memory-revocation.ts";
import { noteRevocation, RECORD_TOMBSTONE_AFFECTED, RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL, revocationIndexReady, revokeAllDisclosures } from "./revocation.ts";
import { REF_MATCH } from "./revocation-ref-match.ts";
import { completeLegacyForgetsBeforeRestore } from "./legacy-forget-keys.ts";
import { LEDGER_DAMAGED, LEDGER_LAYOUT_UNREADABLE, ledgerDamaged, readLedger } from "./ledger-read.ts";
import { InstallationSnapshotError } from "../installation-snapshot-error.ts";
import { blankKeyedLines, blankLinesNotIn, forgottenLineKey, forgottenLineKeys, lineKeyed, phraseLineKey, selectedNotebookKeys } from "./line-keys.ts";
import { finishRestoredNotebooks } from "./kept-passes.ts";
import { forgetForm, forgetNotebookLines as forgetFileLines, notebookFolderBot } from "../workspace.ts";
import { insertMemoryRecord, writeLineSuccessor } from "./record-write.ts";
import { PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import { recordLines, recordQuoteKeys } from "./word-sequence.ts";
import { foldWords, matchesInsideLine } from "./forget-match.ts";
import { containsForgottenPhrase, holdsDigest, FORGET_VACUUM_DDL, forgetRows, phraseDigest, putPhrase } from "./forgotten-phrases.ts";
import { cleanSetAside, setAsidePlaceExists, setAsidePlacePath, setAsideRowsKept, type Span } from "./set-aside.ts";
import { createHash, randomUUID } from "node:crypto";
import { commitRevoke, inheritEdge } from "./revoke-commit.ts";
import { markProjectDerivedStale } from "../project-tables.ts";
import { syncThreadSummary } from "../thread-summary.ts";
import { carryCoreForgets, claimWithForgetStamp, coreForgetsRefusal, cutSelectedCopies } from "../memcore/restore-forgets.ts";
export { RECORD_TOMBSTONE_AFFECTED, RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL };
export { carryCoreForgets, claimWithForgetStamp, coreForgetsRefusal };

/** Main holds both stopped installations' leases until selection publication. */
export function mergeOriginalMemoryDeletions(original: string, candidate: string) {
  const review=readRestoreReview(candidate);
  if(review?.version!==1||review.status!=="review-required"||!Array.isArray(review.modifications))throw new Error("INVALID_RESTORE_MEMORY_REVIEW");
  const marksRetained=mergeDestinationHighLevelMarks(original,candidate);
  const sharedMark=carrySharedMark(original,candidate);
  const result=mergeDestinationMemoryDeletions(original,candidate);
  // the memory core's forgets of the original travel too (memcore/restore-forgets.ts); a carry that cannot finish stops before selection
  let core: ReturnType<typeof carryCoreForgets>;
  try { core=carryCoreForgets(original,candidate); }
  catch (cause) { throw coreForgetsRefusal(cause, "restore"); }
  // A connected-app action the original left unresolved keeps blocking its repeat in the restored installation.
  const ledger=mergeDestinationConnectedLedger(original,candidate);
  detachRestoredLedgerAccounts(candidate);
  // Separate restore holds both leases here. Undo can return to this file without another write.
  const path = join(original, "messages.db"), stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("UNSAFE_MEMORY_LEDGER");
    let db: DatabaseSync | undefined;
    try {
      db = openSqlite(path);
      db.exec("PRAGMA synchronous=FULL");
      clearAlarmConsent(db);
    } catch (error) {
      // A damaged original must still be replaceable. Repairing the file invalidates its seal.
      if (!ledgerDamaged(error)) throw error;
    } finally { db?.close(); }
  }
  const modifications=[...review.modifications,{component:"messages.db",action:`Current original memory ledger: ${result.history}; ${result.merged} tombstones retained before selection`},
    ...(marksRetained?[{component:"messages.db",action:`${marksRetained} permanent HighLevel conversation marks retained before selection`}]:[]),
    ...(sharedMark?[{component:"messages.db",action:"The record that a bot was shared on this computer retained before selection"}]:[]),
    ...(core.phrases||core.owed||core.notes||core.records?[{component:"memcore.db",action:`Memory core: ${core.phrases} forgotten phrases, ${core.owed} unfinished forgets, ${core.notes} forgotten notes and ${core.records} forgotten older memories of the original installation kept forgotten before selection`}]:[]),
    ...(ledger.merged?[{component:"connected-app-ledger.db",action:`${ledger.merged} connected app records from the original installation kept, still marked as possibly sent`}]:[])];
  writeFileAtomic(join(candidate,RESTORE_REVIEW_FILE),JSON.stringify({...review,modifications})+"\n",{mode:0o600});
  return result;
}

function recordPress(row: Record<string,unknown>) {
  return row.target_type==="import" && (row.reason==="notebook-pending" || row.reason==="notebook-complete") && /^(?:p?line|text|words):/.test(String(row.content_hash));
}

/** Forgotten material leaves memory everywhere it went: records resting on
 * it, records derived from those, and (0.1.61 lane M) a note brought into a
 * project from it (bring-in.ts: its source names what it came from). */
export function applyMemoryTombstones(db: DatabaseSync, fresh: Array<Record<string,unknown>> = []) {
  const keys = new Set(fresh.filter(recordPress).map(row=>String(row.content_hash)));
  if (keys.size) {
    forgetRepetitions(db,keys,Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch));
  }
  // MAIN :18094 (1): a backup made after the kept notebook's import and before a record Forget holds the forgotten line in the notebook's
  // stored text, and the import never reads an unchanged MEMORY.md again: every line a merged line key names is blanked in every notebook
  // revision and each live chunk version holding one is ended and replaced from the blanked revision, the end state the live Forget left
  // (forget.ts). First (DESIGN-FORGETHEADINGS-1026 D4): before the tombstoned versions end below, so it reads V's state and pin from the backup;
  // a backup that already holds the successor has blanked revisions, nothing overlaps and nothing is written.
  forgetNotebookLines(db,new Set([...storedLineKeys(db),...keys]));
  // H207c: a backup made before a record Forget holds the record's bytes in the message a sibling keeps and in the records quoting it:
  // they leave as the live Forget's commit left them (forget.ts), before the tombstoned sources are blanked below
  scrubForgottenSpans(db,ownerForgetSpans(db));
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
  // MC63 restore carry item 2: a chat's derived preview (thread_summary, the All chats line) never shows a line a Forget ended, the end state
  // the live Forget left (memory-revocation.ts endedLines); a backup made before the Forget holds the old preview. Only chats with a preview
  // and an ended or tombstoned line are read again (at most SUMMARY_WALK_ROWS lines each, thread-summary.ts)
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_summary'").get())for(const row of db.prepare(`SELECT DISTINCT s.thread_id AS t FROM memory_sources s
      WHERE s.thread_id IS NOT NULL AND s.message_id IS NOT NULL AND s.message_id<>'' AND EXISTS (SELECT 1 FROM thread_summary x WHERE x.thread_id=s.thread_id)
      AND (s.state='deleted' OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id))`).all())syncThreadSummary(db,String(row.t));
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
  return new Set(db.prepare("SELECT content_hash AS h FROM memory_tombstones WHERE target_type='import' AND ((content_hash>='line:' AND content_hash<'line;') OR (content_hash>='pline:' AND content_hash<'pline;'))").all().map(row=>String(row.h)));
}

/** MAIN-RULING :33090 (1): a bot's own Forget of a line is kept with its requester in the shape cl-restorecombo6c documents for a carry
 * without memcore.db (memcore/note-store.ts: transcript_index_state rows named forgotten_requester_1026:[kind,id,requester]; "" = the owner,
 * every bot). Built against that shape, not a second store: kind 'line', id the line key. A restore replays it for that bot only.
 * MAIN-RULING :33146 (A2): one row per requester+line; each Forget stamps it with its time in its cursor (6c reads names only), always above
 * every stamp this home holds, so a Forget of the same line after a backup that holds the row is still newer than that backup. A time, not a
 * count: two homes that began as one count apart, and equal counts said the other home had the Forget already. In thousands: 1.0.26 adds one
 * to the highest stamp, so what it writes is seen to be no time (stampTime). */
const LINE_REQUESTER="forgotten_requester_1026:",LINE_REQUESTER_BOUNDS=[LINE_REQUESTER,"forgotten_requester_1026;"] as const;
/** A longer line a bot's Forget took, by its line key: only 1.0.26 reads it (its restore takes the first three parts of the name), because it knows
 * no heldLineKeys key. That key leaves the list number out, so `60418. Gate code` also names the owner's `93752. Gate code`: this version's restore
 * passes it over and finds the longer line by its heldLineKeys. The name is carried whole, also through a restore in 1.0.26. */
const LONGER_LINE="longer";
/** When a stamp's Forget was made; Infinity when it is a count of 1.0.26, so nothing is said to be later. */
const stampTime=(stamp: number)=>stamp>=1e15&&stamp%1000===0?stamp/1000:Infinity;
export function keepLineForgetRequester(db: DatabaseSync, keys: Iterable<string>, requester: string, owed = false, longer = false) {
  const last=Number(db.prepare("SELECT coalesce(max(cursor),0) AS n FROM transcript_index_state WHERE name>=? AND name<?").get(...LINE_REQUESTER_BOUNDS)?.n);
  const stamp=Math.max(Date.now(),Math.floor(last/1000)+1)*1000;
  const keep=db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,?,?) ON CONFLICT(name) DO UPDATE SET cursor=excluded.cursor,done=1,skipped=max(skipped,excluded.skipped)");
  for(const key of keys)keep.run(LINE_REQUESTER+JSON.stringify(["line",key,requester,...longer?[LONGER_LINE]:[]]),stamp,owed?1:0); if(owed)nothingOwedAt.delete(db);
}
const sha=(text: string)=>createHash("sha256").update(text).digest("hex");
/** FORGETTOOLKILL: what the live notebook pass of a memory's text takes besides its own lines (workspace.ts forgetNotebookLines), word-free, so a
 * start or a restore takes the same lines: `text:` the whole text as a whole word (`contains`), `form:` a sentence of it inside a longer line,
 * `same:` a shorter line of it; each with its length. */
export function heldLineKeys(text: string): string[] {
  const forms=[...new Set(text.split("\n").map(forgetForm))].filter(form=>form.length>=8);
  return [...phraseDigest(text).folded.map(row=>`text:${row.units}:${row.digest}`),
    ...forms.map(form=>`${matchesInsideLine(form)?"form":"same"}:${form.length}:${sha(form)}`)];
}
/** Rebuild independent saves before restore ends their old versions. A later re-telling has no such tombstone. */
export function forgetRepetitions(db: DatabaseSync, keys: ReadonlySet<string>, epoch: number, selected?: string) {
  const match = recordLines(keys);
  // Chat excerpts and working notes follow their source, imported chunks their byte ranges. Owner edits have no such evidence.
  const copies: Array<[string, number, string, string | undefined]> = [];
  for (const row of db.prepare(`SELECT id,version,text,owner_pinned FROM memory_records r WHERE state!='deleted' AND text!='' AND id<>?
    AND kind NOT IN ${PIP_ALL_KINDS_SQL}
    AND ((id NOT LIKE 'legacy:%' AND kind NOT IN ('source','checkpoint')) OR NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.record_id=r.id AND e.record_version=r.version))
    AND (? OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND t.revision=r.version AND t.reason='forgotten-copy'))`).iterate(selected ?? "",selected ? 1 : 0)) {
    const text = String(row.text), cut = match.cut(text,row.owner_pinned===1);
    if (cut === text) continue;
    // A second explicit press on a separately saved copy owes its own notebook pass (FN8).
    const line = forgottenLineKey(text);
    const key = !text.includes("\n") && line && keys.has(line) ? recordQuoteKeys(text.trim())[0] ?? line : undefined;
    copies.push([String(row.id),Number(row.version),cut,key]);
  }
  for (const [record,version,cut,key] of copies) {
    writeLineSuccessor(db,record,version,cut,epoch);
    if (key) db.prepare("UPDATE memory_tombstones SET content_hash=? WHERE target_type='record' AND target_id=? AND revision=? AND reason='forgotten-copy' AND epoch=?").run(key,record,version,epoch);
  }
}

/** Whether a line is named by one of `keys`: a line key (line-keys.ts) or a heldLineKeys key. */
type LineMatch = (line: string, file?: string, index?: number, lines?: string[]) => boolean;
export function holdsHeldLine(keys: ReadonlySet<string>): LineMatch {
  const rows=[...keys].flatMap(key=>{const [,kind,units,digest]=/^(text|form|same):(\d+):(\w+)$/.exec(key)??[];return digest?[{kind,units:Number(units),digest}]:[];});
  const words=rows.filter(row=>row.kind==="text"),forms=rows.filter(row=>row.kind!=="text");
  const exact=(line:string)=>{
    if(lineKeyed(line,keys)||holdsDigest(words,line))return true;
    const form=forms.length?forgetForm(line):"";
    return forms.some(row=>{
      if(row.kind==="same")return form.length===row.units&&sha(form)===row.digest;
      for(let at=0;at+row.units<=form.length;at++)if(sha(form.slice(at,at+row.units))===row.digest)return true;
      return false;
    });
  };
  // The matcher lives for one pass. Repeated short lines across a fleet need only one digest scan.
  const seen=new Map<string,boolean>();
  return line=>{
    const cached=seen.get(line);
    if(cached!==undefined)return cached;
    const hit=exact(line);
    if(line.length<=256 && seen.size<4096)seen.set(line,hit);
    return hit;
  };
}
/** A saved copy (set-aside.ts) that holds nothing but these lines. One with another fact, or no text, is not theirs to remove. */
export function onlyHeldLines(keys: ReadonlySet<string>) {
  const quotes=recordLines(keys);
  return (table: string,row: Record<string,unknown>)=>table==="memory_records"&&typeof row.text==="string"&&!!row.text.trim()&&
    row.text.split("\n").every((line,i,lines)=>!line.trim()||lineKeyed(line,keys)||quotes.edit(line,undefined,i,lines)===true);
}
/** The same saved copies in a restored folder, for the Forgets its backup does not know. */
function savedCopiesOf(rows: Array<Record<string,unknown>>) {
  const keys=new Set(rows.filter(recordPress).map(row=>String(row.content_hash)));
  return keys.size?{words:()=>true,inReach:onlyHeldLines(keys)}:{};
}
export const requiredBotFiles=(keys:ReadonlySet<string>)=>[...keys].filter(key=>key.startsWith("file:")).map(key=>key.slice(5));
/** FORGETTOOLKILL: the lines each bot's own Forget still owes that bot's notebook (`owed` above: skipped=1, written in the Forget's commit), by bot. */
export function owedBotLines(db: DatabaseSync, currentOnly=false): Map<string,Set<string>> {
  const owed=new Map<string,Set<string>>();
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_index_state'").get())return owed;
  for(const row of db.prepare("SELECT name FROM transcript_index_state WHERE name>=? AND name<? AND skipped=1 AND done>=?").all(...LINE_REQUESTER_BOUNDS,currentOnly?1:0)){
    const [,key,bot]=JSON.parse(String(row.name).slice(LINE_REQUESTER.length)) as [string,string,string];
    owed.set(bot,(owed.get(bot)??new Set()).add(key));
  }
  return owed;
}
/** The bot's notebook no longer holds these: nothing is owed, the keys stay for a restore of an older backup. */
export function botLinesCleaned(db: DatabaseSync, bot: string, keys: Iterable<string>) {
  const done=db.prepare("UPDATE transcript_index_state SET skipped=0 WHERE name=?");
  for(const key of keys)done.run(LINE_REQUESTER+JSON.stringify(["line",key,bot]));
}
function lineForgetRequesters(db: DatabaseSync): Map<string,number> {
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_index_state'").get())return new Map();
  return new Map(db.prepare("SELECT name,cursor FROM transcript_index_state WHERE name>=? AND name<?").all(...LINE_REQUESTER_BOUNDS).map(row=>[String(row.name),Number(row.cursor)]));
}

/** MAIN-RULING n4:21287 (2): a forget of words (memory/forget-one.ts, the live call and the start's finish pass) keys each line of a notebook
 * copy (any stored revision) that `holds` the words, in that copy's scope, by its exact text when `exact` says so (a phrase or words Forget:
 * line-keys.ts phraseLineKey; the key without list numbers would take another bot's `93752. Gate code` with a forgotten `60418. Gate code`,
 * Astra r9 High), else as a record Forget keys its lines (a true by-id Forget: forgottenLineKey, so the line renumbered stays out of the next
 * import, MAIN-RULING :44050); applyStoredLineKeysAtStart then takes those lines out of every copy. Every notebook copy, whatever bot it came
 * from (fail closed: a copy is not read for its bot). Answers how many keys it wrote. */
export function keyNotebookLinesHolding(db: DatabaseSync, holds: LineMatch, exact: (line: string) => boolean): number {
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return 0;
  const epoch=Number((db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get() as { deletion_epoch?: number } | undefined)?.deletion_epoch ?? 0);
  const have=db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND target_id=? AND content_hash=? LIMIT 1"),put=db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,?,'owner-forget',?)");
  let written=0;
  const key=(scope:unknown,text:string)=>{for(const k of new Set(text.split("\n").filter((line,i,lines)=>holds(line,undefined,i,lines)).flatMap(line=>keysOf(line,exact))))if(!have.get(String(scope),k)){put.run(randomUUID(),String(scope),k,epoch,Date.now());written++;}};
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
export function forgetCopyLinesHolding(db: DatabaseSync, holds: (line: string) => boolean, bots: readonly string[] | null, exact: (line: string) => boolean, extra?: ReadonlySet<string>): number {
  if(bots===null){
    db.exec("BEGIN IMMEDIATE");
    try{keyNotebookLinesHolding(db,holds,exact);db.exec("COMMIT");}catch(error){try{db.exec("ROLLBACK");}catch{/* the error below is the one that counts */}throw error;}
    return applyStoredLineKeysAtStart(db);
  }
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return 0;
  const keys=copyLineKeysHolding(db,holds,bots,exact);
  for(const key of extra??[])keys.add(key);
  return applyLineKeys(db,keys,botScopes(db,bots));
}
const botScopes=(db: DatabaseSync, bots: readonly string[]): Set<string> => new Set((db.prepare("SELECT id,owner_key AS k FROM memory_scopes WHERE kind='bot'").all() as Array<{id:unknown;k:unknown}>)
  .filter(row=>bots.some(bot=>String(row.k)===bot||String(row.k).startsWith(`${bot}#`))).map(row=>String(row.id)));
/** A held line's key: its exact text for a phrase or words Forget (Astra r9 High), its words without list marks for a true by-id Forget
 * (MAIN-RULING :44050: the by-id replay protection keeps its line renumbered out). */
const keysOf=(line:string,exact:(line:string)=>boolean):string[]=>exact(line)?[phraseLineKey(line)]:forgottenLineKeys(line);
/** FORGET-DESIGN-1222 B1 SCAN: the line keys of every stored notebook copy line `holds` matches, in the copies of `bots` (null: every copy).
 * Reads only; a phrase Forget owes these keys before it cuts anything (forget-one.ts forgetPhraseStopped), each the line's exact key; a
 * by-id pass's lines (`exact` false) are keyed without list numbers, as before (keysOf). */
export function copyLineKeysHolding(db: DatabaseSync, holds: (line: string) => boolean, bots: readonly string[] | null, exact: (line: string) => boolean): Set<string> {
  const keyed=new Set<string>();
  if(!db.prepare("SELECT 1 FROM memory_sources WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get())return keyed;
  const scopes=bots===null?null:botScopes(db,bots);
  const key=(scope:unknown,text:string)=>{if(!scopes||scopes.has(String(scope))){for(const line of text.split("\n").filter(holds))for(const k of keysOf(line,exact))keyed.add(k);}};
  for(const row of db.prepare("SELECT s.scope_id AS scope,v.payload FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id WHERE v.source_id>='legacy:' AND v.source_id<'legacy;'").all() as Array<{scope:unknown;payload:unknown}>){
    let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{continue;}
    if(typeof text==="string")key(row.scope,text);
  }
  for(const row of db.prepare("SELECT scope_id AS scope,text FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND text!=''").all() as Array<{scope:unknown;text:unknown}>)key(row.scope,String(row.text));
  return keyed;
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
  const matchLines=recordLines(keyed);
  const selected = [...keyed].some(key => key.startsWith("pline:")) ? selectedNotebookKeys(db) : new Set<string>();
  type Range = [number, number, string?];
  const exactCuts = new Map<string, { text: string; spans: Array<[number,number]>; key: string }>();
  const holding=new Map<string,Map<number,Range[]>>(),ended=new Map<string,[string,Array<[number,number]>]>();
  // one payload held at a time (D6): the walk reads every stored notebook revision once
  for(const row of db.prepare("SELECT v.source_id AS id,v.revision,v.payload,s.scope_id AS scope FROM memory_source_versions v LEFT JOIN memory_sources s ON s.id=v.source_id WHERE v.source_id>='legacy:' AND v.source_id<'legacy;'").iterate() as Iterable<{id:string;revision:number;payload:unknown;scope:unknown}>){
    if(!inReach(row.scope))continue;
    let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{continue;}
    if(typeof text!=="string")continue;
    const ranges:Range[]=matchLines.spans(text);
    if(selected.size){
      const bytes=Buffer.from(text);
      for(const range of ranges){
        const [start,end]=range;
        if((start===0||bytes[start-1]===10)&&(end===bytes.length||bytes[end]===10)){
          const key=phraseLineKey(bytes.subarray(start,end).toString());
          if(selected.has(key))range[2]=key;
        }
      }
    }
    if(ranges.length){const id=String(row.id);if(!holding.has(id))holding.set(id,new Map());holding.get(id)!.set(Number(row.revision),ranges);}
  }
  const put=db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?");
  for(const [source,revisions] of holding){
    const notebook=db.prepare("SELECT revision,state FROM memory_sources WHERE id=?").get(source) as {revision?:number;state?:string}|undefined,current=Number(notebook?.revision??-1);
    const refused=notebook?.state!=="active"||Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1").get(source,current));
    let cut:Buffer|undefined;
    for(const [revision,ranges] of revisions){
      const payload=blankKeyedLines(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(source,revision)?.payload,ranges);
      if(payload===undefined)continue;
      put.run(payload,source,revision);
      if(revision===current)cut=Buffer.from(String(JSON.parse(payload).text));
    }
    const done=new Set<string>();
    for(const row of db.prepare("SELECT r.id,r.version,r.text,r.scope_id AS scope,r.kind,r.assertion,r.state,r.owner_pinned AS pin,e.source_revision AS sr,e.start_byte AS b,e.end_byte AS e,(SELECT max(n.version) FROM memory_records n WHERE n.id=r.id) AS newest FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id>=? AND r.id<? AND r.text!='' AND e.source_id=?").all(`${source}:chunk:`,`${source}:chunk;`,source)){
      const id=String(row.id),version=Number(row.version),b=Number(row.b),e=Number(row.e);
      if(done.has(`${id}\0${version}`)||!(revisions.get(Number(row.sr))??[]).some(([from,to])=>from<e&&b<to))continue;
      done.add(`${id}\0${version}`);
      const root=`${id}\0${version}`, textBefore=String(row.text);
      const hits=revisions.get(Number(row.sr))!.filter(([from,to])=>from<e&&b<to);
      const key=hits.every(hit=>hit[2])?hits[0]![2]:undefined;
      const spans=(exact:boolean)=>forgottenSpans(textBefore,b,e,hits.filter(hit=>!!hit[2]===exact).map(([from,to])=>[from,to]));
      if(key)exactCuts.set(root,{text:textBefore,spans:spans(true),key});
      else ended.set(root,[textBefore,spans(false)]);
      db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,?,?,'forgotten-copy',?)").run(randomUUID(),id,version,key??null,epoch,now);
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
  // keyed line is ended, its other lines kept in a successor (C2 below); read first, written after the cursor (ASTRA pre-check r7)
  // each matched version: its text and the indexes of its MATCHED lines (a version reached twice, by two roots, loses the union)
  const selectedCopies = new Map<string, string>();
  const edited=new Map<string,{id:string;version:number;text:string;cut:Set<number>}>();
  const match=(id:string,version:number,text:string,lines:Iterable<number>)=>{const k=`${id}\0${version}`,had=edited.get(k)??{id,version,text,cut:new Set<number>()};for(const i of lines)had.cut.add(i);edited.set(k,had);};
  // Only the source payload can prove that a machine copy's edge is a whole selected line.
  const keyedIndexes=(lines:string[],piece:boolean)=>lines.flatMap((line,i)=>{
    if(piece&&(i===0||i===lines.length-1)&&selected.has(phraseLineKey(line)))return [];
    return lineKeyed(line,keyed)?[i]:[];
  });
  for(const row of db.prepare("SELECT id,version,text,scope_id AS scope,assertion FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND text!=''").iterate()){
    if(!inReach(row.scope))continue;
    const cut=keyedIndexes(String(row.text).split("\n"),row.assertion==="unverified-import");
    if(cut.length)match(String(row.id),Number(row.version),String(row.text),cut);
  }
  // D8 (ASTRA r7 promoted-copy High): a record derived from a chunk under another id (Copy to, settings.ts promote; a copy of that copy; an
  // edit of the copy) holds the chunk's words, not its bytes: cut the same way when its own text holds a keyed line. A derived
  // record without one (the owner's own words) is kept (r7 D23: ending every derived record lost owner corrections). An unedited copy (Copy
  // to: the chunk's text; bring-in.ts: trimmed, cut at 1000 chars or an excerpt) is a verbatim piece of an ended chunk version's text, and
  // for a line cut by a chunk edge holds only a fragment with no key of its own (ASTRA c934153a17): its lines over that piece go too.
  // A chunk version an earlier Forget ended (any build, v1.0.25 included: text '' and a 'forgotten-copy' tombstone) has no words left, but its
  // blanked revision still holds its other lines: a copy matches that cut with each blanked byte as any byte but a newline (ASTRA r12).
  // That byte match applies only to a machine copy (every step a version 1 of a new id that supersedes nothing: Copy to, settings.ts
  // promote; bring-in.ts; never a proposal, routes.ts:206 / consolidate.ts:731): an owner edit (a version >= 2 anywhere on the chain,
  // authority.ts correctMemory) holds the owner's words and is ended only by a keyed line or a verbatim piece of the line (r13, FABLE
  // :20578). Both piece rules compare a record with its own root chunk only, never another notebook's (ASTRA 2966950780).
  // FORGET-DESIGN-1222 A6 (W10, ASTRA r5 High 2): a line successor (writeLineSuccessor: the version above one its own cut ended, written with
  // that 'forgotten-copy' tombstone in one step) stays on the machine chain, so a second Forget's masked match still reads it; an owner edit
  // (written before any such tombstone: a cut version is deleted, so nobody edits it) never is. The tombstone may be OLDER than the successor
  // (ASTRA r5 pass 2 High 2, W10R): a restore merges the ledger's tombstone with its first created_at and cuts the restored version again.
  const blanked=new Map<string,ReturnType<typeof blankedCut>>();
  for(const row of db.prepare("WITH RECURSIVE d(id,version,root,rv,copy) AS (SELECT child_id,child_version,parent_id,parent_version,NOT EXISTS (SELECT 1 FROM memory_records w WHERE w.id=child_id AND w.version>1 AND w.version<=child_version AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=w.id AND t.reason='forgotten-copy' AND t.created_at<=w.created_at AND t.revision=(SELECT max(b.version) FROM memory_records b WHERE b.id=w.id AND b.version<w.version))) AND child_id<>parent_id AND (SELECT supersedes_id FROM memory_records WHERE id=child_id AND version=1) IS NULL FROM memory_derivations WHERE parent_id>='legacy:' AND parent_id<'legacy;' UNION SELECT m.child_id,m.child_version,d.root,d.rv,d.copy AND NOT EXISTS (SELECT 1 FROM memory_records w WHERE w.id=m.child_id AND w.version>1 AND w.version<=m.child_version AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=w.id AND t.reason='forgotten-copy' AND t.created_at<=w.created_at AND t.revision=(SELECT max(b.version) FROM memory_records b WHERE b.id=w.id AND b.version<w.version))) AND m.child_id<>m.parent_id AND (SELECT supersedes_id FROM memory_records WHERE id=m.child_id AND version=1) IS NULL FROM memory_derivations m JOIN d ON m.parent_id=d.id AND m.parent_version=d.version) SELECT r.id,r.version,r.text,r.scope_id AS scope,d.root,d.rv,d.copy FROM d JOIN memory_records r ON r.id=d.id AND r.version=d.version WHERE NOT (r.id>='legacy:' AND r.id<'legacy;') AND r.text!=''").iterate() as Iterable<{id:string;version:number;text:string;scope:unknown;root:string;rv:number;copy:number}>){
    if(!inReach(row.scope))continue;
    const root=`${row.root}\0${row.rv}`;
    if(Number(row.copy)&&!blanked.has(root))blanked.set(root,blankedCut(db,String(row.root),Number(row.rv)));
    // FORGET-DESIGN-1222 C2 (THE ONE RULE, M-span fragment, per line): a keyed line goes alone. What is left is read as the runs of lines
    // between the MATCHED ones (each a verbatim piece of the record): in a run that is a piece of the ended root over the forgotten span, the
    // lines that overlap the span at a placement go; in a run a machine copy lines up with the root's blanked cut, the lines on a blanked
    // byte go; each line of a run is read alone as well. Fixpoint: the runs are read again without those lines until no line is added
    const text=String(row.text),lines=text.split("\n"),cut=new Set(keyedIndexes(lines,!!Number(row.copy)));
    // Only an unchanged machine copy proves that the same split bytes belong to this line.
    const exact=exactCuts.get(root);
    if(exact && Number(row.copy) && text===exact.text){
      for(const i of linesAt(lines,exact.spans,line=>line.length))cut.add(i);
      selectedCopies.set(`${row.id}\0${row.version}`,exact.key);
    }
    for(let grew=true;grew;){
      grew=false;
      for(let i=0;i<lines.length;){
        if(cut.has(i)){i++;continue;}
        let j=i;while(j<lines.length&&!cut.has(j))j++;
        // the run, then each of its lines alone (a line successor is no longer one piece of its root: its cut lines are missing)
        for(const [at,run] of [[i,lines.slice(i,j)] as const,...lines.slice(i,j).map((line,k)=>[i+k,[line]] as const)])
          for(const k of [...(Number(row.copy)?blankedCutLines(run,blanked.get(root)):[]),...endedLineLines(run,ended.get(root))])if(!cut.has(at+k)){cut.add(at+k);grew=true;}
        i=j;
      }
    }
    if(cut.size)match(String(row.id),Number(row.version),text,cut);
  }
  // a bring-in copy's own source (bring-in.ts:186-189) holds the copied text too: its words leave with the record (ASTRA 0b8f863a2a)
  const brought=db.prepare("SELECT e.source_id AS s,e.source_revision AS r FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id AND s.kind='bring-in' WHERE e.record_id=? AND e.record_version=?");
  // FORGET-DESIGN-1222 C2 (MAIN r142 (1)): a version ended for a keyed line loses that line only: the other lines go on in a successor
  // (record-write.ts writeLineSuccessor), so an owner edit or copy that shares only a heading with the forgotten chunk keeps its own words.
  // A version left with no words ends with no successor.
  for(const {id,version,text,cut} of edited.values()){
    const lines=text.split("\n"),left=lines.filter((_,i)=>!cut.has(i)).join("\n");
    const keys=[...cut].map(i=>phraseLineKey(lines[i]!));
    const key=selectedCopies.get(`${id}\0${version}`)??(keys.every(key=>selected.has(key))?keys[0]:undefined);
    const next=writeLineSuccessor(db,id,version,left,epoch,now,key);
    // its bring-in source loses the same lines: every worded payload line the successor does not keep is blanked byte for byte (fail
    // closed: a payload line is kept only when the successor holds it); the whole payload goes when no successor keeps words
    for(const src of brought.all(id,version) as Array<{s:string;r:number}>){
      const payload=db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(src.s,src.r)?.payload;
      let text:unknown;try{text=JSON.parse(String(payload)).text;}catch{text=undefined;}
      const blanked=next&&typeof text==="string"?blankLinesNotIn(payload,left,keyed):JSON.stringify({deleted:"forgotten-copy"});
      if(blanked!==undefined)db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(blanked,src.s,src.r);
    }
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
  const row=db.prepare("SELECT v.payload,e.start_byte AS b,e.end_byte AS e FROM memory_records r JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=r.id AND t.revision=r.version AND t.reason='forgotten-copy' AND t.content_hash IS NULL JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision WHERE r.id=? AND r.version=? AND r.text='' LIMIT 1").get(id,version) as {payload?:unknown;b?:number;e?:number}|undefined;
  if(!row)return undefined;
  let text:unknown;try{text=JSON.parse(String(row.payload)).text;}catch{return undefined;}
  if(typeof text!=="string")return undefined;
  const all=Buffer.from(text),b=Number(row.b),e=Number(row.e),mask=new Uint8Array(e-b);let at=0,any=false;
  for(const line of text.split("\n")){const stop=at+Buffer.byteLength(line);if(/^ +$/.test(line))for(let i=Math.max(at,b);i<Math.min(stop,e);i++){mask[i-b]=1;any=true;}at=stop+1;}
  return any?{bytes:all.subarray(b,e),mask}:undefined;
}
/** The run's line indexes (`run` = a copy's lines between MATCHED ones) holding a blanked byte where the run, trimmed, lines up with the cut as
 * matchesBlankedCut reads it (none when the run is also the cut's own kept bytes verbatim). */
function blankedCutLines(run:readonly string[],cut:{bytes:Buffer;mask:Uint8Array}|undefined):number[]{
  const text=run.join("\n"),piece=Buffer.from(text.trim()),lead=Buffer.byteLength(text)-Buffer.byteLength(text.trimStart());
  if(!cut||!piece.length||piece.length>cut.bytes.length)return [];
  const hit=new Set<number>();
  for(let k=0;k+piece.length<=cut.bytes.length;k++){
    let fits=true,blank=false;
    for(let i=0;i<piece.length&&fits;i++){
      if(cut.mask[k+i]){blank=true;fits=piece[i]!==10;}
      else fits=piece[i]===cut.bytes[k+i];
    }
    if(fits&&!blank)return [];
    if(fits)for(let i=0;i<piece.length;i++)if(cut.mask[k+i])hit.add(lead+i);
  }
  return linesAt(run,[...hit].map(b=>[b,b+1]),line=>Buffer.byteLength(line));
}
/** The run's line indexes that overlap a span of the forgotten line at some placement of the run, trimmed, as a verbatim piece of the copy's
 * own root chunk version (per line). */
function endedLineLines(run:readonly string[],root:[string,Array<[number,number]>]|undefined):number[]{
  const text=run.join("\n"),piece=text.trim(),lead=text.length-text.trimStart().length;
  if(!piece||!root)return [];
  const [chunk,spans]=root,hit:Array<[number,number]>=[];
  for(let at=chunk.indexOf(piece);at>=0;at=chunk.indexOf(piece,at+1))
    for(const [from,to] of spans)if(from<at+piece.length&&at<to)hit.push([lead+Math.max(from,at)-at,lead+Math.min(to,at+piece.length)-at]);
  return linesAt(run,hit,line=>line.length);
}
/** Indexes of `lines` (joined by one newline) overlapping a [from,to) span, positions counted by `size`. */
function linesAt(lines:readonly string[],spans:Array<[number,number]>,size:(line:string)=>number):number[]{
  let at=0;
  return lines.flatMap((line,i)=>{const from=at,to=at+size(line);at=to+1;return spans.some(([s,e])=>s<Math.max(to,from+1)&&from<e)?[i]:[];});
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
export function pauseRestoredMemory(db: DatabaseSync, fresh: Array<Record<string,unknown>> = []) {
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
  applyMemoryTombstones(db,fresh);
  return true;
}

/** The deletion ledger of a stopped installation's messages.db: tombstones, deny rows, checkpoint exclusions and their family heads, its
 * identity and deletion epoch. null: no memory schema (older than memory). The reader distinguishes a damaged file from a layout this build
 * does not read. Any other failure is read again and then refused with `refusal` (ledger-read.ts). */
type MemoryLedger = { rows: Array<Record<string,unknown>>; denyRows: Array<Record<string,unknown>>; exclusionRows: Array<Record<string,unknown>>; familyRows: Array<Record<string,unknown>>; requesters: Map<string,number>; identity: string; epoch: number };
function readMemoryLedger(file: string, refusal: "RESTORE_PREPARATION_FAILED" | "RESTORE_ROLLBACK_FAILED"): MemoryLedger | null | typeof LEDGER_DAMAGED | typeof LEDGER_LAYOUT_UNREADABLE {
  return readLedger(() => {
    const source=openSqlite(file,{readOnly:true});
    try {
      if(!validateMemorySchema(source).size)return null;
      const rows=source.prepare("SELECT * FROM memory_tombstones").all();
      const denyRows=source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_deny'").get()?source.prepare("SELECT * FROM memory_deny").all():[];
      let exclusionRows: Array<Record<string,unknown>> = [], familyRows: Array<Record<string,unknown>> = [];
      // Exclusion producer: live family Forget (recall-s1s2k). Restore consumer: recall-fix-b.
      // Transcript sources deliberately survive N2; record tombstones alone cannot stop a new publication identity.
      if(source.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_checkpoint_exclusions'").get()) {
        exclusionRows=source.prepare('SELECT * FROM memory_checkpoint_exclusions').all();
        familyRows=source.prepare('SELECT h.* FROM memory_checkpoint_heads h WHERE EXISTS(SELECT 1 FROM memory_checkpoint_exclusions e WHERE e.family_id=h.family_id)').all();
      }
      const meta=source.prepare("SELECT installation_id,deletion_epoch FROM memory_meta WHERE id=1").get()!;
      return {rows,denyRows,exclusionRows,familyRows,requesters:lineForgetRequesters(source),identity:String(meta.installation_id),epoch:Number(meta.deletion_epoch)};
    } finally {source.close();}
  }, refusal);
}
const wordsOf=(text: string): string[]=>foldWords(text).match(/[\p{L}\p{N}\p{M}]+/gu)??[];
/** Whether the owner told this home a notebook line again after `at`: one message of theirs (proven: the app or their phone sent it, store.ts
 * MessageOrigin; never a routine's prompt or another sender's) holds every word of the line, in any order. */
function ownerToldAfter(db: DatabaseSync, times: number[]): (line: string, at: number) => boolean {
  const first=Math.min(...times);
  const told=Number.isFinite(first)&&db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get()
    ?db.prepare("SELECT at,text FROM messages WHERE role='user' AND at>? AND text IS NOT NULL AND json_extract(json,'$.origin') IN ('desktop','companion')").all(first).map(row=>({at:Number(row.at),words:new Set(wordsOf(String(row.text)))})):[];
  return (line,at)=>{const words=wordsOf(line.replace(/^\s*\d+[.)]\s/,""));return words.length>0&&told.some(row=>row.at>at&&words.every(word=>row.words.has(word)));};
}
/** MAIN-RULING :33090, before a carried ledger goes into `db` (the file the folder `dataDir` makes live, inside the caller's write):
 * a notebook Forget in `fresh` (the ledger's rows `db` does not hold yet, by id: two homes count their epochs apart), and a Forget `db`
 * itself left pending, had not swept the notebook files under `dataDir`; a line Forget requester `db` does not hold yet is newer too (the owner's reaches every bot, a bot's that bot only). Those
 * lines leave the notebook files now, but one the owner told again after that Forget stays, so insertMemoryLedger puts a pending row in completed; the requesters are kept. The restore runs it on the backup's copy, the Undo on the original (ASTRA q1026-train7 108bb2fccd High). Throws
 * MEMORY_NOTEBOOK_NOT_CLEANED when a notebook cannot be swept: the caller writes nothing. */
function sweepCarriedNotebookForgets(db: DatabaseSync, fresh: Array<Record<string,unknown>>, ledger: Pick<MemoryLedger,"rows"|"requesters">, dataDir: string): void {
  const later=(keys: Map<string,number>,key: string,at: number)=>keys.set(key,Math.max(at,keys.get(key)??0));
  const fileKeys=new Map<string,number>(),here=new Map<string,number>();
  for(const row of fresh)if(recordPress(row))later(fileKeys,String(row.content_hash),Number(row.created_at));
  const known=new Set(ledger.rows.map(row=>String(row.id)));
  if(fileKeys.size)for(const row of db.prepare("SELECT * FROM memory_tombstones WHERE target_type='import' AND reason='notebook-complete'").all())if(recordPress(row)&&!known.has(String(row.id)))later(here,String(row.content_hash),Number(row.created_at));
  // a line that a later Forget of this home alone (the ledger does not know it) swept, and that is there again, was told again after both
  for(const [key,at] of here)if(at>(fileKeys.get(key)??Infinity))fileKeys.delete(key);
  finishRestoredNotebooks(db, dataDir);
  // MAIN-RULING :33090 (1): a requester the backup does not hold is a Forget newer than it: the owner's reaches every bot, a bot's that bot only
  const before=lineForgetRequesters(db),botKeys=new Map<string,Map<string,number>>();
  for(const [name,stamp] of ledger.requesters){
    if((before.get(name)??-1)>=stamp)continue;
    const [kind,key,requester,longer]=JSON.parse(name.slice(LINE_REQUESTER.length)) as unknown[];
    if(longer===LONGER_LINE||kind!=="line"||typeof key!=="string"||!/^(?:p?line|text|form|same):/.test(key)||typeof requester!=="string")continue;
    const at=stampTime(stamp);
    if(requester===""){if(/^p?line:/.test(key))later(fileKeys,key,at);}else{const keys=botKeys.get(requester)??new Map<string,number>();later(keys,key,at);botKeys.set(requester,keys);}
  }
  const workspaces=join(dataDir,"workspaces"), workspaceStat=fileKeys.size||botKeys.size?lstatSync(workspaces,{throwIfNoEntry:false}):undefined;
  const selected=new Set(ledger.rows.filter(recordPress).map(row=>String(row.content_hash)).filter(key=>key.startsWith("pline:")&&fileKeys.has(key)));
  if(workspaceStat&&!workspaceStat.isDirectory())throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
  const bots=workspaceStat?readdirSync(workspaces,{withFileTypes:true}).filter(entry=>entry.isDirectory()||entry.isSymbolicLink()).flatMap(entry=>notebookFolderBot(entry.name)??[]):[];
  if(selected.size)cutSelectedCopies(dataDir,db,selected,visit=>{
    let lastFile:string|undefined;
    const pass=forgetFileLines(bots,[],{dataDir,match:(_line,file,_index,_lines,_partition,text)=>{
      if(file!==lastFile)visit(text);
      lastFile=file;
      return false;
    }});
    if(!pass.complete)throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
  });
  if(workspaceStat){
    const toldAgain=ownerToldAfter(db,[...fileKeys.values(),...[...botKeys.values()].flatMap(keys=>[...keys.values()])]);
    if(fileKeys.size){
      const cuts=recordLines(new Set(fileKeys.keys())), first=Math.min(...fileKeys.values());
      if(!forgetFileLines(bots,[],{dataDir,match:(line,file,i,lines)=>{
        if(!toldAgain(line,first))return cuts.edit(line,file,i,lines);
        const owed=[...fileKeys].filter(([,at])=>!toldAgain(line,at)).map(([key])=>key);
        return recordLines(new Set(owed)).edit(line,file,i,lines);
      }}).complete)throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
    }
    for(const bot of new Set(bots))for(const at of new Set(botKeys.get(bot)?.values())){
      const held=holdsHeldLine(new Set([...botKeys.get(bot)!].filter(([,stamp])=>stamp===at).map(([key])=>key)));
      if(!forgetFileLines([bot],[],{dataDir,match:line=>held(line)&&!toldAgain(line,at)}).complete)throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
    }
  }
  if (ledger.requesters.size) {
    // A notebook-only archive may not yet have the existing requester store.
    db.exec(FORGET_VACUUM_DDL);
    const keepRequester = db.prepare("INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES(?,0,?,0) ON CONFLICT(name) DO UPDATE SET cursor=max(cursor,excluded.cursor)");
    for (const [name, stamp] of ledger.requesters) keepRequester.run(name, stamp);
  }
}

/** Fresh requests have just swept the destination. Existing requests keep their own progress and review state. */
function insertMemoryLedger(db: DatabaseSync, ledger: MemoryLedger) {
  const insert=db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,?,?,?,?,?,?,?)");
  for(const row of ledger.rows)insert.run(String(row.id),String(row.target_type),String(row.target_id),row.revision as number|null,row.content_hash as string|null,Number(row.epoch),row.reason==="notebook-pending"?"notebook-complete":String(row.reason),Number(row.created_at));
  // a deleted conversation's or bot's deny rows travel with the tombstones (the target was migrated: the table exists)
  const deny=db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES(?,?,?,?)");
  for(const row of ledger.denyRows)deny.run(String(row.kind),String(row.id),Number(row.epoch),Number(row.created_at));
  // Carry only family identity and its sequence watermark, never a positive head from the destination.
  // The backup may predate the first publication, but exclusions still need their foreign-key parent.
  const family=db.prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id,sequence,state) VALUES(?,?,?,?,'forgotten') ON CONFLICT(family_id) DO UPDATE SET sequence=max(sequence,excluded.sequence)");
  for(const row of ledger.familyRows)family.run(String(row.family_id),String(row.scope_id),String(row.thread_id),Number(row.sequence));
  const exclusion=db.prepare('INSERT OR IGNORE INTO memory_checkpoint_exclusions(family_id,source_id,source_revision) VALUES(?,?,?)');
  for(const row of ledger.exclusionRows)exclusion.run(String(row.family_id),String(row.source_id),Number(row.source_revision));
}

/** MAIN 04:1xZ ruling (cl-restorecarry1c): a Forget's write-time marks (memory_deny_point/range/object, revoke-commit.ts) are no ledger rows,
 * so a copy that never held them gets them again from each tombstone carried into it, by the roots the upgrade seeds from one
 * (lineage-backfill.ts seedTombstones): a later reply that repeated a forgotten line stays withheld (deny_range). The range is open to now:
 * every line the copy holds after the forgotten one predates the Forget (fail closed). Caller owns the transaction; a file without the
 * write-time tables is judged by its tombstones alone (commitRevoke answers 0). */
function recommitCarriedForgets(db: DatabaseSync, rows: Array<Record<string,unknown>>) {
  const anchor=db.prepare("SELECT thread_id AS t,message_id AS m FROM memory_sources WHERE id=?");
  for(const row of rows){
    const id=String(row.target_id);
    if(row.target_type==="source"){
      const source=anchor.get(id);
      if(typeof source?.t==="string"&&typeof source.m==="string")commitRevoke(db,{kind:"line",threadId:source.t,messageIds:[source.m],cause:"forget"});
      commitRevoke(db,{kind:"memory",ref:{kind:"source",id},cause:"forget"});
    } else if(row.target_type==="record")commitRevoke(db,{kind:"memory",ref:{kind:"record",id,...(row.revision===null?{}:{version:Number(row.revision)})},cause:"forget"});
  }
}

/** Existing destination is held by the installation restore lease. */
export function mergeDestinationMemoryDeletions(destination: string, candidate: string) {
  completeLegacyForgetsBeforeRestore(join(destination,"messages.db")); // cause10 v2 r4: an older build's queued Forget is keyed before its ledger is read (legacy-forget-keys.ts)
  const original=join(destination,"messages.db"), target=join(candidate,"messages.db");
  if(!existsSync(original))return {merged:0,history:"backup-only"};
  const stat=lstatSync(original);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error("UNSAFE_MEMORY_LEDGER");
  // A damaged destination is exactly the case the app tells people to restore
  // for (audit A-2): memory salvage may proceed, and the review records that its
  // deletion ledger could not be read. A newer-schema one is refused at once
  // (MEMORY_SCHEMA_NEWER: update Murage first; MC63), never installed over without its Forgets. Installation replacement
  // separately requires preservation of permanent HighLevel marks. Only real damage
  // goes that way (rv-memgate1o item 4): a file busy or locked for a moment (antivirus,
  // a sync app) is read again and the restore refused if it never is, never installed
  // without the Forgets it holds (ledger-read.ts).
  const ledger=readMemoryLedger(original,"RESTORE_PREPARATION_FAILED");
  if(ledger===LEDGER_DAMAGED||ledger===LEDGER_LAYOUT_UNREADABLE){
    // A replacement place could bring back words that only the unreadable ledger refused: a place file, or the set-aside rows of the
    // candidate's messages.db that make it again at the open (a 1.0.25 restore leaves only those; ASTRA q1026-stepback25 3b307b15b3 High)
    if (setAsidePlaceExists(candidate) || setAsideRowsKept(candidate)) throw new Error("UNSAFE_MEMORY_LEDGER");
    return {merged:0,history:"destination-ledger-unreadable"};
  }
  if(ledger===null)return {merged:0,history:"legacy-destination"};
  const {rows,identity,epoch}=ledger;
  const db=openSqlite(target);
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    if(!existsSync(target)||!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages'").get()) {
      db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY,active_leaf_id TEXT);");
    }
    migrateMemorySchema(db);
    db.exec("BEGIN IMMEDIATE");
    const fresh=missingLedgerRows(db,ledger).rows;
    sweepCarriedNotebookForgets(db,fresh,ledger,candidate);
    insertMemoryLedger(db,ledger);
    db.prepare("UPDATE memory_meta SET installation_id=?,deletion_epoch=max(deletion_epoch,?),policy_revision=policy_revision+1 WHERE id=1").run(identity,epoch);
    pauseRestoredMemory(db,fresh);
    recommitCarriedForgets(db,fresh);
    restoreForgottenPhrases(original, destination, candidate, db);
    // Scrub the offline candidate before publishing it, including evidence and copies no longer in messages.db. Every record id the ledger
    // ended above (pauseRestoredMemory) is a key, every version of it, as the live Forget keys record_id (forget.ts): an owner edit set aside
    // alone and a copy whose edge stayed in messages.db go with it; a promoted child can be set aside while its parent and the evidence linking
    // it to a project copy stay live; `db` is the candidate's messages.db, so its set-aside mirror rows (a place 1.0.25 left out) are matched too
    // with no place file (a 1.0.25 restore leaves it out) the mirror rows are still matched; the keys are read only when there is either
    cleanSetAside(() => setAsideForgotten(db), { dir: candidate, restored: db, spans: ownerForgetSpans(db), db, ...savedCopiesOf(fresh) });
    bumpWriteEpoch(db); // the candidate is a different file from any whose figures were cached
    db.exec("COMMIT");
    return {merged:rows.length,history:"destination-ledger-preserved"};
  } catch(error) {try{db.exec("ROLLBACK");}catch{/* no transaction */}throw error;}
  finally{db.close();}
}

// A project copy brought in from an ended message has its own source and no derivation edge (bring-in.ts): its set-aside evidence names only that
// source, so the scrub keys it from the origin as the live Forget does (set-aside.ts withDerivedIn, ASTRA :28698)
const BROUGHT_FROM_ENDED = `
        UNION SELECT o.bring_in_id FROM memory_source_origins o WHERE o.origin_id IN (SELECT target_id FROM memory_tombstones WHERE target_type='source' AND revision IS NULL)
          OR o.origin_id IN (SELECT id FROM memory_sources WHERE state='deleted')`;
const hasTable = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

/** The ids a Forget in the ledger takes out of a set-aside place (read after the ledger is in `db`, for the restore and the Undo): every record id
 * the ledger ended, every version of it, as the live Forget keys record_id (forget.ts), including the whole-record tombstone a family Forget gives
 * a member the place already held (its membership rows hand on from the record id); sources, their message ids and bring-ins it ended, denied
 * scopes and excluded checkpoint families. */
function setAsideForgotten(db: DatabaseSync): string[] {
  return db.prepare(`${affectedSql(true)} SELECT target_id AS id FROM memory_tombstones WHERE target_type IN ('source','record') AND revision IS NULL
        UNION SELECT DISTINCT id FROM affected
        UNION SELECT id FROM memory_deny
        UNION SELECT message_id FROM memory_sources WHERE state='deleted'
        UNION SELECT id FROM memory_sources WHERE kind='bring-in' AND state='deleted'
        UNION SELECT family_id FROM memory_checkpoint_exclusions${hasTable(db, "memory_source_origins") ? BROUGHT_FROM_ENDED : ""}`).all().map(row => row.id as string);
}
/** Another fact may keep the message alive: the forgotten facts' bytes, matched as the live forget does. A room's notes (a checkpoint)
 * forgotten forget the notes, never the messages they quote (forget.ts `notes`): their bytes are not scrubbed here either. */
function ownerForgetSpans(db: DatabaseSync): Span[] {
  return db.prepare(`SELECT e.source_id,e.source_revision,e.start_byte,e.end_byte FROM memory_tombstones t
        JOIN memory_evidence e ON e.record_id=t.target_id AND (t.revision IS NULL OR e.record_version=t.revision)
        WHERE t.target_type='record' AND t.reason='owner-forget'
          AND NOT EXISTS (SELECT 1 FROM memory_records r WHERE r.id=t.target_id AND r.kind='checkpoint' AND (t.revision IS NULL OR r.version=t.revision))`).all() as unknown as Span[];
}

// Every record version the restored ledger ends: tombstoned (a version-only 'forgotten-copy' ends alone, above), resting on a deleted or
// tombstoned source, in a denied scope, and every derivation child of those. The offline scrub keys the same ids, as the live Forget does.
function affectedSql(deny: boolean) {
  return `WITH RECURSIVE affected(id,version) AS (
      SELECT r.id,r.version FROM memory_records r WHERE EXISTS (
        SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND (t.revision IS NULL OR (t.revision=r.version AND t.reason<>'forgotten-copy')))
      UNION SELECT e.record_id,e.record_version FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id WHERE s.state='deleted' OR EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=e.source_id AND (t.revision IS NULL OR t.revision=e.source_revision))
      ${deny ? "UNION SELECT r.id,r.version FROM memory_records r WHERE r.scope_id IN (SELECT id FROM memory_deny WHERE kind='scope')" : ""}
      UNION SELECT d.child_id,d.child_version FROM memory_derivations d JOIN affected a ON d.parent_id=a.id AND d.parent_version=a.version
    )`;
}

// Keep the digests across repeated restores. Only the live place knows exactly which rows a scoped forget spared.
function restoreForgottenPhrases(original: string, destination: string, candidate: string, db: DatabaseSync) {
  const source = openSqlite(original, { readOnly: true });
  try {
    // (H100) read through the plain row source, so an original written by this build (rows) or an earlier one (a table) both carry
    const phrases = source.prepare(`SELECT bot_id,digest,units,created_at FROM ${forgetRows(source, "forgotten_phrases")}`).all() as Array<{ bot_id: string; digest: string; units: number; created_at: number }>;
    if (!phrases.length) return;
    for (const row of phrases) putPhrase(db, row.bot_id, row.digest, row.units, row.created_at);
    const bots = [...new Set(phrases.map(row => row.bot_id))];
    const path = setAsidePlacePath(destination);
    const live = path && existsSync(path) ? openSqlite(path, { readOnly: true }) : null;
    try {
      const kept = live?.prepare("SELECT 1 FROM set_aside WHERE tbl=? AND row_id=? AND body=?");
      // `db` is the candidate's messages.db: its set-aside mirror rows (all a 1.0.25 restore leaves) are matched too (ASTRA q1026-stepback25 ca53039608)
      cleanSetAside([], { dir: candidate, db, words: text => bots.some(bot => containsForgottenPhrase(source, bot, text)),
        inReach: (tbl, _row, id, body) => !kept?.get(tbl, id, body) });
    } finally { live?.close(); }
  } finally { source.close(); }
}

/** The rows of `ledger` that `db` does not hold yet (all of them where its table is missing), with the family heads their exclusions need. */
function missingLedgerRows(db: DatabaseSync, ledger: MemoryLedger): MemoryLedger {
  const has=(table: string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
  const lacking=(table: string, where: string, key: (row: Record<string,unknown>) => Array<string|number>)=>(rows: Array<Record<string,unknown>>)=>{
    if(!has(table))return rows;
    const held=db.prepare(`SELECT 1 FROM ${table} WHERE ${where}`);
    return rows.filter(row=>!held.get(...key(row)));
  };
  const exclusionRows=lacking("memory_checkpoint_exclusions","family_id=? AND source_id=? AND source_revision=?",row=>[String(row.family_id),String(row.source_id),Number(row.source_revision)])(ledger.exclusionRows);
  const families=new Set(exclusionRows.map(row=>String(row.family_id)));
  return {...ledger,
    rows:lacking("memory_tombstones","id=?",row=>[String(row.id)])(ledger.rows),
    denyRows:lacking("memory_deny","kind=? AND id=?",row=>[String(row.kind),String(row.id)])(ledger.denyRows),
    exclusionRows, familyRows:ledger.familyRows.filter(row=>families.has(String(row.family_id)))};
}

/** The rows of `ledger` that `held` (another file's ledger, read only; null: no memory schema) lacks, by the rule of missingLedgerRows. */
function lackingLedgerRows(ledger: MemoryLedger, held: MemoryLedger | null): MemoryLedger {
  const tombstones=new Set(held?.rows.map(row=>String(row.id)));
  const deny=new Set(held?.denyRows.map(row=>`${String(row.kind)}\u0000${String(row.id)}`));
  const exclusionKey=(row: Record<string,unknown>)=>`${String(row.family_id)}\u0000${String(row.source_id)}\u0000${Number(row.source_revision)}`;
  const exclusions=new Set(held?.exclusionRows.map(exclusionKey));
  const exclusionRows=ledger.exclusionRows.filter(row=>!exclusions.has(exclusionKey(row)));
  const families=new Set(exclusionRows.map(row=>String(row.family_id)));
  return {...ledger, rows:ledger.rows.filter(row=>!tombstones.has(String(row.id))), denyRows:ledger.denyRows.filter(row=>!deny.has(`${String(row.kind)}\u0000${String(row.id)}`)),
    exclusionRows, familyRows:ledger.familyRows.filter(row=>families.has(String(row.family_id)))};
}
const ledgerRowCount=(ledger: MemoryLedger | null)=>ledger?ledger.rows.length+ledger.denyRows.length+ledger.exclusionRows.length:0;

/** A stopped installation's memory search index (memory-index.db), its logs and markers but the stop marker (index-quarantine.ts
 * MOVED_SUFFIXES), and any damaged copy set aside beside it: removed, the index file first, so no log is ever left beside a file it
 * belongs to (with no index file, a log at the live name is removed at the next open: prepareIndexOpen). Throws when one stays. */
function removeMemoryIndexFiles(dir: string) {
  const index=join(dir,"memory-index.db");
  for(const file of [index,...MOVED_SUFFIXES.map(suffix=>`${index}${suffix}`)]){
    try { unlinkSync(file); } catch(error) { if((error as { code?: unknown })?.code!=="ENOENT")throw error; }
  }
  // 1.0.26 has the owner remove a live folder's damaged copies (forget-one.ts lists them); the set-aside original is no live folder and
  // nothing lists them there, so they go here (an unreadable directory, or a copy that cannot be looked at, stays and throws)
  let names: string[];
  try { names=indexQuarantines(index); } catch(error) { if((error as { code?: unknown })?.code==="ENOENT")return; throw error; }
  for(const name of names){
    try { unlinkSync(join(dir,name)); } catch(error) { if((error as { code?: unknown })?.code!=="ENOENT")throw new Error("MEMORY_INDEX_NOT_REMOVED",{cause:error}); }
  }
}

/** The copy's forget ledger, as a mark that changes whenever a row is added (MC63 restore lane final round, item 3): the tables are
 * append-only, so the newest tombstone's rowid and the deny and exclusion counts say it, without the schema check or a read of the rows
 * (readMemoryLedger). null: no memory schema. Throws when the file cannot be read. */
export function memoryLedgerWatermark(dir: string): string | null {
  const db=openSqlite(join(dir,"messages.db"),{readOnly:true,timeout:1000});
  try {
    const has=(name: string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
    if(!has("memory_tombstones"))return null;
    const one=(sql: string)=>String(Object.values(db.prepare(sql).get() ?? {})[0] ?? "");
    return [one("SELECT max(rowid) FROM memory_tombstones"),has("memory_deny")?one("SELECT count(*) FROM memory_deny"):"-",
      has("memory_checkpoint_exclusions")?one("SELECT count(*) FROM memory_checkpoint_exclusions"):"-"].join(":");
  } finally { db.close(); }
}

/** Undo restore (installation-restore.ts rollbackInstallationRestore; rv-memgate1o item 5): the restored copy may have run, and a Forget made
 * in it lives only in its own ledger. Moving the original folder back without that ledger would bring the forgotten words back into memory,
 * so the restored copy's ledger is carried into the original's messages.db before anything moves, the same rows a restore carries the
 * other way (only those the original lacks: with none, the original is not written), and applied there (applyMemoryTombstones: the words leave memory, disclosures citing them are revoked, index entries are
 * owed for removal). Nothing else of the original changes: not its identity, its memory mode or anything it holds that was not forgotten.
 * MC63 (rv-restoreforget1 task 6): the other ledgers a restore carries travel back the same way, so an Undo never re-runs or forgets an
 * outcome: the permanent HighLevel conversation marks and the computer's shared mark (messages.db) and the connected-app actions whose outcome is not known
 * (connected-app-ledger.db), again only what the original lacks.
 * Both installations are stopped and held under the restore lease. Refused, with nothing moved, when the ledgers cannot be carried:
 * - RESTORE_ROLLBACK_FAILED (path messages.db or connected-app-ledger.db) for a moment's failure: a file busy for longer than its tries, an
 *   original that cannot take the rows (the owner can close what holds it and undo again);
 * - RESTORE_UNDO_MEMORY_DAMAGED (MC63 task 2) when the original's records the Undo needs are damaged: an original whose ledger cannot be
 *   read while the copy holds rows it would need, or its damaged connected-app ledger (path connected-app-ledger.db). Trying again cannot
 *   help, so the sentence names the one safe way out, keeping the restored copy; never "try again";
 * - RESTORE_UNDO_COPY_DAMAGED (MC63 restore lane final round, item 1) when the records are damaged in the copy the owner `activated`: its
 *   memory ledger (its Forgets cannot be read) or its connected-app ledger. The original is the person's intact data: it is never removed
 *   for this, nothing is written to it, and the sentence says to contact support. Copy damage is judged first, so an original is never
 *   removed while the copy is damaged too;
 * - MEMORY_SCHEMA_NEWER when a newer Murage wrote either file: update Murage first.
 * A copy never approved never started, so nothing was forgotten, marked or sent in it: when the original's ledger cannot be read, the
 * original goes back exactly as it was before the restore (its connected-app records still take what they lack), and an interrupted
 * restore, which blocks every start until it is undone, can always be undone.
 * `claimOriginal`: the original is not held by the caller (electron/main.mjs carryUndoneSelectionForgets); it is claimed only when it lacks
 * a row, and a failed claim refuses. The caller holds the lease through both carries. */
export function carryRestoredMemoryDeletions(restored: string, original: string, options: { activated: boolean; claimOriginal?: () => void }) {
  const source=join(restored,"messages.db"), target=join(original,"messages.db");
  const refuse=(cause?: unknown, path="messages.db"): never => { throw new InstallationSnapshotError("RESTORE_ROLLBACK_FAILED",{path,cause}); };
  const damaged=(cause: unknown): never => { throw new InstallationSnapshotError("RESTORE_UNDO_MEMORY_DAMAGED",{path:"messages.db",cause}); };
  const copyDamaged=(cause: unknown, path="messages.db"): never => { throw new InstallationSnapshotError("RESTORE_UNDO_COPY_DAMAGED",{path,cause}); };
  const regular=(file: string)=>{ const stat=lstatSync(file); if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)refuse(new Error("UNSAFE_MEMORY_LEDGER")); };
  // the restored copy's ledger; a damaged one in a copy never approved holds nothing made after the restore
  let ledger: MemoryLedger | null = null, restoredReadable=existsSync(source);
  if(restoredReadable){
    regular(source);
    const read=readMemoryLedger(source,"RESTORE_ROLLBACK_FAILED");
    if(read===LEDGER_DAMAGED||read===LEDGER_LAYOUT_UNREADABLE){
      if(options.activated)copyDamaged(new Error("RESTORED_MEMORY_LEDGER_UNREADABLE"));
      restoredReadable=false;
    } else ledger=read;
  }
  // an original without messages.db holds no memory for a Forget to take out and no conversation a mark is about; its first open makes
  // a new, empty one
  const originalHasMessages=existsSync(target);
  let restoredMarks=0;
  try { if(originalHasMessages&&restoredReadable)restoredMarks=missingHighLevelMarks(restored,null); } catch(error) { refuse(error); }
  // copy damage is judged before the original is opened at all: a read of an original in WAL mode leaves its -wal and -shm beside it,
  // and an original kept for the copy's damage stays byte for byte (item 1)
  const copyApps=join(restored,"connected-app-ledger.db");
  if(options.activated&&existsSync(copyApps)){
    try { readJournalFile(copyApps); }
    catch(copyError) { if(ledgerDamaged(copyError))copyDamaged(copyError,"connected-app-ledger.db"); }
  }
  // the original is read only when the copy holds a row it might lack
  let held: MemoryLedger | null | typeof LEDGER_DAMAGED | typeof LEDGER_LAYOUT_UNREADABLE | "newer" = null;
  if(originalHasMessages&&(ledgerRowCount(ledger)||restoredMarks)){
    regular(target);
    try { held=readMemoryLedger(target,"RESTORE_ROLLBACK_FAILED"); }
    catch(error){ if(options.activated||(error as { code?: unknown })?.code!=="MEMORY_SCHEMA_NEWER")throw error; held="newer"; }
    if(options.activated&&held===LEDGER_LAYOUT_UNREADABLE)refuse(new Error("ORIGINAL_MEMORY_LAYOUT_UNREADABLE"));
  }
  const unreadable=held===LEDGER_DAMAGED||held===LEDGER_LAYOUT_UNREADABLE||held==="newer";
  let memory: MemoryLedger | null = null, marks=0, records=0;
  try {
    if(originalHasMessages&&ledger)memory=lackingLedgerRows(ledger,unreadable?null:held as MemoryLedger | null);
    if(restoredMarks)marks=unreadable?restoredMarks:missingHighLevelMarks(restored,original);
  } catch(error) { refuse(error); }
  try { records=missingConnectedLedgerRecords(restored,original); }
  catch(error) {
    // a damaged connected-app ledger is a verdict like a damaged memory ledger: a copy never approved sent nothing, so the original's
    // records go back as they were; an approved copy's records cannot be carried, and trying again cannot help (MC63 task 2)
    if(!ledgerDamaged(error))refuse(error,"connected-app-ledger.db");
    if(options.activated){
      // the copy's own ledger damaged (judged first: an original is never removed while the copy is damaged too) keeps the original; a
      // copy that cannot be read just now is a moment, never taken as the original's damage
      try { readJournalFile(join(restored,"connected-app-ledger.db")); }
      catch(copyError) { if(ledgerDamaged(copyError))copyDamaged(copyError,"connected-app-ledger.db"); refuse(copyError,"connected-app-ledger.db"); }
      throw new InstallationSnapshotError("RESTORE_UNDO_MEMORY_DAMAGED",{path:"connected-app-ledger.db",cause:error});
    }
  }
  if(unreadable&&(ledgerRowCount(memory)||marks)){
    if(options.activated){
      console.error("[memory] Undo restore: the original's memory records cannot be read, so the Forgets made in the restored copy cannot be carried into it; nothing was moved. Keep the restored copy");
      damaged(new Error("ORIGINAL_MEMORY_LEDGER_UNREADABLE"));
    }
    memory=null; marks=0;
  }
  // the computer's shared mark (phones/shared-mark.ts); an original too damaged to read already counts as marked, so it never stops an Undo here
  let sharedMark=false;
  try { sharedMark=restoredReadable&&missingSharedMark(restored,original); } catch(error) { refuse(error); }
  if(!ledgerRowCount(memory)&&!marks&&!records&&!sharedMark)return {carried:0,history:unreadable?"original-ledger-unreadable":"original-holds-ledger"};
  let db: DatabaseSync | undefined, path="messages.db";
  try {
    // an original this start does not hold (the folder a separate installation's Undo hands the next start to) was only read so far; it
    // is claimed before anything is written, and one that cannot be claimed refuses the Undo
    options.claimOriginal?.();
    let carried=0;
    if(ledgerRowCount(memory)){
      db=openSqlite(target);
      // only the rows the original lacks, read again under the write lock: an Undo after which nothing was forgotten (the restored ledger
      // is the original's and the backup's, merged at the restore, and the original holds them) leaves the original's bytes as they were
      const missing=missingLedgerRows(db,ledger!);
      if(ledgerRowCount(missing)){
        // removes owner-visible text: freed pages zeroed, as the Forget does (1.0.22 item 1a, server/secure-delete.ts); this connection only
        db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;");
        migrateMemorySchema(db);
        beginWrite(db, "undo_memory_carry");
        // the copy's notebook Forgets sweep the original's notebook files too, as a restore sweeps the backup's (MAIN-RULING :33090)
        sweepCarriedNotebookForgets(db,missing.rows,ledger!,original);
        insertMemoryLedger(db,missing);
        db.prepare("UPDATE memory_meta SET deletion_epoch=max(deletion_epoch,?),policy_revision=policy_revision+1 WHERE id=1").run(ledger!.epoch);
        applyMemoryTombstones(db,missing.rows);
        recommitCarriedForgets(db,missing.rows);
        // the original's place holds what the copy's Forget took out of the copy's place (H215 Undo); committed before the carry, so a refusal retries it
        cleanSetAside(() => setAsideForgotten(db!), { dir: original, ...savedCopiesOf(missing.rows) });
        bumpWriteEpoch(db);
        // A later carry can refuse Undo after this commit, so remove the stale index while the original is stopped. Its next start rebuilds it.
        removeMemoryIndexFiles(original);
        endWrite(db, "undo_memory_carry");
        carried=missing.rows.length;
      }
      db.close(); db=undefined;
    }
    // a conversation HighLevel already handled stays marked, so its backstop never runs for it again
    if(marks)mergeDestinationHighLevelMarks(restored,original);
    if(sharedMark)carrySharedMark(restored,original);
    // an app action whose outcome is not known keeps blocking its repeat, for whichever account the original has: a record made in the
    // copy after the restore names the copy's account, which the original never had (MC63 notes round 2 task 1)
    path="connected-app-ledger.db";
    if(records)mergeDestinationConnectedLedger(restored,original,{anyAccount:true});
    return {carried,history:"restored-ledger-carried"};
  } catch(error) {
    if(db?.isTransaction){try{undoWrite(db, "undo_memory_carry");}catch{/* rolled back */}}
    console.error(`[memory] Undo restore: the Forgets, permanent marks or connected-app records made in the restored copy could not be carried into the original (${error instanceof Error ? error.message : String(error)}); nothing was moved. Close anything else using Murage's data folder, then undo again`);
    return refuse(error,path);
  } finally {
    try{db?.close();}catch{/* closed */}
  }
}

/** The deletion epoch at which a connection found no notebook owed anything (kept-passes.ts owedNotebookLine). */
export const nothingOwedAt = new WeakMap<DatabaseSync, number>();
