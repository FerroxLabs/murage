import { removeCopyForForget } from "./forget-one.ts";
import { checkpointFamily } from './checkpoints.ts';
import { randomUUID } from "node:crypto";
import { holdForgottenSources } from "../turn-source-holds.ts";
import { database, transaction } from "../database.ts";
import { cancelForgottenLearning } from "./learning-pause.ts";
import { afterCommit } from "../tx-scope.ts";
import { redactForgottenSourceInOwnerTurn } from "./lineage-write.ts";
import { requireMemoryOwner } from "./authority.ts";
import { applyForgetTombstones, forgetNotebookLines, forgetRepetitions, onlyHeldLines, storedLineKeys } from "./restore.ts";
import { indexCleanupOwed } from "./index-reader.ts";
import { addTarget, forgetRecordKeys, forgetSourceKeys, forgottenMessages, forgetLineRecords, forgetClosure, siblingKeptSources, keptSpanPairs, scrubForgottenSpans, setForgottenMessagesHook, supportingTombstones, wakeMemoryRevocation, type ForgottenMessagesHook, type RevocationJob } from "./memory-revocation.ts";
import { notifyMemoryWork } from "./jobs.ts";
import { commitRevoke } from "./revoke-commit.ts";
import type { DatabaseSync } from "node:sqlite";
import type { ExpectedHead } from "../../shared/settings-v10/memory-head.ts";
import { holdRevoke } from "./revoke-marker.ts";
import { checkUpgradeCopies } from "./upgrade-copies.ts";
import { DATA_DIR } from "../config.ts";
import { recordQuoteKeys } from "./word-sequence.ts";
import { forgottenLineKeys, phraseLineKey } from "./line-keys.ts";
import { cleanSetAside, dropSetAsideFamilyMembers, linkedVersion, setAsideFamilyMembers, setAsideRecordExists, withDerivedIn, type Span } from "./set-aside.ts";
import { EDIT_CHAIN_SQL, FORGET_CLOSURE_SQL } from "./memory-revocation.ts";

/** Told, inside the forget's own transaction (or the job step that ends more of its sources), which messages the forgotten
 * material came from: derived project text citing them goes stale (SPEC-P 15.3, project-tables.ts markProjectDerivedStale;
 * registered by index.ts). */
export function onMemoryMessagesForgotten(hook: ForgottenMessagesHook | null): void { setForgottenMessagesHook(hook); }

/** 1.0.21 cause10 v2 (FORGET-ATOMIC.md): a forget writes its WHOLE deny key set in its own commit (every revision's import key, every
 * supporting-source key), whatever the count: no reader ever waits on the job. This many newest evidence rows of a record are also ended
 * here (applyForgetTombstones); ending the rest, blanking older versions' text and the projection cleanup are the job's, space only. */
export const FORGET_INLINE_ROWS = 64;

type ForgetTarget={kind:"source"|"record";id:string;revision?:number;expectedHead?:ExpectedHead};
/** `inCommit` writes in the Forget's own transaction: durable with it, gone when it rolls back. */
type NotebookCommit = boolean | "selected" | ((db: DatabaseSync, keys: string[], epoch: number) => void);
export function forgetMemory(ticket: object, target: ForgetTarget, notebookFiles: NotebookCommit = false, inCommit?: (db: DatabaseSync) => void) {
  requireMemoryOwner(ticket);
  checkUpgradeCopies(DATA_DIR);
  const {result,pending,family}=forgetInTransaction(ticket,target,false,true,notebookFiles,inCommit);
  afterCommit(cancelForgottenLearning);
  // the family's wordless membership leaves the place only now that its tombstones are durable: a crash before this leaves it for the retry (set-aside.ts)
  if(family)try{dropSetAsideFamilyMembers(family);}catch{/* ids only, no words: the next family Forget or restore of this place takes them */}
  // What the forget left to do is a durable job committed with it (memory-revocation.ts): the runner takes it from here, in short
  // slices, and a restart resumes it. Readers are already protected by the deny facts committed above.
  // the owner's own action: it also resumes a runner parked on a storage failure (human-bounded, never a loop)
  if(pending)wakeMemoryRevocation(database,undefined,true);
  // The derived cleanup is not owner-gated (no engine call): the worker is told at once, not at its next idle sweep.
  if(result.derivedCleanup=="pending")notifyMemoryWork();
  return result;
}
type ForgetResult={status:'excluded';deletionEpoch:number;derivedCleanup:'pending'|'complete';externalHistory:string;originals:string};
/** Settings v10 M0: the head the owner confirmed is still the head, read inside the Forget transaction before its first write.
 * Active family: the head row names the same record version. Archived family (IA v10 §3): the head is archived at the same
 * sequence, the member at that sequence is the confirmed record, and the confirmed version is that record's newest (the one
 * history displays, DISPLAY_CHECKPOINT_SQL). A plain record: its newest version. A missing row, NULL or difference refuses. */
function assertExpectedHead(db:DatabaseSync,target:ForgetTarget,family:Record<string,unknown>|undefined):void{
  const head=target.expectedHead;
  if(!head)return;
  const changed=()=>Object.assign(new Error("MEMORY_CHANGED"),{status:409});
  if(target.kind!=="record")throw changed();
  const newest=(id:string)=>db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(id)?.v;
  if(head.state==="record"){
    // a record already forgotten whole is no longer the head the owner saw: a second tap writes nothing
    const forgotten=db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL LIMIT 1").get(head.recordId);
    if(family||forgotten||head.recordId!==target.id||newest(head.recordId)!==head.version)throw changed();
    return;
  }
  if(!family||family.family_id!==head.familyId)throw changed();
  if(head.state==="active"){
    if(family.state!=="active"||family.record_id!==head.recordId||family.record_version!==head.version)throw changed();
    return;
  }
  if(family.state!=="archived"||family.sequence!==head.sequence)throw changed();
  const member=db.prepare("SELECT record_id FROM memory_checkpoint_members WHERE family_id=? AND sequence=?").get(head.familyId,head.sequence);
  if(!member||member.record_id!==head.memberRecordId||newest(head.memberRecordId)!==head.memberVersion)throw changed();
}
/** The whole stored lines of each notebook revision a chunk version cites whose bytes overlap the chunk's evidence (DESIGN-FORGETHEADINGS-1026 D7),
 * and the version's own text when it is not those bytes: an owner edit (authority.ts correctMemory) keeps the evidence of the version it
 * edited but holds new words, which are keyed too (ASTRA pre-check r7). */
function chunkLines(db: DatabaseSync, id: string, rev: number | null): string {
  const lines: string[] = [];
  for (const record of db.prepare(`SELECT version,text FROM memory_records WHERE id=?${rev === null ? "" : " AND version=?"}`).all(...(rev === null ? [id] : [id, rev])) as Array<{ version: number; text: unknown }>) {
    let cited = false;
    for (const row of db.prepare("SELECT e.start_byte AS b,e.end_byte AS e,v.payload FROM memory_evidence e JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision WHERE e.record_id=? AND e.record_version=?").all(id, Number(record.version)) as Array<{ b: number; e: number; payload: unknown }>) {
      let text: unknown; try { text = JSON.parse(String(row.payload)).text; } catch { continue; }
      if (typeof text !== "string") continue;
      let at = 0;
      for (const line of text.split("\n")) { const stop = at + Buffer.byteLength(line); if (at < Number(row.e) && Number(row.b) < stop) lines.push(line); at = stop + 1; }
      if (Buffer.from(text).subarray(Number(row.b), Number(row.e)).toString() === String(record.text ?? "")) cited = true;
    }
    if (!cited) lines.push(String(record.text ?? ""));
  }
  return lines.join("\n");
}
export function markNotebookLines(db: DatabaseSync, scope: string, lineKeys: string[], epoch: number, notebookFiles: boolean) {
  const have=db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND target_id=? AND content_hash=? LIMIT 1"),put=db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,?,?,?)");
  // The file pass needs this deletion's epoch even when an earlier Forget used the same digest.
  for(const key of lineKeys)if(notebookFiles||!have.get(scope,key))put.run(randomUUID(),scope,key,epoch,notebookFiles?"notebook-pending":"owner-forget",Date.now());
}
function forgetInTransaction(ticket: object, target: ForgetTarget, familyMember: string|false, notebook: boolean, notebookFiles: NotebookCommit, inCommit?: (db: DatabaseSync) => void):{result:ForgetResult;pending:boolean;family?:string} {
  requireMemoryOwner(ticket);
  if(!target.id || target.revision!==undefined && (!Number.isSafeInteger(target.revision)||target.revision<0))throw new Error("INVALID_MEMORY_TARGET");
  let pending=false, familyId:string|undefined;
  const result=transaction(db=>{
    inCommit?.(db);
    // A displayed rolling checkpoint is one owner-visible family. Preserve exact
    // record revocation paths for every retained member; head movement has none.
    const family=!familyMember&&target.kind==='record'?checkpointFamily(db,target.id,target.revision):undefined;
    // SR07 r5 one order (CHECKLIST.md 9abee70f94d0 :76 steps 2-3): the matched link rows (ids, versions, offsets; no words) stay in the place and name
    // the record versions this commit tombstones, the retry identity until then. A link to another revision of the record or source forgotten at one
    // revision names nothing. A family's links too: a member version set aside alone is in no live membership row (Opus r58 High).
    const linked=new Map<string,{id:string;version:number}>(),excluded=new Set<string>(),direct=new Set<string>(),derived:Array<{parent:string;parentId:string;parentVersion:number;child:{id:string;version:number}}>=[];
    // a bring-in copy whose current version cites the forgotten source at that revision (the hit of the key walk below)
    let cites:ReturnType<typeof db.prepare>|undefined;
    const citesAt=(copy:string,source:string,revision:number)=>Boolean((cites??=db.prepare(`SELECT 1 FROM memory_sources c JOIN memory_source_versions v ON v.source_id=c.id AND v.revision=c.revision, json_each(v.payload,'$.broughtFrom.sources') ref
      WHERE c.id=? AND c.state<>'deleted' AND ref.type='object' AND json_extract(ref.value,'$.id')=? AND json_extract(ref.value,'$.revision')=? LIMIT 1`)).get(copy,source,revision));
    const at=target.revision??null,vkey=(id:unknown,version:unknown)=>`${String(id)}\u0000${Number(version)}`;
    const keep=(tbl:string,row:Record<string,unknown>)=>{
      const named=linkedVersion(tbl,row);
      if(!named)return false;
      // a derivation names its child only through its parent version (resolved in tombstoneLinked): a child of another version stays (Astra r58 High)
      if(tbl==="memory_derivations"){derived.push({parent:vkey(row.parent_id,row.parent_version),parentId:String(row.parent_id),parentVersion:Number(row.parent_version),child:named});if(target.kind==="record"&&at!==null&&row.parent_id===target.id&&Number(row.parent_version)!==at)excluded.add(vkey(row.parent_id,row.parent_version));return true;}
      const key=vkey(named.id,named.version),onTarget=target.kind==="source"?tbl==="memory_evidence"&&row.source_id===target.id:named.id===target.id;
      if(onTarget&&at!==null&&(target.kind==="source"?Number(row.source_revision):named.version)!==at)excluded.add(key);
      // a source Forget at one revision: evidence resting elsewhere names its version only on a copy that cites that revision; other evidence is
      // named through a parent this Forget names (parentNamed), never on its own (Astra r59 pass 1: a child with its own evidence of a live parent on
      // S@2). A record Forget keeps every matched link, its same-bytes duplicates included (Astra r59 pass 2)
      else if(onTarget||at===null||tbl!=="memory_evidence"||target.kind!=="source"||citesAt(String(row.source_id),target.id,at)){ linked.set(key,named); if(onTarget)direct.add(key); }
      return true;
    };
    const tombstoneLinked=(epoch:number)=>{
      // a version excluded above passes that on to what derives from it; only a link that rests on the forgotten target itself overrides that (a
      // brought-in copy's own evidence is reached through its parent, Astra r58 pass 2)
      for(let grew=true;grew;){grew=false;for(const edge of derived){const child=vkey(edge.child.id,edge.child.version);if(excluded.has(edge.parent)&&!direct.has(child)&&!excluded.has(child)){excluded.add(child);grew=true;}}}
      for(const key of [...linked.keys()])if(excluded.has(key)&&!direct.has(key))linked.delete(key);
      // a Forget at one revision names a child only through a parent version it names itself: one linked here, the record version forgotten, or a
      // live version resting on that source revision (the source keys take live evidence of every revision, Astra r58 pass 3)
      // the parent or any live ancestor of it through messages.db derivations (a correction chain P -> Q -> C, Astra r59 pass 3), resting on that
      // revision itself or on a live bring-in copy whose current version cites it, as citesAt (a copy has no derivation to the original, Astra r60)
      const restsOn=db.prepare(`WITH RECURSIVE up(id,version) AS (SELECT ?1,?2 UNION SELECT d.parent_id,d.parent_version FROM memory_derivations d JOIN up ON d.child_id=up.id AND d.child_version=up.version)
        SELECT 1 FROM up JOIN memory_evidence e ON e.record_id=up.id AND e.record_version=up.version WHERE e.source_id=?3 AND e.source_revision=?4
          OR EXISTS (SELECT 1 FROM memory_sources c JOIN memory_source_versions v ON v.source_id=c.id AND v.revision=c.revision, json_each(v.payload,'$.broughtFrom.sources') ref
            WHERE c.id=e.source_id AND c.state<>'deleted' AND ref.type='object' AND json_extract(ref.value,'$.id')=?3 AND json_extract(ref.value,'$.revision')=?4) LIMIT 1`);
      const parentNamed=(edge:typeof derived[number])=>at===null?!excluded.has(edge.parent):linked.has(edge.parent)
        ||(target.kind==="record"?edge.parentId===target.id&&edge.parentVersion===at:Boolean(restsOn.get(edge.parentId,edge.parentVersion,target.id,at)));
      for(let grew=true;grew;){grew=false;for(const edge of derived){const child=vkey(edge.child.id,edge.child.version);if(!linked.has(child)&&!excluded.has(edge.parent)&&!excluded.has(child)&&parentNamed(edge)){linked.set(child,edge.child);grew=true;}}}
      for(const named of linked.values())db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,?,'owner-forget',?)").run(randomUUID(),named.id,named.version,epoch,Date.now());
    };
    if(!familyMember)assertExpectedHead(db,target,family);
    if(family){
      // the family's older versions a press moved to the place, read before the place clean takes their membership (set-aside.ts setAsideFamilyMembers)
      familyId=String(family.family_id);
      const aside=setAsideFamilyMembers(familyId);
      // SR07 H2: the place first (after the head check, before the first write): the family, its members and what they hand on (set-aside.ts). The
      // matched link rows stay in the place and name the versions this commit tombstones (keep, SR07 r5); the family's own membership rows (ids, no
      // words) also stay until this commit is durable: forgetMemory drops them after it, so a crash in between leaves the retry the ids it tombstones
      // (ASTRA q1026-t13ports 9116f6aacb pass 1, MAIN-RULING :30803)
      cleanSetAside([target.id,familyId,...db.prepare('SELECT DISTINCT record_id FROM memory_checkpoint_members WHERE family_id=?').all(family.family_id).map(row=>String(row.record_id))],
        {committed:removeCopyForForget,keep:(tbl,row)=>keep(tbl,row)||tbl==='memory_checkpoint_members'&&row.family_id===familyId});
      db.prepare(`INSERT OR IGNORE INTO memory_checkpoint_exclusions SELECT ?,e.source_id,e.source_revision FROM memory_checkpoint_members m JOIN memory_evidence e ON e.record_id=m.record_id AND e.record_version=m.record_version WHERE m.family_id=?`).run(family.family_id,family.family_id);
      db.prepare("UPDATE memory_checkpoint_heads SET record_id=NULL,record_version=NULL,state='forgotten' WHERE family_id=?").run(family.family_id);
      let selected:ReturnType<typeof forgetInTransaction>['result']|undefined;
      // the notebook copies (DESIGN-FORGETHEADINGS-1026 D12) once per commit: in the last member's call, never K + R per member
      const members=db.prepare('SELECT DISTINCT record_id FROM memory_checkpoint_members WHERE family_id=? ORDER BY record_id').all(family.family_id);
      for(const [i,member] of members.entries()){
        const forgotten=forgetInTransaction(ticket,{kind:'record',id:String(member.record_id)},familyId,i===members.length-1,notebookFiles);
        pending ||= forgotten.pending;
        if(member.record_id===target.id)selected=forgotten.result;
      }
      if(!selected)throw new Error('MEMORY_NOT_FOUND');
      tombstoneLinked(Number(db.prepare('SELECT deletion_epoch FROM memory_meta WHERE id=1').get()!.deletion_epoch));
      // a set-aside member no live membership names gets its whole-record tombstone in this commit, as each live member did above: a backup made
      // before the press still holds it live, and its restore ends it (restore.ts affectedSql; ASTRA q1026-t13ports 9bb2f8fd71 pass 2, MAIN-RULING :30758)
      const live=new Set(members.map(member=>String(member.record_id)));
      const tomb=db.prepare("INSERT INTO memory_tombstones SELECT ?,'record',?,NULL,NULL,deletion_epoch,'owner-forget',? FROM memory_meta WHERE id=1 AND NOT EXISTS (SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL)");
      for(const id of aside)if(!live.has(id))tomb.run(randomUUID(),id,Date.now(),id);
      return {...selected,deletionEpoch:Number(db.prepare('SELECT deletion_epoch FROM memory_meta WHERE id=1').get()!.deletion_epoch),derivedCleanup:pending?'pending' as const:selected.derivedCleanup};
    }
    const exists=target.kind==="source"?db.prepare("SELECT thread_id FROM memory_sources WHERE id=?").get(target.id):db.prepare("SELECT 1 FROM memory_records WHERE id=?").get(target.id);
    // q1026-skiprow r3 R3: a record the start check moved whole has no live row; a forget of its exact id (every version) still takes it out of the place
    if(!exists){
      if(target.kind==="record"&&target.revision===undefined&&setAsideRecordExists(target.id)){
        cleanSetAside([target.id], { committed: removeCopyForForget });
      }
      throw new Error("MEMORY_NOT_FOUND");
    }
    // SR07 H2 + H2b: the place first (after the checks, before the first write): the id named; for a source also its message id and the records its
    // evidence names (set-aside.ts cleanSetAside follows set-aside evidence and derivation rows on from there)
    // a record: also the closure's members (FORGET_CLOSURE_SQL: duplicates on the same bytes, derivation children) and, in the place, evidence on its bytes
    const rev=target.revision??null;
    // Follow edits of this version only. The same id can also have independent versions.
    const chain=target.kind==="record"&&rev!==null?db.prepare(EDIT_CHAIN_SQL).all(target.id,rev).map(row=>Number(row.v)):[];
    // A room's notes (its checkpoint) quote room messages every member still
    // reads. Forgetting the notes forgets the notes: a reply made with them is
    // withheld for using them, but the messages they quoted are not forgotten
    // with them (0.1.61 final check 2, N2: every earlier reply read "you chose
    // to forget it" and the bots lost the room's history).
    const notes=target.kind==="record"&&Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id=? AND kind='checkpoint' AND (? IS NULL OR version=?) LIMIT 1").get(target.id,rev,rev));
    const text=target.kind!=="record"||notes?"":target.id.startsWith("legacy:")?chunkLines(db,target.id,rev):String(db.prepare("SELECT group_concat(text,char(10)) AS t FROM memory_records WHERE id=? AND (? IS NULL OR version=? OR version IN (SELECT value FROM json_each(?)))").get(target.id,rev,rev,JSON.stringify(chain))?.t??"");
    const textKeys=forgottenLineKeys(text);
    if(notebookFiles && notebookFiles!=="selected" && textKeys.length) {
      const lines=[...new Set(text.split("\n").map(line=>line.trim()).filter(line=>forgottenLineKeys(line).length))];
      textKeys.push(...lines.flatMap(recordQuoteKeys));
    }
    // A copy of the same words saved under another id has no link to follow. The owner's own press reaches it by its text, as it reaches the live ones.
    const byText=notebookFiles&&notebookFiles!=="selected"&&textKeys.length?{words:()=>true,inReach:onlyHeldLines(new Set(textKeys))}:{};
    const uncited:string[]=[];
    cleanSetAside(()=>target.kind==="source"
      // Walk only the copies that cite this revision. Walking the source itself would follow every origin edge.
      ?[target.id,...withDerivedIn(db,db.prepare(`WITH candidates(id) AS (
          SELECT bring_in_id FROM memory_source_origins WHERE origin_id=$source
          UNION SELECT c.id FROM memory_sources s JOIN memory_sources c ON c.thread_id=s.thread_id AND c.message_id=s.message_id
            WHERE s.id=$source AND s.kind<>'bring-in' AND c.kind='bring-in'
        ), copies(id,hit) AS (
          SELECT c.id, CASE WHEN c.state='deleted' THEN $rev IS NULL ELSE (
            SELECT max($rev IS NULL OR json_extract(ref.value,'$.revision')=$rev)
            FROM memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') ref
            WHERE v.source_id=c.id AND v.revision=c.revision AND ref.type='object'
              AND json_extract(ref.value,'$.id')=$source AND json_type(ref.value,'$.revision')='integer'
          ) END FROM candidates JOIN memory_sources c ON c.id=candidates.id
        )
        SELECT message_id AS k,0 AS ambiguous FROM memory_sources WHERE id=$source
        UNION SELECT record_id,0 FROM memory_evidence WHERE source_id=$source AND ($rev IS NULL OR source_revision=$rev)
        UNION SELECT id,hit IS NULL FROM copies WHERE hit IS NOT 0
        UNION SELECT record_id,0 FROM memory_evidence WHERE source_id IN (SELECT id FROM copies WHERE hit IS NOT 0)`)
        .all({$source:target.id,$rev:rev}).map(row=>{
          // A damaged or set-aside citation cannot distinguish this revision from one the owner wants to keep.
          if(row.ambiguous){
            if(rev!==null)throw Object.assign(new Error("MEMORY_CHANGED"),{status:409});
            uncited.push(String(row.k));
          }
          return row.k as string | null;
        }))]
      :[target.id,...db.prepare(FORGET_CLOSURE_SQL).all(target.id,rev).map(row=>String(row.id))],
      {committed:removeCopyForForget,...target.kind==="record"?{...byText,keep:familyMember?(tbl:string,row:Record<string,unknown>)=>keep(tbl,row)||tbl==='memory_checkpoint_members'&&row.family_id===familyMember:keep,
        // a member of a family Forget keeps the family's membership too (the family arm above)
        spans:db.prepare("SELECT source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND (? IS NULL OR record_version=?)").all(target.id,rev,rev) as unknown as Span[]}:{keep,...rev===null?{}:{at:{source:target.id,revision:rev}}}});
    db.exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1,policy_revision=policy_revision+1 WHERE id=1");
    const epoch=Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch);
    db.prepare("INSERT INTO memory_tombstones VALUES(?,?,?,?,NULL,?,'owner-forget',?)").run(randomUUID(),target.kind,target.id,rev,epoch,Date.now());
    for(const version of chain)db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,?,'owner-forget',?)").run(randomUUID(),target.id,version,epoch,Date.now());
    // ...and, in this same commit, one record tombstone per record version the kept links name (never deleted; the removal step removes those notes)
    tombstoneLinked(epoch);
    // Memory screen B2 (spec r3 2.3): the pin goes in this commit, not at the job's affect step (memory-revocation.ts), which a large
    // record leaves to the runner; the next turn then never selects a pin it may not read. A primary-key range over this record's
    // versions; authority_pins_u moves the pin stamp, so the bundle's pin cache is not reused.
    if(target.kind==="record")db.prepare("UPDATE memory_records SET owner_pinned=0 WHERE id=? AND (? IS NULL OR version=?) AND owner_pinned=1").run(target.id,rev,rev);
    // Write-time privacy (DESIGN-WRITETIME 3): the revoke's marks for what is named, its pending window over everything that can rest on
    // it, and its marker job, in this commit (O(1)); the marker walks the rest in the background (revoke-marker.ts).
    const revokeId=commitRevoke(db,{kind:"memory",ref:{kind:target.kind,id:target.id,...(rev!==null&&rev>0?{version:rev}:{})},cause:"forget"});
    let ended: Array<{id:string;revision:number|null}>=[], told: string[]=[], kept: string[]=[], copiesOf: string[]=[], closure: {members:string[];sources:string[]}={members:[],sources:[]}, copies: Array<[string,number]>=[], lineKeys: string[]=[];
    let before: Array<"imports"|"supporting">=[], job: Partial<RevocationJob>={};
    if(target.kind==="source"){
      // no revision's contents may be imported again, from this commit on: every revision's import key, in one statement (cause10 v2).
      // A copy imported before is refused by the same key (deny-read.ts) and none can be admitted after (1.0.20 tombstoned past 64
      // revisions in the job and ended imports admitted meanwhile).
      forgetSourceKeys(db,{id:target.id,rev},epoch,Date.now());
      // a long source keeps 1.0.20's late-copy step as cleanup (no key left to write: `below` 1): a message line captured meanwhile with a
      // forgotten revision's bytes is ended, and the revoke holds it "checking" until then, as before (import-window-summary.test.ts)
      // `keys`: every key is in this commit, so the next open's pass over older builds' queued Forgets leaves this job alone (it wrote
      // every revision's key a second time and moved the watermark once more; legacy-forget-keys.ts LEGACY_FORGET_JOBS, forget-atomic FA9)
      if(Number(db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM memory_source_versions WHERE source_id=?${rev===null?"":" AND revision=?"} LIMIT ?)`).get(...(rev===null?[target.id]:[target.id,rev]),FORGET_INLINE_ROWS+1)!.n)>FORGET_INLINE_ROWS){
        before=["imports"];job={imports:{id:target.id,below:1,keys:true,mark:Number(db.prepare("SELECT max(rowid) AS m FROM memory_sources").get()?.m??0),scope:String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(target.id)!.scope_id)}};
      }
      // a forgotten source's words, line by line, read before they are blanked (applyForgetTombstones below): keyed like a forgotten record's,
      // so its notebook copy is forgotten with it and never imported again (q1025-nopace: the notebook import is no longer paced past the Forget)
      // every revision, not the inline page (ASTRA pre-check: a line only an older revision held stayed in the notebook copy and its index)
      // a notebook copy's own source too (DESIGN-FORGETHEADINGS-1026 D7): its lines leave every other notebook copy
      const sourceTexts=(db.prepare(`SELECT revision,payload FROM memory_source_versions WHERE source_id=?${rev===null?"":" AND revision=?"}`).all(...(rev===null?[target.id]:[target.id,rev])) as Array<{payload:unknown}>)
        .map(row=>{try{const text=JSON.parse(String(row.payload)).text;return typeof text==="string"?text:"";}catch{return "";}});
      lineKeys=forgottenLineKeys(sourceTexts.join("\n"));
      const threadId=exists.thread_id;
      if(typeof threadId==="string")afterCommit(()=>redactForgottenSourceInOwnerTurn(threadId,sourceTexts));
      ended=[{id:target.id,revision:rev}];
      // Neither live revocation nor an older backup can follow a missing citation. End the copy by its own id.
      closure.sources=uncited;
      for(const id of uncited)db.prepare("INSERT INTO memory_tombstones VALUES(?,'source',?,NULL,NULL,?,'forgotten-copy',?)").run(randomUUID(),id,epoch,Date.now());
    } else {
      // MAIN-RULING :17995 (2): the forgotten words, line by line, read before they are blanked below; keyed and ended in the kept notebook's copy
      // (a notebook chunk forgotten itself keys none: its own source tombstones refuse its notebook; a room's notes key none: forgetting
      // the notes forgets the notes, never the lines they quote)
      // a notebook chunk forgotten itself (D7): the WHOLE lines of each revision it cites that overlap its bytes (a line cut by the chunk edge
      // is keyed whole), read from the stored revision, never its record text; they leave every other notebook copy
      lineKeys=notebookFiles==="selected"?[phraseLineKey(text)]:textKeys;
      if(notebookFiles && notebookFiles!=="selected" && lineKeys.length)forgetRepetitions(db,new Set(lineKeys),epoch,target.id);
      db.prepare("UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE id=? AND version IN (SELECT value FROM json_each(?)) AND (state!='deleted' OR owner_pinned!=0 OR text!='')").run(target.id,JSON.stringify(chain));
      // Forget means the words are gone from this commit on (Learn about me R5 C1): the record's newest versions lose their text here,
      // the rest in the expand phase; the state stays for that phase's affect, which reads it to queue what was derived from the record
      db.prepare(`UPDATE memory_records SET text='' WHERE rowid IN (SELECT rowid FROM memory_records WHERE id=?${rev===null?"":" AND version=?"} ORDER BY version DESC LIMIT ?) AND text!=''`).run(...(rev===null?[target.id]:[target.id,rev]),FORGET_INLINE_ROWS);
      // the newest evidence rows of the record (the largest primary keys, a descending range): their sources' supporting and import
      // tombstones now; every smaller key is the job's supporting phase
      const rows=db.prepare(`SELECT record_version AS v,source_id AS s,source_revision AS r,start_byte AS b FROM memory_evidence WHERE record_id=?${rev===null?"":" AND record_version=?"} ORDER BY record_version DESC,source_id DESC,source_revision DESC,start_byte DESC LIMIT ?`).all(...(rev===null?[target.id]:[target.id,rev]),FORGET_INLINE_ROWS+1);
      // 1.0.21 cause10 r2: a notebook chunk the chunk-diff import kept has ONE handle, moved to the notebook's newest revision; it rested,
      // with these words, on every revision since its version was written. Those revisions take the same tombstones (the newest here, the
      // rest in the supporting phase), or their contents could be imported again under another topic (memory-revocation.ts keptSpanPairs).
      const span=target.id.includes(":chunk:")?keptSpanPairs(db,{id:target.id,rev},null,FORGET_INLINE_ROWS):{pairs:[],next:null};
      // H207c: the record's own bytes leave the message's captured text and the records quoting it, before a supporting source is blanked
      if(!notes)scrubForgottenSpans(db,db.prepare(`SELECT source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=?${rev===null?"":" AND record_version=?"}`).all(...(rev===null?[target.id]:[target.id,rev])) as unknown as Array<{source_id:string;source_revision:number;start_byte:number;end_byte:number}>);
      ended=supportingTombstones(db,null,[...rows.slice(0,FORGET_INLINE_ROWS).map(row=>({id:String(row.s),revision:Number(row.r)})),...span.pairs],notes,true,{id:target.id,rev});
      // cause10 v2 (FORGET-ATOMIC.md): and the rest of the deny keys, every version, evidence row and kept revision, in set statements:
      // what the supporting phase still walks only ends and reclaims. The held turns and the learning purge are told of every source now.
      told=forgetRecordKeys(db,{id:target.id,rev},notes,epoch,Date.now());
      // memroot (2): forgetting one memory forgets that record only. A source a sibling memory saved from the same message still rests on
      // is not ended (forget-siblings.ts); the message's own line record, which holds the forgotten words, is forgotten with the memory.
      // fd-forgetsimple4-ARB W1/W2: and its closure (every record on the same bytes, any state, and everything derived from it or them, any
      // depth) ends with it here, words, state and the bring-in sources it rests on, whatever F's sources: no reader waits on the job.
      // The closure alone ends its members' words and copies (r16: not again through copiesOf, which only carries the line records).
      if(!notes){kept=siblingKeptSources(db,{id:target.id,rev});closure=forgetClosure(db,{id:target.id,rev},epoch,Date.now());copiesOf=forgetLineRecords(db,kept,epoch,Date.now());}
      // MAIN-RULING :18229 (2): the owner's index cleanup is owed in ONE pass, in this commit, not one version at a time in the job's paced
      // expand slices: the record's versions end here as the job's affect ends them (deleted, words gone), and each version this commit
      // ended (those and the closure members) has its index receipts delete-pending, so a restart after a kill finds the whole removal owed
      // at once and the worker takes it as owner work (no minute roll). The state goes with the receipts: the worker's removal lands only
      // on a deleted record (worker-controller.ts receipt write). Leave the notes' state to affect so it still visits their descendants.
      let orphansLeft=false;
      const flip=db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND (? IS NULL OR record_version=?) AND lexical_status NOT IN ('delete-pending','deleted')");
      if(!notes){
        db.prepare(`UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE id=?${rev===null?"":" AND version=?"} AND (state!='deleted' OR owner_pinned!=0 OR text!='')`).run(...(rev===null?[target.id]:[target.id,rev]));
        // MAIN-RULING n4:22886 (a): a record resting ONLY on sources this commit ended (a forgotten notebook chunk's siblings) ends here too,
        // as the job's affect ends it on 1.0.25 (deleted, words gone, index receipts delete-pending); a record with any live source is kept
        // (memroot (2)). Past FORGET_INLINE_ROWS the job's supporting phase takes the rest.
        const orphans=db.prepare(`SELECT DISTINCT e.record_id AS id,e.record_version AS v FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version
          WHERE e.source_id=? AND e.source_revision=coalesce(?,e.source_revision) AND r.state!='deleted' AND NOT EXISTS (SELECT 1 FROM memory_evidence o
          JOIN memory_sources s ON s.id=o.source_id WHERE o.record_id=e.record_id AND o.record_version=e.record_version AND s.state='active' AND NOT EXISTS
          (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=o.source_id AND (t.revision IS NULL OR t.revision=o.source_revision))) LIMIT ?`);
        const retire=db.prepare("UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE id=? AND version=? AND (state!='deleted' OR owner_pinned!=0 OR text!='')");
        let budget=FORGET_INLINE_ROWS;
        for(const pair of ended){
          const found=orphans.all(pair.id,pair.revision,budget+1) as Array<{id:string;v:number}>;
          if(found.length>budget){orphansLeft=true;break;}
          for(const row of found){retire.run(row.id,row.v);flip.run(row.id,row.v,row.v);}
          budget-=found.length;
        }
      }
      for(const id of [target.id,...closure.members])flip.run(id,id===target.id?rev:null,id===target.id?rev:null);
      for(const version of chain)flip.run(target.id,version,version);
      const last=rows[FORGET_INLINE_ROWS-1];
      job={record:{id:target.id,rev,notes,keys:true,...(rows.length>FORGET_INLINE_ROWS&&last?{after:[Number(last.v),String(last.s),Number(last.r),Number(last.b)]}:{}),...(span.next?{span:span.next}:{})}};
      if(rows.length>FORGET_INLINE_ROWS||span.next||orphansLeft)before=["supporting"];
    }
    // MAIN-RULING :17995 (2), a record's or a source's: the import never stores a keyed line again (import.ts withoutForgottenLines), and a notebook chunk imported
    // before this Forget that holds one is forgotten with it (the notebook file itself is kept, MAIN :17234)
    if(lineKeys.length){
      const scope=String(db.prepare(target.kind==="source"?"SELECT scope_id FROM memory_sources WHERE id=?":"SELECT scope_id FROM memory_records WHERE id=? LIMIT 1").get(target.id)!.scope_id);
      markNotebookLines(db,scope,lineKeys,epoch,!!notebookFiles);
    }
    if(typeof notebookFiles==="function")notebookFiles(db,lineKeys,epoch);
    // the notebook copy (DESIGN-FORGETHEADINGS-1026 D2-D6): each legacy-import source whose stored text (any revision) holds a keyed line
    // loses that line in every revision, and each chunk version whose bytes overlap one (split across chunks or not) is ended as this
    // Forget's copy (owner work: a tombstone per version, words gone, state deleted, its index receipts delete-pending in this commit) and
    // replaced by version V+1 of the same chunk cut from the blanked revision, so the chunk's other lines stay recalled. A chunk that never
    // held the line keeps its version. No source tombstone: the notebook is not refused, so a changed MEMORY.md imports again without the line.
    // D12 (MAIN-RULING :20083 (a)): EVERY stored line key, read after this Forget's own are written, and every Forget commit, also one that
    // keys nothing: a key an older build stored (1.0.25 keyed a plain line, never a heading with the same words) is applied by the next Forget
    if(notebook)copies=forgetNotebookLines(db,new Set([...storedLineKeys(db),...lineKeys]),epoch);
    // Only this forget's targets are applied (restore.ts applyForgetTombstones): never the history of earlier forgets.
    const jobId=randomUUID();
    if(revokeId&&job.imports)holdRevoke(db,revokeId,jobId);
    // the job's affect walks each closure member version (index receipts, learning events, receipt targets); its words are already gone
    for(const id of closure.members)for(const row of db.prepare("SELECT version FROM memory_records WHERE id=?").all(id))addTarget(db,{id:jobId} as RevocationJob,"q",id,Number(row.version));
    for(const version of chain)addTarget(db,{id:jobId} as RevocationJob,"q",target.id,version);
    // and each ended notebook copy version, that version only: the chunk's current version, which never held the line, shares its id
    // (DESIGN-FORGETHEADINGS-1026 D8, a 'p' target per ended version, is NOT built: it also ends an owner's correction derived from the
    // chunk that does not hold the forgotten line, ASTRA pre-check r7 pass 3; derived copies stay as before this lane)
    for(const [id,version] of copies)addTarget(db,{id:jobId} as RevocationJob,"q",id,version);
    // the closure's bring-in sources end and lose their payload here (blank), with the record's own; their message is not told forgotten
    const applied=applyForgetTombstones(db,{sources:[...ended,...closure.sources.map(id=>({id,revision:null}))],records:target.kind==="record"?[{id:target.id,revision:rev},...chain.map(revision=>({id:target.id,revision}))]:[]},{job:{...job,id:jobId,...(revokeId?{revokeId}:{})},before,blank:true,copiesOf});
    pending=applied.pending;
    // a turn that carried a message these sources were captured from no longer stands on it (server/turn-source-holds.ts): cause10 v2, every
    // source the record rested on (`told`), not only the inline rows'; the job's supporting phase holding them again later is harmless
    const forgottenSources=[...new Set([...ended.map(source=>source.id),...told])];
    holdForgottenSources(db,[...(target.kind==="source"?[target.id]:[]),...(notes?[]:forgottenSources)]);
    // The messages the room's notes quoted are not forgotten with them.
    if(!notes)forgottenMessages(db,forgottenSources);
    // the worker sets both statuses together, so the indexed lexical probe answers (memory_projection_pending); a job still running is pending too
    const cleanup=pending||indexCleanupOwed()||Boolean(db.prepare("SELECT 1 FROM memory_projection_receipts WHERE lexical_status='delete-pending' LIMIT 1").get());
    return {status:"excluded" as const,deletionEpoch:epoch,derivedCleanup:cleanup?"pending" as const:"complete" as const,externalHistory:"already-delivered provider text cannot be erased",originals:"retained outside memory; supporting source revisions and automatic reimport excluded"};
  }, { committed: familyMember ? undefined : removeCopyForForget });
  return {result,pending,family:familyId};
}

/** The most a status figure counts before it reads "1,000+": a limited count through an index, never a scan. */
export const MEMORY_COUNT_CAP=1000;
/** The worker sets both statuses together, so the indexed lexical probe (memory_projection_pending) answers for both. */
export function memoryDeletionStatus() {
  const n=Number(database().prepare("SELECT count(*) AS n FROM (SELECT 1 FROM memory_projection_receipts WHERE lexical_status='delete-pending' LIMIT ?)").get(MEMORY_COUNT_CAP+1)!.n);
  return {pending:Math.max(Number(indexCleanupOwed()),Math.min(n,MEMORY_COUNT_CAP)),more:n>MEMORY_COUNT_CAP};
}
