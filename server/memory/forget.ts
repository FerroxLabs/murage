import { checkpointFamily } from './checkpoints.ts';
import { randomUUID } from "node:crypto";
import { holdForgottenSources } from "../turn-source-holds.ts";
import { database, transaction } from "../database.ts";
import { withSecureDelete } from "../secure-delete.ts";
import { requireMemoryOwner } from "./authority.ts";
import { applyForgetTombstones } from "./restore.ts";
import { addTarget, forgetRecordKeys, forgetSourceKeys, forgottenMessages, forgetLineRecords, forgetClosure, siblingKeptSources, keptSpanPairs, setForgottenMessagesHook, supportingTombstones, wakeMemoryRevocation, type ForgottenMessagesHook, type RevocationJob } from "./memory-revocation.ts";
import { notifyMemoryWork } from "./jobs.ts";
import { commitRevoke } from "./revoke-commit.ts";
import type { DatabaseSync } from "node:sqlite";
import type { ExpectedHead } from "../../shared/settings-v10/memory-head.ts";
import { holdRevoke } from "./revoke-marker.ts";
import { removeUpgradeCopies } from "./upgrade-copies.ts";
import { DATA_DIR } from "../config.ts";
import { blankKeyedLines, forgottenLineKeys } from "./line-keys.ts";

/** Told, inside the forget's own transaction (or the job step that ends more of its sources), which messages the forgotten
 * material came from: derived project text citing them goes stale (SPEC-P 15.3, project-tables.ts markProjectDerivedStale;
 * registered by index.ts). */
export function onMemoryMessagesForgotten(hook: ForgottenMessagesHook | null): void { setForgottenMessagesHook(hook); }

/** 1.0.21 cause10 v2 (FORGET-ATOMIC.md): a forget writes its WHOLE deny key set in its own commit (every revision's import key, every
 * supporting-source key), whatever the count: no reader ever waits on the job. This many newest evidence rows of a record are also ended
 * here (applyForgetTombstones); ending the rest, blanking older versions' text and the projection cleanup are the job's, space only. */
export const FORGET_INLINE_ROWS = 64;

type ForgetTarget={kind:"source"|"record";id:string;revision?:number;expectedHead?:ExpectedHead};
export function forgetMemory(ticket: object, target: ForgetTarget) {
  requireMemoryOwner(ticket);
  // q1025-forgetcopies: the upgrade copies of messages.db hold the text too; they go first, or the Forget is refused (upgrade-copies.ts)
  removeUpgradeCopies(DATA_DIR);
  const {result,pending}=forgetInTransaction(ticket,target);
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
function forgetInTransaction(ticket: object, target: ForgetTarget, familyMember=false):{result:ForgetResult;pending:boolean} {
  requireMemoryOwner(ticket);
  if(!target.id || target.revision!==undefined && (!Number.isSafeInteger(target.revision)||target.revision<0))throw new Error("INVALID_MEMORY_TARGET");
  let pending=false;
  // 1.0.22 item 1a: a forget removes owner-visible text: its freed pages are zeroed (secure_delete=ON, server/secure-delete.ts)
  const result=withSecureDelete(database(),()=>transaction(db=>{
    // A displayed rolling checkpoint is one owner-visible family. Preserve exact
    // record revocation paths for every retained member; head movement has none.
    const family=!familyMember&&target.kind==='record'?checkpointFamily(db,target.id,target.revision):undefined;
    if(!familyMember)assertExpectedHead(db,target,family);
    if(family){
      db.prepare(`INSERT OR IGNORE INTO memory_checkpoint_exclusions SELECT ?,e.source_id,e.source_revision FROM memory_checkpoint_members m JOIN memory_evidence e ON e.record_id=m.record_id AND e.record_version=m.record_version WHERE m.family_id=?`).run(family.family_id,family.family_id);
      db.prepare("UPDATE memory_checkpoint_heads SET record_id=NULL,record_version=NULL,state='forgotten' WHERE family_id=?").run(family.family_id);
      let selected:ReturnType<typeof forgetInTransaction>['result']|undefined;
      for(const member of db.prepare('SELECT DISTINCT record_id FROM memory_checkpoint_members WHERE family_id=? ORDER BY record_id').all(family.family_id)){
        const forgotten=forgetInTransaction(ticket,{kind:'record',id:String(member.record_id)},true);
        pending ||= forgotten.pending;
        if(member.record_id===target.id)selected=forgotten.result;
      }
      if(!selected)throw new Error('MEMORY_NOT_FOUND');
      return {...selected,deletionEpoch:Number(db.prepare('SELECT deletion_epoch FROM memory_meta WHERE id=1').get()!.deletion_epoch),derivedCleanup:pending?'pending' as const:selected.derivedCleanup};
    }
    const exists=target.kind==="source"?db.prepare("SELECT 1 FROM memory_sources WHERE id=?").get(target.id):db.prepare("SELECT 1 FROM memory_records WHERE id=?").get(target.id);
    if(!exists)throw new Error("MEMORY_NOT_FOUND");
    db.exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1,policy_revision=policy_revision+1 WHERE id=1");
    const epoch=Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch);
    const rev=target.revision??null;
    db.prepare("INSERT INTO memory_tombstones VALUES(?,?,?,?,NULL,?,'owner-forget',?)").run(randomUUID(),target.kind,target.id,rev,epoch,Date.now());
    // Memory screen B2 (spec r3 2.3): the pin goes in this commit, not at the job's affect step (memory-revocation.ts), which a large
    // record leaves to the runner; the next turn then never selects a pin it may not read. A primary-key range over this record's
    // versions; authority_pins_u moves the pin stamp, so the bundle's pin cache is not reused.
    if(target.kind==="record")db.prepare("UPDATE memory_records SET owner_pinned=0 WHERE id=? AND (? IS NULL OR version=?) AND owner_pinned=1").run(target.id,rev,rev);
    // A room's notes (its checkpoint) quote room messages every member still
    // reads. Forgetting the notes forgets the notes: a reply made with them is
    // withheld for using them, but the messages they quoted are not forgotten
    // with them (0.1.61 final check 2, N2: every earlier reply read "you chose
    // to forget it" and the bots lost the room's history).
    const notes=target.kind==="record"&&Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id=? AND kind='checkpoint' AND (? IS NULL OR version=?) LIMIT 1").get(target.id,rev,rev));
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
      lineKeys=target.id.startsWith("legacy:")?[]:forgottenLineKeys((db.prepare(`SELECT revision,payload FROM memory_source_versions WHERE source_id=?${rev===null?"":" AND revision=?"}`).all(...(rev===null?[target.id]:[target.id,rev])) as Array<{payload:unknown}>)
        .map(row=>{try{const text=JSON.parse(String(row.payload)).text;return typeof text==="string"?text:"";}catch{return "";}}).join("\n"));
      ended=[{id:target.id,revision:rev}];
    } else {
      // MAIN-RULING :17995 (2): the forgotten words, line by line, read before they are blanked below; keyed and ended in the kept notebook's copy
      // (a notebook chunk forgotten itself keys none: its own source tombstones refuse its notebook; a room's notes key none: forgetting
      // the notes forgets the notes, never the lines they quote)
      lineKeys=notes||target.id.startsWith("legacy:")?[]:forgottenLineKeys(db.prepare(`SELECT group_concat(text,char(10)) AS t FROM memory_records WHERE id=?${rev===null?"":" AND version=?"}`).get(...(rev===null?[target.id]:[target.id,rev]))?.t as string??"");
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
      // on a deleted record (worker-controller.ts receipt write). Not for a room's notes: their derived records are the job's (affect).
      if(!notes){
        db.prepare(`UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE id=?${rev===null?"":" AND version=?"} AND (state!='deleted' OR owner_pinned!=0 OR text!='')`).run(...(rev===null?[target.id]:[target.id,rev]));
        const flip=db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND (? IS NULL OR record_version=?) AND lexical_status NOT IN ('delete-pending','deleted')");
        for(const id of [target.id,...closure.members])flip.run(id,id===target.id?rev:null,id===target.id?rev:null);
      }
      const last=rows[FORGET_INLINE_ROWS-1];
      job={record:{id:target.id,rev,notes,keys:true,...(rows.length>FORGET_INLINE_ROWS&&last?{after:[Number(last.v),String(last.s),Number(last.r),Number(last.b)]}:{}),...(span.next?{span:span.next}:{})}};
      if(rows.length>FORGET_INLINE_ROWS||span.next)before=["supporting"];
    }
    // MAIN-RULING :17995 (2), a record's or a source's: the import never stores a keyed line again (import.ts withoutForgottenLines), and a notebook chunk imported
    // before this Forget that holds one is forgotten with it (the notebook file itself is kept, MAIN :17234)
    if(lineKeys.length){
      const scope=String(db.prepare(target.kind==="source"?"SELECT scope_id FROM memory_sources WHERE id=?":"SELECT scope_id FROM memory_records WHERE id=? LIMIT 1").get(target.id)!.scope_id),keyed=new Set(lineKeys);
      const have=db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND target_id=? AND content_hash=? LIMIT 1"),put=db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,?,'owner-forget',?)");
      for(const key of lineKeys)if(!have.get(scope,key))put.run(randomUUID(),scope,key,epoch,Date.now());
      // the notebook copy: each legacy-import source whose stored text (any revision) holds a keyed line. Every version of its chunks whose
      // bytes (memory_evidence, in the revision it was cut from) overlap a keyed line, split across chunks or not, is a target of
      // this Forget's job (owner work: a tombstone per version, words gone, state deleted, its index receipts delete-pending in this
      // commit like the target's, so the worker removes them before the minute rolls); a chunk that never held the line keeps its words.
      // Every revision's stored text loses the keyed lines. No source tombstone: the notebook is not refused, so a changed MEMORY.md
      // imports again without the line (import.ts).
      const keyedRanges=(payload:unknown)=>{let text:unknown;try{text=JSON.parse(String(payload)).text;}catch{return [];}
        if(typeof text!=="string")return [];
        const ranges:Array<[number,number]>=[];let at=0;
        for(const line of text.split("\n")){const end=at+Buffer.byteLength(line);if(forgottenLineKeys(line).some(key=>keyed.has(key)))ranges.push([at,end]);at=end+1;}
        return ranges;};
      const holding=new Map<string,Map<number,Array<[number,number]>>>();
      for(const row of db.prepare("SELECT source_id AS id,revision,payload FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;'").all()){
        const ranges=keyedRanges(row.payload);
        if(ranges.length){const id=String(row.id);if(!holding.has(id))holding.set(id,new Map());holding.get(id)!.set(Number(row.revision),ranges);}
      }
      for(const [source,revisions] of holding){
        for(const row of db.prepare("SELECT r.id,r.version,e.source_revision AS sr,e.start_byte AS b,e.end_byte AS e FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id>=? AND r.id<? AND r.text!='' AND e.source_id=?").all(`${source}:chunk:`,`${source}:chunk;`,source)){
          if(!(revisions.get(Number(row.sr))??[]).some(([b,e])=>b<Number(row.e)&&Number(row.b)<e))continue;
          db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,?,'forgotten-copy',?)").run(randomUUID(),String(row.id),Number(row.version),epoch,Date.now());
          db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(String(row.id),Number(row.version));
          db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status!='deleted'").run(String(row.id),Number(row.version));
          copies.push([String(row.id),Number(row.version)]);
        }
        for(const row of db.prepare("SELECT revision,payload FROM memory_source_versions WHERE source_id=?").all(source)){
          const payload=blankKeyedLines(row.payload,keyed);
          if(payload!==undefined)db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(payload,source,Number(row.revision));
        }
      }
    }
    // Only this forget's targets are applied (restore.ts applyForgetTombstones): never the history of earlier forgets.
    const jobId=randomUUID();
    if(revokeId&&job.imports)holdRevoke(db,revokeId,jobId);
    // the job's affect walks each closure member version (index receipts, learning events, receipt targets); its words are already gone
    for(const id of closure.members)for(const row of db.prepare("SELECT version FROM memory_records WHERE id=?").all(id))addTarget(db,{id:jobId} as RevocationJob,"q",id,Number(row.version));
    // and each ended notebook copy version, that version only: the chunk's current version, which never held the line, shares its id
    for(const [id,version] of copies)addTarget(db,{id:jobId} as RevocationJob,"q",id,version);
    // the closure's bring-in sources end and lose their payload here (blank), with the record's own; their message is not told forgotten
    const applied=applyForgetTombstones(db,{sources:[...ended,...closure.sources.map(id=>({id,revision:null}))],records:target.kind==="record"?[{id:target.id,revision:rev}]:[]},{job:{...job,id:jobId,...(revokeId?{revokeId}:{})},before,blank:true,copiesOf});
    pending=applied.pending;
    // a turn that carried a message these sources were captured from no longer stands on it (server/turn-source-holds.ts): cause10 v2, every
    // source the record rested on (`told`), not only the inline rows'; the job's supporting phase holding them again later is harmless
    const forgottenSources=[...new Set([...ended.map(source=>source.id),...told])];
    holdForgottenSources(db,[...(target.kind==="source"?[target.id]:[]),...(notes?[]:forgottenSources)]);
    // The messages the room's notes quoted are not forgotten with them.
    if(!notes)forgottenMessages(db,forgottenSources);
    // the worker sets both statuses together, so the indexed lexical probe answers (memory_projection_pending); a job still running is pending too
    const cleanup=pending||Boolean(db.prepare("SELECT 1 FROM memory_projection_receipts WHERE lexical_status='delete-pending' LIMIT 1").get());
    return {status:"excluded" as const,deletionEpoch:epoch,derivedCleanup:cleanup?"pending" as const:"complete" as const,externalHistory:"already-delivered provider text cannot be erased",originals:"retained outside memory; supporting source revisions and automatic reimport excluded"};
  }));
  return {result,pending};
}

/** The most a status figure counts before it reads "1,000+": a limited count through an index, never a scan. */
export const MEMORY_COUNT_CAP=1000;
/** The worker sets both statuses together, so the indexed lexical probe (memory_projection_pending) answers for both. */
export function memoryDeletionStatus() {
  const n=Number(database().prepare("SELECT count(*) AS n FROM (SELECT 1 FROM memory_projection_receipts WHERE lexical_status='delete-pending' LIMIT ?)").get(MEMORY_COUNT_CAP+1)!.n);
  return {pending:Math.min(n,MEMORY_COUNT_CAP),more:n>MEMORY_COUNT_CAP};
}
