import { withFluxThread } from "../flux-page.ts";
import { learningDeletionEpoch } from "./deny.ts";
import { sourcesOfForgottenItems } from "./forget-siblings.ts";
import { PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import { isLearnableSource } from "./learnable.ts";
import { recordLearningEvent } from "./learning-ledger.ts";
import { learningSourceBot,learningWriteDecision,learningEvidenceScopes } from "./learning-guard.ts";
import { holdsForgottenPhrase } from "./forgotten-phrases.ts";
import { withBotLearningFolder } from "./learning-folder.ts";
import { readMemoryEvolutionPolicy } from "./evolution-policy.ts";
import { createHash, randomUUID } from "node:crypto";
import { database, transaction } from "../database.ts";
import { LEARNING_HTTP_TIMEOUT_MS } from "./learning-pause.ts";
import { extractCandidates, extractionArm, groundMemoryClaim, ownerLocalIso, type MemoryExtractionCandidate, type ReservationRecord, type TextOnlyExtractor } from "./extract.ts";
import { MemorySendFenced, learningGate, recordDigest, sampleLearningFence, sourceDigest } from "./learning-send.ts";
import { SLICE_ATTEMPT_LIMIT, SLICE_CALL_GUARD, SLICE_CALL_LIMIT_REASON, SLICE_CUT_OFF_ARMS, type SkippedSlice, type SliceCutOff } from "../../shared/memory-learning-contract.ts";
import type { DatabaseSync } from "node:sqlite";
import { activateGroundedMemory } from "./automatic-learning.ts";
import { readMemoryLearning } from "./learning-policy.ts";
import { threadCheckpointId, unsettledIntention } from "./checkpoints.ts";
import { OWNER_CHECKPOINT_DISPOSED, THREAD_MARKERS, threadDebtMarker } from "./checkpoint-debt.ts";
import { LineageAllowance, prepareLineageCache, sendReplaySchema, sourceIsWithheldMessage, sourceAwaitsProof } from "./replay-lineage.ts";
import { enqueueProcedureCorrectionReview } from "./procedure-review.ts";
import { revokeRecordDisclosures } from "./revocation.ts";
import { heldStep } from "../observe.ts";
import { isBgDeferred } from "../bg-admission.ts";
import { ioGrantSnapshot } from "../io-meter.ts";
import { logSwallowed } from "./worker-log.ts";
import { denyLookup, lineageLive, memoryLookup } from "./deny-read.ts";
import { memoryRefKey, type LineageVerdict } from "./lineage-types.ts";
import { inheritEdge } from "./revoke-commit.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { sanitizeDisplayTextUnit } from "../transcript-page.ts";
import { redactSecretsInText } from "../redact.ts";
import { ensureScope } from "./policy.ts";
import { memoryState } from "./repository.ts";
import { evidenceEmailDerived } from "./email-derived.ts";
import { fenceEmailDerived } from "../email/external-marks.ts";
import { memcoreOn } from "../memcore/door.ts";

type Handle={sourceId:string;revision:number;startByte:number;endByte:number};
/** Write-time (S4): what the consolidator may read of a source now. The source by its marks (deny_memory, tombstones, denied place, the
 * pending scope window); a captured message also by its line (denyLookup, content reader) once write-time lineage is written on this file.
 * "checking" defers the source (tried again later), "withheld" leaves it out; neither gives its words to the extractor. */
export function writetimeSourceState(source:Record<string,unknown>):LineageVerdict["state"]{
  const db=database();
  const ref={kind:"source" as const,id:String(source.id),version:Number(source.revision),scopeId:String(source.scope_id)};
  let state=memoryLookup(db,[ref],{audience:null}).get(memoryRefKey(ref))?.state??"checking";
  if(state==="shown"&&typeof source.thread_id==="string"&&typeof source.message_id==="string"&&lineageLive(db)){
    const line=denyLookup(db,{threadId:source.thread_id,lines:[{messageId:source.message_id,author:source.speaker==="owner"||source.speaker==="user"?"owner":"generated"}]},{audience:null}).get(source.message_id);
    state=line?.state??"checking";
  }
  return state;
}
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
/** A caller that bounds its synchronous work (maxPayloadBytes: the terminal capture on the serving thread) covers at most this many other
 * owed jobs of the thread; past it the roll is deferred whole to the controller, whose roll covers them all (E3). */
const CHECKPOINT_BOUNDED_COVER=64,BOUNDED_RANGE=4096;
/** The controller's roll covers at most this many owed jobs per transaction (FABLE/ASTRA memv2-E-fable e61c79df49 High, the same roll here:
 * one transaction over a whole backlog could pass the background write grant, io-budget.ts, roll back in full and be retried for ever).
 * A larger debt is rolled oldest first, one chunk per pass, the thread's marker kept for the rest (CHECKPOINT_CHUNK_REASON).
 * q1025-ckptchunk: this is the most a chunk covers, not a size it always fits: a long thread's publications spread a chunk's writes over
 * many pages, and the one native write grant a roll runs under (io-budget.ts, at most 1 MiB charged per WAL frame) refused 512 whole, every
 * pass. A refused roll halves its thread's next chunk (rollChunks below), down to one job. */
const CHECKPOINT_ROLL_CHUNK=512;
/** The chunk the controller's roll covers for a thread (checkpoint family) whose roll the grant refused: half the jobs that roll covered,
 * kept while that thread's debt is rolled, removed once a roll finishes it (q1025-ckptchunk r3, MAIN-RULING 2026-12-05T01:38:47Z). Other
 * threads roll CHECKPOINT_ROLL_CHUNK. */
const rollChunks=new Map<string,number>();
/** A roll that covered one chunk of a larger debt: committed, the thread still owes, its marker drives the next pass (worker-controller.ts). */
export const CHECKPOINT_CHUNK_REASON='checkpoint-chunk';
function completedSource(jobId:string){
  const row=database().prepare(`SELECT j.status,j.cursor,s.*,length(CAST(json_extract(v.payload,'$.text') AS BLOB)) AS bytes,COALESCE(json_extract(v.payload,'$.occurredAt'),v.created_at) AS occurred_at
    FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision
    JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
    WHERE j.id=? AND j.stage='capture'`).get(jobId);
  if(!row||row.status!=="complete"||row.state!=="active"||row.cursor!==row.bytes)throw new Error("MEMORY_COMPLETED_SOURCE_REQUIRED");
  if(database().prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(row.id,row.revision))throw new Error("MEMORY_SOURCE_UNAVAILABLE");
  return row;
}
function checkpointEvidence(handle:Handle,scopeId:string,pending?:{checking:boolean;withheldOwners?:Set<string>},maxPayloadBytes?:number){
  const db=database();
  if(maxPayloadBytes!==undefined){
    const size=db.prepare('SELECT octet_length(payload) AS bytes FROM memory_source_versions WHERE source_id=? AND revision=?').get(handle.sourceId,handle.revision);
    if(Number(size?.bytes)>maxPayloadBytes){if(pending)pending.checking=true;return null;}
  }
  const source=db.prepare(`SELECT s.*,substr(CAST(json_extract(v.payload,'$.text') AS BLOB),?,?) AS excerpt
    FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
    WHERE s.id=? AND s.revision=? AND s.state='active' AND s.scope_id=?
    AND EXISTS(SELECT 1 FROM memory_jobs j WHERE j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.status='complete'
      AND j.cursor=length(CAST(json_extract(v.payload,'$.text') AS BLOB)))`).get(handle.startByte+1,handle.endByte-handle.startByte,handle.sourceId,handle.revision,scopeId);
  if(!source||source.kind==="turn"||db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(handle.sourceId,handle.revision))return null;
  // q1024-forgettool r12 real Claude turn (locker): a line kept for a sibling memory after a words forget still holds the forgotten bytes;
  // a new checkpoint never quotes it (the rule readable.ts applies when it reads one), or X is stored again in an active row
  if(sourcesOfForgottenItems(db,[handle.sourceId]).size)return null;
  // A cancelled intention is not a completed effect; the same rule governs current recall.
  if((source.kind === "tool-outcome" || source.kind === "activity") && source.outcome === "failed")return null;
  if(unsettledIntention(db,source))return null;
  // A reply withheld from bots (replay-lineage.ts) is not carried forward
  // either: the next checkpoint is rebuilt without it.
  if(sourceIsWithheldMessage(LineageAllowance.tool(),source)){
    if(source.speaker==="owner"||source.speaker==="user")pending?.withheldOwners?.add(handle.sourceId);
    return null;
  }
  // "checking" is a revoke still being marked (a pending window), not a verdict: the roll waits for it (below) instead of dropping this evidence
  const verdict=writetimeSourceState(source);
  if(verdict!=="shown"){if(verdict==="checking"&&pending)pending.checking=true;return null;}
  const bytes=source.excerpt as Uint8Array;
  if(bytes.length!==handle.endByte-handle.startByte||bytes.length===0)return null;
  let text:string;try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{return null;}
  return {handle,text,speaker:String(source.speaker),outcome:String(source.outcome)};
}

/** Invoke once after an accepted complete capture publication, never on raw events.
 * Maintains at most four direct original-source references; never summarizes an
 * earlier summary, deletes source evidence, promotes authority, or writes pins.
 */
export function refreshMemoryCheckpoint(completedJobId:string,options:{maxPayloadBytes?:number}={}){
  // D4 (lane q1025-memraw-cutover): with the 1.0.25 core switched on no checkpoint is published into the old store, from any caller (the
  // worker's debt, a debt kept from before the switch, terminal capture, recent catch-up); deferred, so no caller runs the derived work either
  if(memcoreOn())return {status:'deferred' as const,reason:'memcore-on'};
  return heldStep("memory.checkpoint", () => refreshMemoryCheckpointUnheld(completedJobId,options.maxPayloadBytes)); }
function refreshMemoryCheckpointUnheld(completedJobId:string,maxPayloadBytes?:number){
  // q1025-ckptchunk: a roll the native write grant refused was rolled back whole (io-budget.ts finishGrant). It is logged, never swallowed,
  // and rethrown as before: the pass ends with one refused write, never a retry under a fresh grant. The thread's next controller roll (its
  // next pass) covers half the jobs this one did. A bounded roll (never chunked) or a refusal that is not the grant's is unchanged.
  // without the native meter no grant runs (io-budget.ts beginBgGrant throws first) and nothing here may make a refresh need it (ASTRA r3 pass 1)
  const grantRefused=()=>{try{return ioGrantSnapshot().refusedWrites;}catch{return null;}};
  const refused=grantRefused(),roll:{family?:string;covered?:number}={};
  try{
    const outcome=rollCheckpoint(completedJobId,maxPayloadBytes,roll);
    if(maxPayloadBytes===undefined&&roll.family!==undefined&&outcome.reason!==CHECKPOINT_CHUNK_REASON)rollChunks.delete(roll.family);
    return outcome;
  }catch(error){
    if(isBgDeferred(error)&&refused!==null&&grantRefused()!==refused){
      logSwallowed("capture","MEMORY_CHECKPOINT_CHUNK_REFUSED");
      if(maxPayloadBytes===undefined&&roll.family!==undefined&&roll.covered!==undefined)rollChunks.set(roll.family,Math.max(1,roll.covered>>1));
    }
    throw error;
  }
}
function rollCheckpoint(completedJobId:string,maxPayloadBytes:number|undefined,roll:{family?:string;covered?:number}):
  {status:'deferred';reason:string;checkpointId?:undefined;version?:undefined;covered?:string[]}|{status:'updated'|'unchanged';checkpointId:string;version:number;reason?:undefined;covered?:string[]}{
  // its evidence is judged inside a transaction: the lineage verdict cache can serve there once it is current
  prepareLineageCache();
  // M20 (MAIN-RULING :21384): the roll is judged first on a read snapshot, where every write statement is refused (ROLL_WRITES). A roll that
  // writes nothing (evidence still being checked, a revoke's pending window) ends there and never takes the write lock; one that must write
  // is rolled again whole under the lock, which re-judges what it read. A caller's own transaction keeps its one roll.
  const connection=database();
  if(!connection.isTransaction){
    connection.exec("BEGIN");
    try{return judge(readOnlyRoll(connection));}
    catch(error){if(error!==ROLL_WRITES)throw error;}
    finally{if(connection.isTransaction)connection.exec("ROLLBACK");}
  }
  return transaction(judge);
  function judge(db:DatabaseSync){
    if(!['capture','active'].includes(memoryState().mode))throw new Error('MEMORY_DISABLED');
    if(maxPayloadBytes!==undefined){
      const size=db.prepare('SELECT octet_length(v.payload) AS bytes FROM memory_jobs j JOIN memory_source_versions v ON v.source_id=j.source_id AND v.revision=j.source_revision WHERE j.id=?').get(completedJobId);
      if(Number(size?.bytes)>maxPayloadBytes)return {status:'deferred' as const,reason:'evidence-checking'};
    }
    const source=completedSource(completedJobId);
    // every debt marker of the thread: the roll below covers the jobs from the lowest start on, so each goes once it is done
    const readThreadMarkers=()=>typeof source.thread_id==='string'&&source.thread_id?db.prepare(`SELECT b.id,CASE WHEN octet_length(b.intent)<=4096 THEN json_extract(b.intent,'$.from') END AS from_at,j.rowid AS at
      ${THREAD_MARKERS}`).all(String(source.scope_id),source.thread_id,source.thread_id,source.thread_id):[];
    /** Where a marker's debt starts: its `from`, never past its own job (a marker whose `from` cannot be read starts at its job). */
    const markerStart=(marker:Record<string,unknown>)=>Number.isSafeInteger(marker.from_at)?Math.min(Number(marker.from_at),Number(marker.at)):Number(marker.at);
    const threadMarkers=readThreadMarkers();
    // M20 (ASTRA r17 High): a debt row is deleted or disposed only when it is there, so a retry of a settled job writes nothing (no write lock)
    const publishedResult=<T extends {status:'updated'|'unchanged';covered?:string[]}>(result:T,ownWithheld=false)=>{
      const own='checkpoint-debt:'+completedJobId;
      if(!ownWithheld&&db.prepare('SELECT 1 FROM memory_scope_bindings WHERE id=?').get(own))
        db.prepare('DELETE FROM memory_scope_bindings WHERE id=?').run(own);
      if(result.status==='updated'||'covered' in result)for(const marker of threadMarkers)if(marker.id!==own)
        db.prepare("DELETE FROM memory_scope_bindings WHERE id=? AND subject_id='checkpoint-pending'").run(marker.id);
      return ownWithheld?{status:'deferred' as const,reason:'no-current-completed-evidence',covered:result.covered}:result;
    };
    const noCheckpoint=(reason:string)=>{
      if(db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id=? AND subject_type='system' AND subject_id='checkpoint-pending'").get('checkpoint-debt:'+completedJobId))
        db.prepare("UPDATE memory_scope_bindings SET subject_id='checkpoint-disposition',state='revoked',intent=json_set(intent,'$.disposition',?) WHERE id=? AND subject_type='system' AND subject_id='checkpoint-pending'")
          .run(reason,'checkpoint-debt:'+completedJobId);
      return {status:'deferred' as const,reason};
    };
    if(!source.thread_id)return noCheckpoint('source-has-no-thread');
    const family=threadCheckpointId(String(source.scope_id),String(source.thread_id));
    // a bounded roll (terminal.ts) covers at most CHECKPOINT_BOUNDED_COVER jobs and is never chunked: the controller's chunk is not its own
    const chunk=maxPayloadBytes===undefined?rollChunks.get(family)??CHECKPOINT_ROLL_CHUNK:CHECKPOINT_ROLL_CHUNK;
    roll.family=family;
    // the head is written only when the family has none: an existing one is read, so a roll that changes nothing writes nothing
    const readHead=()=>db.prepare('SELECT * FROM memory_checkpoint_heads WHERE family_id=?').get(family);
    let head=readHead();
    if(!head){db.prepare('INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id) VALUES(?,?,?)').run(family,source.scope_id,source.thread_id);head=readHead()!;}
    // A head move is a derived selection delta, never an authoritative record
    // edit or a P3c change. Maintenance removes the retired candidate by key.
    const retireCandidate=()=>{
      if(!head.record_id)return;
      db.prepare("INSERT INTO memory_recall_changes(kind,object_id,version) VALUES('record',?,?)").run(head.record_id,head.record_version);
      db.prepare("UPDATE memory_projection_receipts SET lexical_status='pending-archive' WHERE record_id=? AND record_version=? AND lexical_status NOT IN ('delete-pending','deleted')").run(head.record_id,head.record_version);
    };
    if(head.state==='archived')return noCheckpoint('owner-archived-checkpoint');
    if(maxPayloadBytes!==undefined&&head.record_id){
      const record=db.prepare('SELECT version,octet_length(text) AS bytes FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1').get(head.record_id);
      const version=record?.version??head.record_version;
      const member=db.prepare('SELECT octet_length(handles) AS bytes FROM memory_checkpoint_members WHERE record_id=? AND record_version=?').get(head.record_id,version);
      if(Number(record?.bytes)>maxPayloadBytes||Number(member?.bytes)>maxPayloadBytes)return {status:'deferred' as const,reason:'evidence-checking'};
      const count=member?db.prepare('SELECT json_array_length(handles) AS n FROM memory_checkpoint_members WHERE record_id=? AND record_version=?').get(head.record_id,version)
        :db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM memory_evidence WHERE record_id=? AND record_version=? LIMIT 5)').get(head.record_id,version);
      if(Number(count?.n)>4)return {status:'deferred' as const,reason:'evidence-checking'};
    }
    const published=db.prepare('SELECT record_id,record_version FROM memory_checkpoint_publications WHERE family_id=? AND job_id=?').get(family,completedJobId);
    if(published){
      // MAIN RULING recall-k: idempotency is identity, never authority. A retry
      // rechecks the exact publication without retargeting or moving a newer head.
      const record=db.prepare('SELECT scope_id,state FROM memory_records WHERE id=? AND version=?').get(published.record_id,published.record_version);
      const ref={kind:'record' as const,id:String(published.record_id),version:Number(published.record_version),scopeId:String(record?.scope_id??source.scope_id)};
      // read on the connection itself, as writetimeSourceState reads: its pending-window summaries and memos are kept per connection, and
      // the read pass's proxy (readOnlyRoll) is not it (ASTRA :21870). The lookup only reads.
      const state=record?.state==='active'?memoryLookup(database(),[ref],{audience:null}).get(memoryRefKey(ref))?.state??'checking':'withheld';
      const pending={checking:state==='checking'};
      const handles=db.prepare('SELECT source_id AS sourceId,source_revision AS revision,start_byte AS startByte,end_byte AS endByte FROM memory_evidence WHERE record_id=? AND record_version=? ORDER BY source_id LIMIT 5').all(published.record_id,published.record_version) as unknown as Handle[];
      let current=state==='shown'&&handles.length>0&&handles.length<=4;
      if(current)for(const handle of handles)if(!checkpointEvidence(handle,ref.scopeId,pending,maxPayloadBytes))current=false;
      if(!current){
        // the head is cleared only while it still names this publication (a newer head is never moved)
        if(!pending.checking&&head.record_id===published.record_id&&head.record_version===published.record_version){
          const cleared=db.prepare('UPDATE memory_checkpoint_heads SET record_id=NULL,record_version=NULL WHERE family_id=? AND record_id=? AND record_version=?').run(family,published.record_id,published.record_version);
          if(cleared.changes)retireCandidate();
        }
        return pending.checking?{status:'deferred' as const,reason:'evidence-checking'}:noCheckpoint('published-evidence-unavailable');
      }
      return publishedResult({status:'unchanged' as const,checkpointId:ref.id,version:ref.version});
    }
    const previous=head.record_id?db.prepare('SELECT * FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1').get(head.record_id):undefined;
    const previousId=previous?String(previous.id):'';
    if(previous?.owner_pinned===1||previous?.assertion==="owner-statement")return noCheckpoint('owner-controlled-checkpoint');
    // Notes the owner forgot are not carried into the next ones: their quotes
    // stay in the room, not in memory (forget.ts, N2).
    const forgotten=previous&&db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?)").get(previousId,previous.version);
    const priorHandles=previous&&!forgotten?db.prepare('SELECT handles FROM memory_checkpoint_members WHERE record_id=? AND record_version=?').get(previousId,previous.version):undefined;
    const handles:Handle[]=priorHandles?JSON.parse(String(priorHandles.handles)):previous&&!forgotten?db.prepare("SELECT source_id AS sourceId,source_revision AS revision,start_byte AS startByte,end_byte AS endByte FROM memory_evidence WHERE record_id=? AND record_version=? ORDER BY source_id").all(previousId,previous.version) as unknown as Handle[]:[];
    // One roll per thread (memv2 E3): every completed job of this thread since its debt started (the lowest `from` of the thread's markers,
    // and this job) that has not published to this family is rolled in this same transaction, in job order, exactly as the one-by-one rolls
    // would have stacked them (each unshifts its own source ahead of the previous members, the first four that pass are kept), so the notes
    // are the same text over one record instead of one per job. The rowid range is read through the table's own b-tree and each source by
    // its key: no payload is read here. A job's words are read only if the walk below reaches it, after its payload's size is checked
    // against a caller's bound; one it never reaches is older than the four kept and can change nothing.
    const ownRowid=Number(db.prepare('SELECT rowid AS n FROM memory_jobs WHERE id=?').get(completedJobId)!.n);
    const from=Math.min(ownRowid,...threadMarkers.map(markerStart));
    // The serving thread's bounded roll reads a bounded range: more than BOUNDED_RANGE jobs written since the debt started (any thread's)
    // or more than CHECKPOINT_BOUNDED_COVER owed ones and it waits whole; the controller's roll covers them all (E3).
    if(maxPayloadBytes!==undefined&&Number(db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM memory_jobs WHERE rowid>=? LIMIT ?)').get(from,BOUNDED_RANGE+1)!.n)>BOUNDED_RANGE)
      return {status:'deferred' as const,reason:'evidence-checking'};
    // a job whose capture covered all its words (its coverage reaches its total): a failed or name-only tool row's born-complete job
    // covered nothing and never owed the checkpoint
    const covered=db.prepare(`SELECT j.id,j.rowid AS at,s.id AS source_id,s.revision,s.kind,
      CASE WHEN s.speaker IN ('owner','user') THEN s.message_id END AS owner_message_id FROM memory_jobs j
      JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision AND s.state='active' AND s.scope_id=? AND s.thread_id=?
      WHERE j.rowid>=? AND j.stage='capture' AND j.status='complete' AND j.id<>? AND json_extract(j.coverage,'$.totalBytes')=j.cursor
      AND NOT EXISTS(SELECT 1 FROM memory_checkpoint_publications p WHERE p.family_id=? AND p.job_id=j.id)
      AND NOT ${OWNER_CHECKPOINT_DISPOSED}
      AND NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=s.id AND (t.revision IS NULL OR t.revision=s.revision))
      ORDER BY j.rowid LIMIT ?`).all(String(source.scope_id),String(source.thread_id),from,completedJobId,family,maxPayloadBytes===undefined?chunk+1:CHECKPOINT_BOUNDED_COVER+1);
    // the serving thread's bounded roll never takes on an unbounded batch: the controller's roll covers it
    if(maxPayloadBytes!==undefined&&covered.length>CHECKPOINT_BOUNDED_COVER)return {status:'deferred' as const,reason:'evidence-checking'};
    // The controller's roll of a debt past one chunk: the oldest `chunk` owed jobs are rolled as one roll of their own, in job
    // order, so the notes stack as one-by-one rolls would. The asked-for job is in it only when it is older than the chunk's last job (the
    // debt driver asks for the marker's job, often the debt's first); otherwise it is newer than all of them and is rolled in a later pass.
    const chunked=covered.length>chunk,nextOwed=chunked?covered[chunk]!:undefined;
    if(chunked)covered.length=chunk;
    roll.covered=covered.length;
    const ownRolled=!chunked||ownRowid<Number(covered[covered.length-1]!.at);
    type Rolled={jobId:string;sourceId:string;revision:number;kind:unknown;rowid:number;ownerMessageId:unknown};
    const rolled:Rolled[]=covered.map(row=>({jobId:String(row.id),sourceId:String(row.source_id),revision:Number(row.revision),kind:row.kind,rowid:Number(row.at),ownerMessageId:row.owner_message_id}));
    if(ownRolled)rolled.push({jobId:completedJobId,sourceId:String(source.id),revision:Number(source.revision),kind:source.kind,rowid:ownRowid,
      ownerMessageId:source.speaker==='owner'||source.speaker==='user'?source.message_id:null});
    rolled.sort((a,b)=>b.rowid-a.rowid);
    const withheldOwners=new Set<string>();
    // A job outside the four quotes still needs terminal judgment if its own send withheld it; read only its keyed exclusion.
    const ownerMessages=rolled.flatMap(row=>typeof row.ownerMessageId==='string'?[row.ownerMessageId]:[]);
    if(ownerMessages.length&&sendReplaySchema(connection)){
      const excluded=new Set(db.prepare(`SELECT e.message_id FROM json_each(?) ids CROSS JOIN send_replay_exclusions e
        WHERE e.thread_id=? AND e.message_id=ids.value`).all(JSON.stringify(ownerMessages),source.thread_id).map(row=>row.message_id));
      for(const row of rolled)if(typeof row.ownerMessageId==='string'&&excluded.has(row.ownerMessageId))withheldOwners.add(row.sourceId);
    }
    const pending={checking:false,withheldOwners};
    /** The handle a rolled job adds (the first 96 bytes of its words, cut at a whole character), read only when the walk reaches it. */
    const rolledHandle=(row:Rolled):Handle|null=>{
      if(row.kind==="turn")return null;
      if(maxPayloadBytes!==undefined){
        const size=db.prepare('SELECT octet_length(payload) AS bytes FROM memory_source_versions WHERE source_id=? AND revision=?').get(row.sourceId,row.revision);
        if(Number(size?.bytes)>maxPayloadBytes){pending.checking=true;return null;}
      }
      const words=db.prepare("SELECT length(CAST(json_extract(payload,'$.text') AS BLOB)) AS bytes,substr(CAST(json_extract(payload,'$.text') AS BLOB),1,96) AS head FROM memory_source_versions WHERE source_id=? AND revision=?").get(row.sourceId,row.revision);
      if(!(Number(words?.bytes)>0))return null;
      const raw=words!.head as Uint8Array;
      let length=raw.length;
      while(length>0){try{new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(0,length));break;}catch{length--;}}
      return length?{sourceId:row.sourceId,revision:row.revision,startByte:0,endByte:length}:null;
    };
    function* candidates():Generator<Handle>{
      for(const row of rolled){const handle=rolledHandle(row);if(handle)yield handle;}
      yield* handles;
    }
    const seen=new Set<string>(),items=[];
    // MAIN-RULING 2026-12-01T08:08:01Z (5): a line holding a phrase the owner had this bot forget is never quoted into a checkpoint again
    const phraseBot=learningSourceBot(String(source.thread_id))?.id;
    for(const handle of candidates()){
      if(seen.has(handle.sourceId))continue;seen.add(handle.sourceId);
      if(db.prepare('SELECT 1 FROM memory_checkpoint_exclusions WHERE family_id=? AND source_id=? AND source_revision=?').get(family,handle.sourceId,handle.revision))continue;
      const item=checkpointEvidence(handle,String(source.scope_id),pending,maxPayloadBytes);if(item&&!holdsForgottenPhrase(db,phraseBot,item.text))items.push(item);
      if(items.length===4)break;
    }
    // Evidence still being checked (a revoke's pending window, 1.0.2 write-time) leaves the checkpoint as it is.
    if(pending.checking)return {status:"deferred" as const,reason:"evidence-checking"};
    // A prior head can stay unchanged while this owner send is withheld. Keep its exact job for the terminal judge instead of publishing it.
    for(const row of rolled){
      if(!withheldOwners.has(row.sourceId))continue;
      const id='checkpoint-debt:'+row.jobId;
      if(db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id=? AND subject_id='checkpoint-disposition'").get(id))continue;
      db.prepare(`INSERT INTO memory_scope_bindings VALUES(?,?,'system','checkpoint-disposition',0,'revoked',?)
        ON CONFLICT(id) DO UPDATE SET subject_id=excluded.subject_id,state=excluded.state,intent=excluded.intent`)
        .run(id,source.scope_id,JSON.stringify({jobId:row.jobId,sourceId:row.sourceId,revision:row.revision,threadId:source.thread_id,from:row.rowid,disposition:'no-current-completed-evidence'}));
    }
    const publishOwn=ownRolled&&!withheldOwners.has(String(source.id));
    const coverIds=covered.filter(row=>!withheldOwners.has(String(row.source_id))).map(row=>String(row.id));
    const publishCovered=(recordId:string,recordVersion:number)=>{for(const id of coverIds){
      db.prepare('INSERT INTO memory_checkpoint_publications VALUES(?,?,?,?)').run(family,id,recordId,recordVersion);
      db.prepare('DELETE FROM memory_scope_bindings WHERE id=?').run('checkpoint-debt:'+id);
    }};
    /** After a chunk: every owed job up to the chunk's last is settled (published, or passed by a chunk with nothing to quote), so the thread's
     * markers start after it; if no marker that can roll is left, the next owed job holds one (the asked-for job, or the job after the chunk
     * when the asked-for job was in it). Committed; the thread still owes. `covered` names the jobs published, for the derived-work hook. */
    const chunkResult=(published:boolean)=>{
      const next=Number(covered[covered.length-1]!.at)+1,done=new Set([...coverIds,...publishOwn?[completedJobId]:[]]);
      if(publishOwn)db.prepare('DELETE FROM memory_scope_bindings WHERE id=?').run('checkpoint-debt:'+completedJobId);
      if(!published)for(const id of coverIds)db.prepare('DELETE FROM memory_scope_bindings WHERE id=?').run('checkpoint-debt:'+id);
      db.prepare(`UPDATE memory_scope_bindings SET intent=json_set(intent,'$.from',?) WHERE subject_type='system' AND subject_id='checkpoint-pending' AND id IN (SELECT value FROM json_each(?))`)
        .run(next,JSON.stringify(threadMarkers.map(marker=>String(marker.id)).filter(id=>!done.has(id.slice(16)))));
      // No chunk is rolled twice (ASTRA memv2-E 6e1ce27049 High): the next pass must start past this one. Any marker of the thread whose
      // start still falls inside the settled range is passed with it, whatever its shape: an older build's refused per-job row (no `from`,
      // so its job's rowid pinned the start), a marker whose own job can never roll (its start is capped at that job), one whose intent is
      // too long to read its `from` (it starts at its job). Its job is settled here or can never roll; a whole roll deletes it so (publishedResult).
      for(const marker of readThreadMarkers())if(markerStart(marker)<next)db.prepare('DELETE FROM memory_scope_bindings WHERE id=?').run(marker.id);
      if(!threadDebtMarker(db,String(source.scope_id),String(source.thread_id))){
        const holder=ownRolled?{id:String(nextOwed!.id),sourceId:String(nextOwed!.source_id),revision:Number(nextOwed!.revision)}:{id:completedJobId,sourceId:String(source.id),revision:Number(source.revision)};
        db.prepare("INSERT OR IGNORE INTO memory_scope_bindings VALUES(?,?,'system','checkpoint-pending',0,'granted',?)")
          .run('checkpoint-debt:'+holder.id,source.scope_id,JSON.stringify({jobId:holder.id,sourceId:holder.sourceId,revision:holder.revision,threadId:String(source.thread_id),from:next}));
      }
      return {status:'deferred' as const,reason:CHECKPOINT_CHUNK_REASON,...published?{covered:[...done]}:{}};
    };
    if(!items.length){
      if(head.record_id!==null||head.record_version!==null)db.prepare('UPDATE memory_checkpoint_heads SET record_id=NULL,record_version=NULL WHERE family_id=?').run(family);
      retireCandidate();
      // a chunk with nothing to quote still settles its jobs and moves the debt past them: the asked-for job is judged in a later pass
      if(chunked)return chunkResult(false);
      return noCheckpoint('no-current-completed-evidence');
    }
    // Built from raw payload excerpts: redacted here so the unchanged test below compares it with the stored (redacted) text.
    const safeEvidence = sanitizeDisplayTextUnit(items.map(item => item.text));
    const text=redactSecretsInText("Working evidence; statements are not fulfilled commitments.\n"+items.map((item,index)=>`${item.speaker==='owner'?'Owner statement':item.speaker==='tool'?'Observed tool outcome':'Assistant hypothesis'} (${item.outcome}): ${JSON.stringify(safeEvidence[index])}`).join("\n"));
    const ordered=items.map(item=>item.handle);
    const previousHandles=previous?db.prepare('SELECT handles FROM memory_checkpoint_members WHERE record_id=? AND record_version=?').get(previousId,previous.version):undefined;
    if(previous?.state==='active'&&previous.text===text&&previousHandles?.handles===JSON.stringify(ordered)){
      if(chunked){if(publishOwn)db.prepare('INSERT INTO memory_checkpoint_publications VALUES(?,?,?,?)').run(family,completedJobId,previousId,previous.version);publishCovered(previousId,Number(previous.version));return chunkResult(true);}
      if(publishOwn)db.prepare('INSERT INTO memory_checkpoint_publications VALUES(?,?,?,?)').run(family,completedJobId,previousId,previous.version);
      publishCovered(previousId,Number(previous.version));
      return publishedResult({status:'unchanged' as const,checkpointId:previousId,version:Number(previous.version),covered:coverIds},!publishOwn);
    }
    const sequence=Number(head.sequence)+1,id=`${family}:${sequence}`,version=1;
    insertMemoryRecord(db,{id,version,scopeId:String(source.scope_id),kind:"checkpoint",text,assertion:"assistant-inference",state:"active",validFrom:Date.now(),createdAt:Date.now()});
    for(const item of items){db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)").run(id,version,item.handle.sourceId,item.handle.revision,item.handle.startByte,item.handle.endByte);inheritEdge(db,{kind:"record",id,version},{kind:"source",id:item.handle.sourceId});}
    db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL)").run(id,version);
    db.prepare('INSERT INTO memory_checkpoint_members VALUES(?,?,?,?,?)').run(family,sequence,id,version,JSON.stringify(ordered));
    if(publishOwn)db.prepare('INSERT INTO memory_checkpoint_publications VALUES(?,?,?,?)').run(family,completedJobId,id,version);
    publishCovered(id,version);
    db.prepare("UPDATE memory_checkpoint_heads SET sequence=?,record_id=?,record_version=?,state='active' WHERE family_id=?").run(sequence,id,version,family);
    retireCandidate();
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    if(chunked)return chunkResult(true);
    return publishedResult({status:"updated" as const,checkpointId:id,version,covered:coverIds},!publishOwn);
  }
}
/** A roll's judge pass (rollCheckpoint): reads run, the first write statement ends the pass (the roll is then rolled under the lock). */
const ROLL_WRITES=new Error("MEMORY_CHECKPOINT_ROLL_WRITES");
function readOnlyRoll(db:DatabaseSync):DatabaseSync{
  const reads=(sql:string)=>/^\s*SELECT\b/i.test(sql)||/^\s*WITH\b/i.test(sql)&&!/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
  return new Proxy(db,{get(target,key){
    if(key==="prepare")return (sql:string)=>{if(!reads(sql))throw ROLL_WRITES;return target.prepare(sql);};
    if(key==="exec")return (sql:string)=>{if(!reads(sql))throw ROLL_WRITES;return target.exec(sql);};
    const value=Reflect.get(target,key,target);
    return typeof value==="function"?value.bind(target):value;
  }});
}

const CONSOLIDATION_CHUNK_BYTES=16*1024;
type OpenCheck = Pick<MemoryExtractionCandidate,"claimType"|"update"> & {id:string;prior?:{id:string;version:number}|null};
interface ConsolidationIntent {
  evolutionPolicyRevision?:string;
  jobId:string;sourceId:string;revision:number;cursor:number;totalBytes:number;
  status:"running"|"partial"|"deferred"|"complete";candidateIds:string[];candidateCount:number;
  generation?:string;expiresAt?:number;retryAfter?:number|null;reason?:string;updatedAt:number;
  /** Per-slice limits (SETTINGS-REDESIGN r3.2): extraction calls and all calls charged for the slice at the cursor, written by the
   * reserve transaction only when a call is admitted (a refusal charges nothing), reset when the cursor moves. */
  extractionAttempts?:number;sliceCalls?:number;
  /** A retry can move a cursor between the main slice, skipped list and retry queue. */
  timeouts?:Record<number,number>;
  /** Words stay in ordinary candidates and their evidence, covered by Forget. A queued retry can park the main cursor. */
  checks?:Record<number,OpenCheck[]>;
  /** Slices given up on after SLICE_ATTEMPT_LIMIT attempts; only an explicit retry-skipped runs one again. */
  skipped?:SkippedSlice[];
  /** Retried slices waiting to run, in press order (Astra L3 r1): the head is the slice in work, and the main `cursor` never moves for
   * them, so a second press never overwrites the first and nothing past them is extracted again. */
  retries?:RetriedSlice[];
  /** Cursors of retried slices that committed: a later press on one answers "done". */
  retried?:number[];
  /** The main slice's counters, set aside while the queue runs and restored when it drains. */
  parked?:{extractionAttempts:number;sliceCalls:number};
  /** The queue's own revision (Astra L3 r2): every change to `retries`, `skipped` or `retried` goes through writeConsolidationIntent, a
   * compare-and-set on it, so a writer holding an older read (a claim that expired while a retry was queued) can never rewrite the queue. */
  queueRevision?:number;
  /** The main slice's cut-off marks (a queued retry keeps its own on its queue entry): kept while it waits for its next attempt and across a
   * restart, dropped when the cursor moves past it (q1026-extractcutoff r24). */
  cutOff?:SliceCutOff[];
}
const queueOf=(intent:Partial<ConsolidationIntent>|null|undefined)=>JSON.stringify([intent?.retries??[],intent?.skipped??[],intent?.retried??[]]);
/** The one writer of a consolidation intent's queue. Compare-and-set: the intent must carry the queueRevision it was read at; a queue
 * change bumps it. Caller owns the transaction. */
function writeConsolidationIntent(db:DatabaseSync,id:string,scope:unknown,intent:ConsolidationIntent){
  const row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);
  const current=row?JSON.parse(String(row.intent)) as ConsolidationIntent:null,revision=Number(current?.queueRevision)||0;
  if((Number(intent.queueRevision)||0)!==revision)throw Object.assign(new Error("MEMORY_CONSOLIDATION_QUEUE_CHANGED"),{status:409});
  const next={...intent,queueRevision:current&&queueOf(current)!==queueOf(intent)?revision+1:revision};
  const subject=next.status==="complete"||next.retryAfter===null?"consolidation":"consolidation-pending";
  if(current)db.prepare("UPDATE memory_scope_bindings SET intent=?,subject_id=? WHERE id=?").run(JSON.stringify(next),subject,id);
  else db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system',?,0,'granted',?)").run(id,scope as string,subject,JSON.stringify(next));
}
interface RetriedSlice{cursor:number;length:number;cutOff?:SliceCutOff[]}
/** Where the slice in work starts and how long it may be: the queue head, or the main cursor. */
function sliceInWork(state:ConsolidationIntent){
  const head=state.retries?.[0];
  return head?{at:head.cursor,size:head.length,head,cutOff:head.cutOff}:{at:state.cursor,size:CONSOLIDATION_CHUNK_BYTES,head:undefined,cutOff:state.cutOff};
}
/** The intent with the slice in work's cut-off marks set: on the queue head for a retried slice, on the intent for the main slice. */
function withCutOff(state:ConsolidationIntent,marks:SliceCutOff[]|undefined):ConsolidationIntent{
  if(!marks?.length)return state;
  const head=state.retries?.[0];
  return head?{...state,retries:[{...head,cutOff:marks},...state.retries!.slice(1)]}:{...state,cutOff:marks};
}
/** The cursor, queue and counters once the slice in work commits or is skipped. */
function afterSlice(state:ConsolidationIntent,length:number):{cursor:number;extractionAttempts:number;sliceCalls:number;retries?:RetriedSlice[];parked?:ConsolidationIntent["parked"];cutOff?:undefined}{
  const head=state.retries?.[0];
  if(!head)return {cursor:state.cursor+length,extractionAttempts:0,sliceCalls:0,cutOff:undefined};
  const retries=state.retries!.slice(1);
  return {cursor:state.cursor,retries,parked:retries.length?state.parked:undefined,
    ...retries.length?{extractionAttempts:0,sliceCalls:0}:{extractionAttempts:state.parked?.extractionAttempts??0,sliceCalls:state.parked?.sliceCalls??0}};
}
/** The learning event text of a skipped slice. */
export const SLICE_SKIPPED_MESSAGE="Could not learn from part of this conversation. Try again";
/** Skips the slice in work: the main cursor moves past it (a retried slice leaves the queue instead), its coordinates are kept, and a learning
 * event offers the retry. Caller owns the transaction. */
/** `cutOff`: the arms the slice was cut off on; the marks stay with the skipped slice and its retries. */
function skipSlice(db:DatabaseSync,source:Record<string,unknown>,state:ConsolidationIntent,length:number,persist:(scope:unknown,intent:ConsolidationIntent)=>unknown,label="attempts",cutOff?:SliceCutOff[]){
  const at=Date.now(),work=sliceInWork(state),skippedAt=work.at,next=afterSlice(state,length),cursor=next.cursor,mark=cutOff??work.cutOff;
  const status=cursor===state.totalBytes&&!next.retries?.length?"complete" as const:"partial" as const;
  const skipped=[...(state.skipped??[]).filter(entry=>entry.cursor!==skippedAt),{cursor:skippedAt,length,reason:"extraction-attempts",at,...mark?.length?{cutOff:mark}:{}}];
  persist(source.scope_id,{...state,...next,status,candidateIds:[],skipped,reason:"slice-skipped",retryAfter:status==="partial"?at:null,updatedAt:at});
  // every skipped slice retries by itself; only a first skip or an owner's own retry says so in the learning feed
  const bindingId=consolidationId(state.jobId),dueId=skipDueId(bindingId,skippedAt),prior=readSkipDue(db,dueId);
  for(const entry of skipped)addSkipDue(db,bindingId,source.scope_id,entry.cursor,at+SKIP_RETRY_MS[0]!);
  if(prior?.auto)writeSkipDue(db,dueId,{...prior,auto:false});
  else recordLearningEvent(db,{kind:"run-completed",scopeId:String(source.scope_id),sourceId:String(source.id),sourceRevision:Number(source.revision),botId:learningSourceBot(String(source.thread_id))?.id,
    detail:{outcome:"slice-skipped",message:SLICE_SKIPPED_MESSAGE,sourceId:String(source.id),cursor:skippedAt,length,retry:{action:"retry-skipped",sourceId:String(source.id),cursor:skippedAt}}});
  const due=readSkipDue(db,dueId);
  try{console.warn(`[memory] slice skipped: reason=${label} attempts=${state.extractionAttempts??0} bytes=${length} run=${due?.run??0} next=${new Date(due?.dueAt??at).toISOString()}`);}catch{/* logging is best effort */}
  db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
  return {status,reason:"slice-skipped",candidateIds:[] as string[],cursor,candidateCount:state.candidateCount,retryAfter:status==="partial"?at:null};
}
const consolidationId=(jobId:string)=>`consolidation:${hash(jobId)}`;
/** A skipped slice's own retry schedule: one row per slice beside the consolidation receipt, so the receipt keeps the shape every build reads.
 * Coordinates only, never text. A row whose slice is settled goes at its next firing, so a stale one costs nothing. */
const SKIP_DUE="consolidation-skip-due",SKIP_CURSOR="consolidation-skip-cursor",SKIP_BACKFILL_ID="skip-due-backfill";
const HOUR_MS=3_600_000,SKIP_RETRY_MS=[HOUR_MS,6*HOUR_MS,24*HOUR_MS,168*HOUR_MS,720*HOUR_MS];
interface SkipDue{bindingId:string;cursor:number;dueAt:number;run:number;auto:boolean}
const skipDueId=(bindingId:string,cursor:number)=>`skip-due:${hash(`${bindingId}:${cursor}`)}`;
function readSkipDue(db:DatabaseSync,id:string){const row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=? AND subject_id=?").get(id,SKIP_DUE);return row?JSON.parse(String(row.intent)) as SkipDue:undefined;}
function writeSkipDue(db:DatabaseSync,id:string,due:SkipDue){db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(due),id);}
function addSkipDue(db:DatabaseSync,bindingId:string,scope:unknown,cursor:number,dueAt:number){
  const due:SkipDue={bindingId,cursor,dueAt,run:0,auto:false};
  db.prepare("INSERT OR IGNORE INTO memory_scope_bindings VALUES(?,?,'system',?,0,'granted',?)").run(skipDueId(bindingId,cursor),scope as string,SKIP_DUE,JSON.stringify(due));
}
const consolidationRows=(db:DatabaseSync,sourceId:string)=>db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.sourceId')=?").all(sourceId);
/** The answer to a `retry-skipped` press: `queued` (added to the source's retry queue now), `already-queued` (an earlier press is
 * waiting or running), `done` (a retry of it already committed). A cursor that was never skipped stays a 404. */
export interface RetrySkippedResult{status:"queued"|"already-queued"|"done";sourceId:string;cursor:number}
/** `retry-skipped`: one more run of SLICE_ATTEMPT_LIMIT attempts for one skipped slice. The entry leaves `skipped` and joins the end of
 * the source's retry queue; the main cursor stays where it is, so every press is kept and each retried slice runs exactly once (a retry
 * that fails three more times is skipped again, and can be pressed again). The source is due now. Caller owns the transaction. */
export function retrySkippedSlice(db:DatabaseSync,sourceId:string,cursor:number):RetrySkippedResult{
  const rows=consolidationRows(db,sourceId).map(row=>({id:String(row.id),intent:JSON.parse(String(row.intent)) as ConsolidationIntent}));
  if(rows.some(({intent})=>intent.retries?.some(entry=>entry.cursor===cursor)))return {status:"already-queued",sourceId,cursor};
  for(const {id,intent} of rows){
    const entry=intent.skipped?.find(item=>item.cursor===cursor);
    if(!entry)continue;
    // a slice in flight commits from what it read at its claim: queueing now would be overwritten by that commit
    if(intent.status==="running"&&typeof intent.expiresAt==="number"&&intent.expiresAt>Date.now())throw Object.assign(new Error("MEMORY_CONSOLIDATION_RUNNING"),{status:409});
    queueSkipped(db,id,intent,entry,0);
    return {status:"queued",sourceId,cursor};
  }
  if(rows.some(({intent})=>intent.retried?.includes(cursor)))return {status:"done",sourceId,cursor};
  throw Object.assign(new Error("MEMORY_SKIPPED_SLICE_UNKNOWN"),{status:404});
}
/** One skipped slice joins the retry queue. `attemptsUsed`: an owner's press gets the full SLICE_ATTEMPT_LIMIT run; an automatic one starts one short. */
function queueSkipped(db:DatabaseSync,id:string,intent:ConsolidationIntent,entry:SkippedSlice,attemptsUsed:number){
  const now=Date.now(),queue=intent.retries??[],cursor=entry.cursor;
  // the first queued slice becomes the slice in work: fresh counters for it, the main slice's own set aside until the queue drains
  const counters=queue.length?{}:{candidateIds:[],extractionAttempts:attemptsUsed,sliceCalls:0,parked:{extractionAttempts:Number(intent.extractionAttempts)||0,sliceCalls:Number(intent.sliceCalls)||0}};
  // an expired claim is revoked here (its generation goes): its later charges count nothing and its commit throws, so it can never
  // write back the queue it read before this press
  const unclaimed={...intent};delete unclaimed.generation;delete unclaimed.expiresAt;
  const next:ConsolidationIntent={...unclaimed,...counters,status:"deferred",retries:[...queue,{cursor,length:entry.length,...entry.cutOff?.length?{cutOff:entry.cutOff}:{}}],skipped:intent.skipped!.filter(item=>item.cursor!==cursor),
    retried:(intent.retried??[]).filter(item=>item!==cursor),reason:"retry-skipped",retryAfter:now,updatedAt:now};
  writeConsolidationIntent(db,id,null,next);
}
/** One due row, decided in its own transaction. Whatever holds the source back holds the retry too: a row only ever pushes itself later. */
function settleSkipDue(db:DatabaseSync,id:string,now:number):number{
  const due=readSkipDue(db,id);
  if(!due||due.dueAt>now)return 0;
  const drop=()=>{db.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run(id);return 0;};
  const later=()=>{writeSkipDue(db,id,{...due,dueAt:now+HOUR_MS});return 0;};
  const row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(due.bindingId);
  if(!row)return drop();
  const intent=JSON.parse(String(row.intent)) as ConsolidationIntent;
  const source=db.prepare("SELECT s.id,s.revision FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE j.id=? AND j.status='complete' AND s.state='active'").get(intent.jobId);
  if(!source||db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(source.id,source.revision))return drop();
  if(intent.retries?.some(item=>item.cursor===due.cursor))return later();
  const entry=intent.skipped?.find(item=>item.cursor===due.cursor);
  if(!entry)return drop();
  const claimed=intent.status==="running"&&typeof intent.expiresAt==="number"&&intent.expiresAt>now;
  const waiting=intent.status==="deferred"&&!(typeof intent.retryAfter==="number"&&intent.retryAfter<=now);
  if(intent.retries?.length||claimed||waiting||!isLearnableSource(db,String(source.id),Number(source.revision)).learnable)return later();
  queueSkipped(db,due.bindingId,intent,entry,SLICE_ATTEMPT_LIMIT-1);
  const run=due.run+1;
  // written with the promotion: a crash cannot run the same step twice
  writeSkipDue(db,id,{...due,run,auto:true,dueAt:now+SKIP_RETRY_MS[Math.min(run,SKIP_RETRY_MS.length-1)]!});
  return 1;
}
/** Slices skipped before retries were automatic: a bounded page each pass, resumable by the immutable id (rowid moves in a VACUUM). */
function backfillSkipDue(db:DatabaseSync){
  const mark=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(SKIP_BACKFILL_ID);
  const state=mark?JSON.parse(String(mark.intent)) as {after:string;done?:boolean}:{after:""};
  if(state.done)return;
  transaction(()=>{
    const page=db.prepare("SELECT id,scope_id,subject_type,subject_id,intent FROM memory_scope_bindings WHERE id>? ORDER BY id LIMIT 256").all(state.after);
    for(const row of page){
      if(row.subject_type!=="system"||(row.subject_id!=="consolidation"&&row.subject_id!=="consolidation-pending"))continue;
      for(const entry of (JSON.parse(String(row.intent)) as ConsolidationIntent).skipped??[])addSkipDue(db,String(row.id),row.scope_id,entry.cursor,Date.now());
    }
    const next=JSON.stringify({after:page.length?String(page[page.length-1]!.id):state.after,done:!page.length});
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system',?,0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent").run(SKIP_BACKFILL_ID,ensureScope("workspace",memoryState().installationId),SKIP_CURSOR,next);
  });
}
/** Skipped slices whose time has come join their source's retry queue, through the same step as an owner's press, so the ordinary claim and
 * every gate on it run next. Called with an extractor in hand, before the pending scan. Bounded like that scan. */
export function promoteDueSkippedSlices(limit=1,now=Date.now()):number{
  const db=database();
  backfillSkipDue(db);
  const statement=db.prepare("SELECT rowid,id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND rowid>? ORDER BY rowid LIMIT 64");
  let rows=statement.all(SKIP_DUE,skipDueScanCursor);
  if(!rows.length){skipDueScanCursor=0;rows=statement.all(SKIP_DUE,0);}
  let promoted=0;
  for(const row of rows){
    skipDueScanCursor=Number(row.rowid);
    if((JSON.parse(String(row.intent)) as SkipDue).dueAt>now)continue;
    promoted+=transaction(()=>settleSkipDue(db,String(row.id),now));
    if(promoted>=limit)break;
  }
  return promoted;
}
let skipDueScanCursor=0;
/** A raised limit applies now: every source deferred for that limit is due at once (`spend-ceiling`: a raised ceiling;
 * `budget-exhausted`: a learning save, which can raise the pace). The claim checks the limit again. Caller owns the transaction.
 * Answers the completed-source job ids it released (the owner's save runs exactly those, index.ts memory configure). */
export function releaseDeferrals(db:DatabaseSync,reason:"spend-ceiling"|"budget-exhausted",now=Date.now()):string[]{
  return db.prepare(`UPDATE memory_scope_bindings SET intent=json_set(intent,'$.retryAfter',?) WHERE subject_type='system' AND subject_id='consolidation-pending'
    AND json_extract(intent,'$.status')='deferred' AND json_extract(intent,'$.reason')=? RETURNING json_extract(intent,'$.jobId') AS jobId`).all(now,reason).map(row=>String(row.jobId));
}
/** fd-deleteaudit-1025 row 6: the owner's message is judged when its turn ends, when its send has an outcome. One captured before its send
 * was submitted was settled withheld. Recent captures can recover after a fenced retry. The dispatch binding also finds the
 * current send behind newer steers. A refused or cancelled send that is still withheld stays settled. */
export function judgeOwnerMessagesAtTurnEnd(threadId:string,sendGeneration?:string){
  const db=database(),now=Date.now(),lineage=LineageAllowance.tool();
  transaction(()=>{
    const captures=`memory_sources s CROSS JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.status='complete'
      WHERE s.speaker IN ('owner','user') AND s.kind<>'turn'`;
    const rows=db.prepare(`SELECT j.id,s.thread_id,s.message_id,s.speaker FROM ${captures} AND s.thread_id=? ORDER BY s.rowid DESC LIMIT 8`).all(threadId);
    if(sendGeneration!==undefined){
      const bound=db.prepare(`SELECT j.id,s.thread_id,s.message_id,s.speaker FROM send_attempt_bindings b
          CROSS JOIN send_attempts a ON a.attempt_id=b.attempt_id AND a.binding_epoch=b.binding_epoch AND a.delivery='submitted'
          CROSS JOIN ${captures} AND b.thread_id=? AND b.generation=? AND a.thread_id=b.thread_id
          AND s.thread_id=b.thread_id AND s.message_id=a.message_id LIMIT 8`).all(threadId,sendGeneration);
      for(const row of bound)if(!rows.some(recent=>recent.id===row.id))rows.push(row);
    }
    for(const row of rows){
      if(sourceIsWithheldMessage(lineage,row))continue;
      db.prepare(`UPDATE memory_scope_bindings SET subject_id='checkpoint-pending',state='granted' WHERE id=? AND subject_type='system'
        AND subject_id='checkpoint-disposition' AND json_extract(intent,'$.disposition')='no-current-completed-evidence'`).run('checkpoint-debt:'+String(row.id));
      db.prepare(`UPDATE memory_scope_bindings SET subject_id='consolidation-pending',intent=json_set(intent,'$.retryAfter',?) WHERE id=? AND subject_type='system'
        AND subject_id='consolidation' AND json_extract(intent,'$.status')='deferred' AND json_extract(intent,'$.reason')='reply-withheld'`).run(now,consolidationId(String(row.id)));
    }
  }, { busyMs: 0, op: "turn-end-learning" });
}

/** Existing metadata supplies bounded restart discovery. The controller owns its
 * timer and global task slot; this function never invokes a model or changes caps. */
export function pendingMemoryConsolidationJobs(limit=4):string[]{
  // D4 (lane q1025-memraw-cutover): with the 1.0.25 core switched on no fact candidate is learned into the old store, so no job is pending
  if(memcoreOn())return [];
  const db=database();
  const count=Math.min(4,Math.max(1,Math.trunc(limit)||1)),now=Date.now();
  // Existing (subject_type,subject_id) index bounds each polling visit to 64
  // pending receipts. Completed receipts are never JSON-scanned by the timer.
  const statement=db.prepare("SELECT rowid,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='consolidation-pending' AND state='granted' AND rowid>? ORDER BY rowid LIMIT 64");
  const start=consolidationScanCursor;
  let rows=statement.all(consolidationScanCursor),wrapped=false;
  if(!rows.length){consolidationScanCursor=0;wrapped=true;rows=statement.all(0);}
  const found:string[]=[];
  const visit=(page:typeof rows)=>{for(const row of page){
    consolidationScanCursor=Number(row.rowid);
    const intent=JSON.parse(String(row.intent)) as ConsolidationIntent;
    if(!(intent.status==="partial"||intent.status==="deferred"&&typeof intent.retryAfter==="number"&&intent.retryAfter<=now||intent.status==="running"&&typeof intent.expiresAt==="number"&&intent.expiresAt<=now))continue;
    if(db.prepare("SELECT 1 FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE j.id=? AND j.status='complete' AND s.state='active'").get(intent.jobId))found.push(intent.jobId);
    if(found.length===count)break;
  }};
  visit(rows);
  // Nothing due after the cursor: wrap once to the rows before it, so due work there waits for no later pass.
  // Cursor rule: the cursor is the FORWARD position reached before wrapping, whether or not the prefix pass finds
  // anything. A found prefix row is returned and handled by the caller, and the forward sweep keeps advancing past
  // page two on later scans, reaching the end and only then restarting from 0; so no later page is starved.
  const forward=consolidationScanCursor;
  if(!found.length&&!wrapped&&start>0){visit(statement.all(0).filter(row=>Number(row.rowid)<=start));consolidationScanCursor=forward;}
  return found;
}
let consolidationScanCursor=0;
/** When a deferred slice is due again. `spend-ceiling`: the server-local 1st of next month (a raise moves it to now,
 * releaseDeferrals); `budget-exhausted` is pacing only, the next minute (a learning save moves it to now). */
export function retryAfter(reason:string,now=Date.now()):number {
  if(reason==="spend-ceiling"){const d=new Date(now);return new Date(d.getFullYear(),d.getMonth()+1,1).getTime();}
  if(reason==="budget-exhausted")return (Math.floor(now/60000)+1)*60000;
  return now+(reason==="extractor-busy"?1000:60000);
}

/** One <=16KiB UTF-8 slice per invocation. Candidates and the absolute cursor
 * commit together; interrupted slices retry without replaying acknowledged ones.
 * Intent retains only this slice's <=20 IDs, keeping its metadata bounded.
 */
export async function consolidateCompletedMemorySource(jobId:string,extractor:TextOnlyExtractor|null,signal:AbortSignal,options:Parameters<typeof consolidateMemorySource>[3]={}){
 // D4 (lane q1025-memraw-cutover): with the 1.0.25 core switched on a completed source teaches the old store nothing (as with no extractor);
 // the idle pass reaches consolidateMemorySource only through pendingMemoryConsolidationJobs, which finds nothing then
 if(memcoreOn())return;
 const db=database(),source=db.prepare("SELECT source_id,source_revision FROM memory_jobs WHERE id=?").get(jobId);
 if(!source)return;
 const gate=isLearnableSource(db,String(source.source_id),Number(source.source_revision));
 if(!gate.learnable||!extractor)return;
 return consolidateMemorySource(jobId,extractor,signal,options);
}
/** Learning from a bot's own words launches a CLI or ACP engine in THAT bot's folder (setLearningBotFolder, the host's lookup of a bot's resolved
 * folder), the same folder its turns use. A source with no bot (a room, the owner's own thread) names none: the host default applies. */
export async function consolidateMemorySource(completedJobId:string,extractor:TextOnlyExtractor|null,signal:AbortSignal,options:{connection?:string|null;reviewOnly?:boolean;budgetGate?:(scopeId:string)=>boolean}={}){
  let botId:string|undefined;
  let threadId:string|undefined;
  try{threadId=String(completedSource(completedJobId).thread_id);botId=learningSourceBot(threadId)?.id;}catch{/* the run below reports a missing source */}
  const run=()=>consolidateSource(completedJobId,extractor,signal,options);
  return withFluxThread(threadId,()=>withBotLearningFolder(botId,run));
}
async function consolidateSource(completedJobId:string,extractor:TextOnlyExtractor|null,signal:AbortSignal,options:{connection?:string|null;reviewOnly?:boolean;budgetGate?:(scopeId:string)=>boolean}={}){
  const db=database(),id=consolidationId(completedJobId);
  const persist=(scope:unknown,intent:ConsolidationIntent)=>writeConsolidationIntent(db,id,scope,intent);
  const budgetSource=completedSource(completedJobId);
  const existing=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);
  const live=existing?JSON.parse(String(existing.intent)):null;
  const skipBudget=live?.status==="complete"||live?.status==="running"&&live.expiresAt>Date.now();
  const budgetAllowed=skipBudget||!isLearnableSource(db,String(budgetSource.id),Number(budgetSource.revision)).learnable||(options.budgetGate?.(String(budgetSource.scope_id))??true);
  // the learning fence counter, sampled before the slice's words are read (memory/learning-send.ts); the claim's own writes are quiet
  const fenceAt=sampleLearningFence();
  const claim=transaction(()=>{
    const source=completedSource(completedJobId),prior=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);
    const saved=prior?JSON.parse(String(prior.intent)):null;
    const state:ConsolidationIntent={evolutionPolicyRevision:saved?.evolutionPolicyRevision??readMemoryEvolutionPolicy().revision,jobId:completedJobId,sourceId:String(source.id),revision:Number(source.revision),cursor:saved?.cursor??0,totalBytes:Number(source.bytes),status:saved?.status??"partial",candidateIds:saved?.candidateIds??[],candidateCount:saved?.candidateCount??saved?.candidateIds?.length??0,updatedAt:Date.now(),
      extractionAttempts:Number(saved?.extractionAttempts)||0,sliceCalls:Number(saved?.sliceCalls)||0,...Array.isArray(saved?.skipped)?{skipped:saved.skipped}:{},
      ...Array.isArray(saved?.retries)?{retries:saved.retries}:{},...Array.isArray(saved?.retried)?{retried:saved.retried}:{},...saved?.parked?{parked:saved.parked}:{},
      ...Number.isSafeInteger(saved?.queueRevision)?{queueRevision:saved.queueRevision}:{},...Array.isArray(saved?.cutOff)?{cutOff:saved.cutOff}:{}};
    if(saved?.checks)state.checks=saved.checks;
    if(saved?.timeouts)state.timeouts=Object.fromEntries(Object.entries(saved.timeouts as Record<string,number>).filter(([,until])=>until>Date.now()));
    if(saved?.status==="complete")return {done:{status:"unchanged" as const,candidateIds:state.candidateIds,cursor:state.totalBytes,candidateCount:state.candidateCount}};
    if(!Number.isSafeInteger(state.cursor)||state.cursor<0||state.cursor>state.totalBytes)throw new Error("MEMORY_CONSOLIDATION_CURSOR_INVALID");
    const work=sliceInWork(state);
    if(work.head&&!(Number.isSafeInteger(work.at)&&work.at>=0&&Number.isSafeInteger(work.size)&&work.size>0&&work.size<=CONSOLIDATION_CHUNK_BYTES&&work.at+work.size<=state.totalBytes))throw new Error("MEMORY_CONSOLIDATION_CURSOR_INVALID");
    if(saved?.status==="running"&&saved.expiresAt>Date.now())return {done:{status:"deferred" as const,reason:"extraction-already-running",candidateIds:[],cursor:state.cursor,candidateCount:state.candidateCount,retryAfter:saved.expiresAt as number}};
    const until=state.timeouts?.[work.at];
    if(until){
      persist(source.scope_id,{...state,status:"deferred",reason:"learning-timeout",retryAfter:until});
      return {done:{status:"deferred" as const,reason:"learning-timeout",candidateIds:[],cursor:state.cursor,candidateCount:state.candidateCount,retryAfter:until}};
    }
    const gate=isLearnableSource(db,String(source.id),Number(source.revision));
    if(!gate.learnable||!budgetAllowed){
      const reason=!gate.learnable?gate.reason:"project-budget-reached",retry=!gate.learnable?null:Date.now()+600000;
      persist(source.scope_id,{...state,status:"deferred",reason,retryAfter:retry});
      return {done:{status:"deferred" as const,reason,candidateIds:[],cursor:state.cursor,candidateCount:state.candidateCount,retryAfter:retry}};
    }
    if(!extractor||source.kind==="turn"||signal.aborted){
      const reason=signal.aborted?"extraction-incomplete":!extractor?"extractor-unavailable":"settlement-is-not-a-fact";
      const nextRetry=source.kind==="turn"?null:retryAfter(reason);
      persist(source.scope_id,{...state,status:"deferred",reason,retryAfter:nextRetry});
      return {done:{status:"deferred" as const,reason,candidateIds:[],cursor:state.cursor,candidateCount:state.candidateCount,retryAfter:nextRetry}};
    }
    // A reply withheld from bots (replay-lineage.ts) is not learned from: its
    // words never go to the extractor and nothing new rests on it.
    const lineage=LineageAllowance.tool();
    const writetime=writetimeSourceState(source);
    if(sourceIsWithheldMessage(lineage,source)||writetime!=="shown"){
      // a reply only unproven for now is tried again, not given up on: the allowance ran out, a large set it rests on is still being proven,
      // or a revoke is still being marked (write-time)
      const unchecked=lineage.hit||writetime==="checking";
      const retry=unchecked||sourceAwaitsProof(lineage,source)?Date.now()+60_000:null;
      persist(source.scope_id,{...state,status:"deferred",reason:unchecked?"reply-unchecked":"reply-withheld",retryAfter:retry});
      return {done:{status:"deferred" as const,reason:unchecked?"reply-unchecked":"reply-withheld",candidateIds:[],cursor:state.cursor,candidateCount:state.candidateCount,retryAfter:retry}};
    }
    const raw=db.prepare("SELECT substr(CAST(json_extract(payload,'$.text') AS BLOB),?,?) AS bytes FROM memory_source_versions WHERE source_id=? AND revision=?").get(work.at+1,work.size,source.id,source.revision)!.bytes as Uint8Array;
    let text:string|undefined,length=raw.length;
    for(let trim=0;trim<=3&&trim<=raw.length;trim++){try{length=raw.length-trim;text=new TextDecoder("utf-8",{fatal:true}).decode(raw.subarray(0,length));break;}catch{/* split code point at the chunk end */}}
    if(text===undefined||!length&&(work.head||state.cursor<state.totalBytes))throw new Error("MEMORY_CONSOLIDATION_UTF8_INVALID");
    // three admitted attempts (across retries and restarts) on this slice: it is skipped, never retried automatically
    // FORGET-SIMPLE S5 (q1024-forgettool): a line an owner-forgotten memory rested on (kept for a sibling, memory_forget) is no extraction input
    if(length&&sourcesOfForgottenItems(db,[String(source.id)]).size)return {done:skipSlice(db,source,state,length,persist)};
    if((state.extractionAttempts??0)>=SLICE_ATTEMPT_LIMIT&&length)return {done:skipSlice(db,source,state,length,persist)};
    const generation=randomUUID(),meta=db.prepare("SELECT policy_revision,deletion_epoch FROM memory_meta").get()!;
    persist(source.scope_id,{...state,status:"running",generation,expiresAt:Date.now()+65000});
    return {source,state,generation,meta,text,length,at:work.at,deletionFence:learningDeletionEpoch(db),learningRevision:readMemoryLearning(db).revision};
  });
  if(claim.done)return claim.done;
  const {source,state,generation,meta,text,length,at,learningRevision}=claim;
  // The slice's words were read after `fenceAt`: every call below has its own gate over it and the held source (by digest), checked and
  // released under the write lock at its send (memory/learning-send.ts), so a Forget, delete or edit that commits while a call waits (an
  // engine queue, an earlier call of this slice) drops it unsent.
  const held={id:String(source!.id),revision:Number(source!.revision),digest:sourceDigest(database(),String(source!.id),Number(source!.revision))};
  // Only a physical send extends the claim. An engine still queuing the words must yield to a newer generation.
  const onAdmit=()=>{
    const updated=db.prepare("UPDATE memory_scope_bindings SET intent=json_set(intent,'$.expiresAt',?) WHERE id=? AND json_extract(intent,'$.generation')=?")
      .run(Date.now()+LEARNING_HTTP_TIMEOUT_MS+5000,id,generation!);
    if(!updated.changes)throw new MemorySendFenced();
  };
  const saveOpen=(checks?:OpenCheck[])=>db.prepare("UPDATE memory_scope_bindings SET intent=json_patch(intent,?) WHERE id=? AND json_extract(intent,'$.generation')=?")
    .run(JSON.stringify({checks:{[at!]:checks??null}}),id,generation!);
  // Commit before release. A crash during dispatch must leave only unsent checks, even for the extraction itself.
  const preSend=(check?:OpenCheck)=>{
    const open=state!.checks?.[at!];
    if(!transaction(()=>saveOpen(open?.filter(item=>item!==check)??[]),{busyMs:0}).changes)throw new MemorySendFenced();
    return ()=>{transaction(()=>saveOpen(open),{busyMs:0});};
  };
  const fence=learningGate("extraction",fenceAt,{sources:[held]},{preSend,onAdmit});
  // A call the fence dropped after its reservation sent nothing: its slice charge is given back before the commit (which a moved
  // generation refuses), so a Forget never costs the slice one of its attempts.
  const unsent={extraction:0,calls:0};
  const tracked=(extraction:boolean)=>{const call={charged:false};const record:ReservationRecord=(chargeDb,spent)=>{call.charged=true;charge(extraction)(chargeDb,spent);};return {call,record};};
  const dropped=(call:{charged:boolean},extraction:boolean)=>{if(!call.charged)return;unsent.calls++;if(extraction)unsent.extraction++;};
  // Every admitted call of this slice is counted on the intent inside its reserve transaction (charged before dispatch, kept across a crash).
  let sliceCalls=state!.sliceCalls??0;
  const charge=(extraction:boolean):ReservationRecord=>chargeDb=>{
    const row=chargeDb.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);if(!row)return;
    const intent=JSON.parse(String(row.intent)) as ConsolidationIntent;if(intent.generation!==generation)return;
    if(extraction)intent.extractionAttempts=(Number(intent.extractionAttempts)||0)+1;
    intent.sliceCalls=sliceCalls=(Number(intent.sliceCalls)||0)+1;
    chargeDb.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(intent),id);
  };
  // Each queued owner retry gets one admitted call through reply backoff. Budget/busy deferrals do not consume it;
  // persisted extractionAttempts does, so later automatic attempts (including after a restart) respect backoff.
  const ownerRetry=!!state!.retries?.length&&(state!.extractionAttempts??0)===0;
  // bot email (5.4): a slice of a source captured from a marked row reaches the extractor fenced, kind email-derived
  const shown=text!.trim()&&evidenceEmailDerived(db,[{sourceId:source.id,revision:source.revision}])?fenceEmailDerived(text!,`source-${String(source.id)}`):text!;
  const extraction=tracked(true);
  // who said it, when and where (H31): the extractor names the subject and dates the fact instead of "the user" on an undated line
  const occurred=Number(source!.occurred_at),context={speaker:String(source!.speaker),...Number.isSafeInteger(occurred)&&occurred>=0?{date:ownerLocalIso(occurred)}:{},...source!.thread_id?{thread:String(source!.thread_id)}:{}};
  const cutOff=sliceInWork(state!).cutOff;
  const resumed=state!.checks?.[at!];
  const result=!resumed&&text!.trim()?await extractCandidates(text!,extractor,signal,readMemoryEvolutionPolicy(state!.evolutionPolicyRevision),extraction.record,{ownerRetry,shown,fence,context,cutOff}):{status:"complete" as const,candidates:[]};
  // the arm the slice's next call would take, read after this one (a pin a cut-off quarantined is flux-fast now)
  const nextArm=extractor?extractionArm(extractor):"";
  if(result.status==="deferred"&&result.reason==="extraction-fenced")dropped(extraction.call,true);
  const currentIntent=()=>{
    const current=db.prepare("SELECT mode,policy_revision,deletion_epoch FROM memory_meta").get()!;
    // a pause no longer moves policy_revision: a pass that began while memory was on writes nothing once it is paused or off
    if(!['capture','active'].includes(String(current.mode)))throw new Error("MEMORY_CONSOLIDATION_REVOKED");
    completedSource(completedJobId);
    const intent=JSON.parse(String(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id)!.intent)) as ConsolidationIntent;
    if(readMemoryLearning(db).revision!==learningRevision||intent.generation!==generation||(Number(intent.queueRevision)||0)!==(Number(state!.queueRevision)||0)||current.policy_revision!==meta!.policy_revision||current.deletion_epoch!==meta!.deletion_epoch||learningDeletionEpoch(db)!==claim.deletionFence||sourceIsWithheldMessage(LineageAllowance.tool(),source!)||writetimeSourceState(source!)!=="shown")throw new Error("MEMORY_CONSOLIDATION_REVOKED");
    return intent;
  };
  const publish=(candidateId:string,claimType:OpenCheck["claimType"],text:string,subject?:string,predicate?:string,support?:{supported:boolean;reason:string},prior?:{id:string;version:number})=>{
    const decision=prior?learningWriteDecision(db,{writer:"correction-supersede",sourceId:String(source!.id),sourceRevision:Number(source!.revision),targetScopeId:String(source!.scope_id),evidenceScopeIds:[...learningEvidenceScopes(db,candidateId,1),...learningEvidenceScopes(db,prior.id,prior.version)],botId:learningSourceBot(String(source!.thread_id))?.id,target:"memory"}):undefined;
    if(prior){
      db.prepare("UPDATE memory_records SET supersedes_id=? WHERE id=? AND version=1").run(prior.id,candidateId);
      db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,1)").run(prior.id,prior.version,candidateId);
      inheritEdge(db,{kind:"record",id:candidateId,version:1},{kind:"record",id:String(prior.id),version:Number(prior.version)});
    }
    const active=activateGroundedMemory(db,candidateId,claimType,support,{connection:options.connection,decision,superseding:Boolean(prior),reviewOnly:options.reviewOnly});
    if(active&&prior){
      const retired=db.prepare("UPDATE memory_records SET state='superseded',valid_to=? WHERE id=? AND version=? AND state='active' AND owner_pinned=0").run(Date.now(),prior.id,prior.version);
      if(retired.changes!==1)throw new Error("MEMORY_CORRECTION_TARGET_CHANGED");
      db.prepare("UPDATE memory_projection_receipts SET lexical_status='pending-archive' WHERE record_id=? AND record_version=?").run(prior.id,prior.version);
      revokeRecordDisclosures(db,"consolidate-supersede",{recordIds:[prior.id,candidateId]});
      recordLearningEvent(db,{kind:"superseded",scopeId:String(source!.scope_id),recordId:candidateId,recordVersion:1,priorId:prior.id,priorVersion:prior.version,sourceId:String(source!.id),sourceRevision:Number(source!.revision),botId:learningSourceBot(String(source!.thread_id))?.id,connection:options.connection});
      enqueueProcedureCorrectionReview(db,candidateId,1);
    }else if(active&&subject&&predicate){
      // a forgotten claim (active with no words until its job) is not a conflict (B2, spec r3 2.4); probed only on subject matches
      const conflict=db.prepare(`WITH matched AS MATERIALIZED (SELECT r.id FROM memory_records r JOIN memory_record_details d ON d.record_id=r.id AND d.record_version=r.version WHERE r.scope_id=? AND r.state='active' AND r.kind NOT IN ${PIP_ALL_KINDS_SQL} AND r.id!=? AND r.text!=? AND d.entities=?)
        SELECT m.id FROM matched m WHERE NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=m.id) LIMIT 1`).get(source!.scope_id,candidateId,text,JSON.stringify([subject,predicate]));
      if(conflict)db.prepare("UPDATE memory_record_details SET claim_status='disputed' WHERE record_id=? AND record_version=1").run(candidateId);
    }
    if(!active&&support&&!db.prepare("SELECT 1 FROM memory_record_details WHERE record_id=? AND confidence_basis IS NOT NULL").get(candidateId))db.prepare("UPDATE memory_record_details SET confidence_basis=? WHERE record_id=? AND record_version=1").run(support.reason,candidateId);
  };
  const finishSlice=(counted:ConsolidationIntent)=>{
    if(counted.checks){
      delete counted.checks[at!];
      if(!Object.keys(counted.checks).length)delete counted.checks;
    }
    const {candidateIds,candidateCount}=counted;
    const next=afterSlice(counted,length!),cursor=next.cursor;
    const status=cursor===state!.totalBytes&&!next.retries?.length?"complete" as const:"partial" as const;
    // a retried slice that committed is remembered, so a later press on it answers "done"
    const retried=counted.retries?.length?{retried:[...(counted.retried??[]).filter(item=>item!==at),at!]}:{};
    if(counted.retries?.length)db.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run(skipDueId(id,at!));
    persist(source!.scope_id,{...counted,...next,...retried,status,candidateIds,candidateCount,retryAfter:status==="partial"?Date.now():null,updatedAt:Date.now()});
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    return {status,candidateIds,cursor,candidateCount,retryAfter:status==="partial"?Date.now():null};
  };
  if(unsent.calls)transaction(chargeDb=>{
    const row=chargeDb.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);if(!row)return;
    const intent=JSON.parse(String(row.intent)) as ConsolidationIntent;if(intent.generation!==generation)return;
    intent.extractionAttempts=Math.max(0,(Number(intent.extractionAttempts)||0)-unsent.extraction);
    intent.sliceCalls=sliceCalls=Math.max(0,(Number(intent.sliceCalls)||0)-unsent.calls);
    chargeDb.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(intent),id);
  });
  const correctionTarget=(subject:string,predicate:string,text:string)=>{
    // B2 (spec r3 2.4): a forgotten fact stays active with no words until its job; the owner saying it again is a new record, never a
    // correction under the forgotten id (no reader would show it). The tombstone probe (an index prefix) runs only on the rows that already
    // match the subject, so it adds nothing per record of the scope (a correlated probe in the scan cost +60% at 200,000 records).
    const prior=db.prepare(`WITH matched AS MATERIALIZED (SELECT r.id,r.version,r.text,r.created_at FROM memory_records r JOIN memory_record_details d ON d.record_id=r.id AND d.record_version=r.version
        WHERE r.scope_id=? AND r.state='active' AND r.owner_pinned=0 AND d.entities=? AND r.kind='fact' AND d.partition!='identity')
        SELECT m.id,m.version,m.text FROM matched m WHERE NOT EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=m.id) ORDER BY m.created_at DESC LIMIT 2`).all(source!.scope_id,JSON.stringify([subject,predicate]));
    const row=prior.length===1?prior[0]:undefined;
    return row&&row.text!==text?row:null;
  };
  const staged=transaction(()=>{
    const intent=currentIntent();
    // the counters as the reserve transactions left them
    // a call that never reached the provider gives back what it charged: a network failure is no mark against the slice
    const refund="noReply" in result&&result.noReply===true;
    const counted:ConsolidationIntent={...state!,extractionAttempts:refund?state!.extractionAttempts??0:Number(intent.extractionAttempts)||0,sliceCalls:refund?state!.sliceCalls??0:Number(intent.sliceCalls)||0};
    if(result.status!=="complete"||signal.aborted){
      const reason=result.status!=="complete"?result.reason:"extraction-incomplete";
      const timeout=reason==="learning-timeout"?Date.now()+HOUR_MS:undefined;
      if(fence.released&&(timeout||signal.aborted||("interrupted" in result&&result.interrupted)))counted.checks=intent.checks;
      if(timeout)counted.timeouts={...counted.timeouts,[sliceInWork(counted).at]:timeout};
      // a cut-off reply is not asked again on the same arm with the same cap: when the next call would go to an arm this slice was cut
      // off on, the slice is skipped now, not after more paid cut-offs (a pin cut off moves the next call to flux-fast, which may still try)
      const cut=("cutOff" in result?result.cutOff:undefined) as SliceCutOff|undefined;
      const marks=cut?[...(cutOff??[]).filter(mark=>mark.arm!==cut.arm),cut].slice(-SLICE_CUT_OFF_ARMS):cutOff;
      if(marks?.length&&length&&marks.some(mark=>mark.arm===nextArm))return skipSlice(db,source!,counted,length!,persist,"cut-off",marks);
      if((counted.extractionAttempts??0)>=SLICE_ATTEMPT_LIMIT&&length)return skipSlice(db,source!,counted,length!,persist,"failure" in result?result.failure:undefined,marks);
      const nextRetry=timeout??("retryAfter" in result?result.retryAfter:undefined)??retryAfter(reason);
      // the marks wait with the slice (OPUS r23 High 1): a pin cut off and resting is not asked again at the same cap once it is back
      persist(source!.scope_id,withCutOff({...counted,status:"deferred",reason,retryAfter:nextRetry,updatedAt:Date.now()},marks));
      return {status:"deferred" as const,reason,candidateIds:[],cursor:state!.cursor,candidateCount:state!.candidateCount,retryAfter:nextRetry,...("waitingFor" in result?{waitingFor:result.waitingFor}:{})};
    }
    if(resumed)return {open:resumed};
    state!.candidateIds=[];
    const open:OpenCheck[]=[];
    const ready:(()=>void)[]=[];
    const phraseBot=learningSourceBot(String(source!.thread_id))?.id;
    for(const candidate of result.candidates){
      // MAIN-RULING 2026-12-01T08:08:01Z (5): background learning never saves a phrase the owner had this bot forget
      if(holdsForgottenPhrase(db,phraseBot,candidate.text))continue;
      const absolute={...candidate,startByte:at!+candidate.startByte,endByte:at!+candidate.endByte};
      const candidateId=`candidate:${hash(JSON.stringify([source!.id,source!.revision,absolute]))}`;state!.candidateIds.push(candidateId);
      const inserted=insertMemoryRecord(db,{id:candidateId,version:1,scopeId:String(source!.scope_id),kind:"fact",text:candidate.text,assertion:"assistant-inference",state:"candidate",validFrom:Date.now(),createdAt:Date.now()},{orIgnore:true});
      if(!inserted.changes)continue;
      state!.candidateCount++;
      db.prepare("INSERT OR IGNORE INTO memory_evidence VALUES(?,1,?,?,?,?)").run(candidateId,source!.id,source!.revision,absolute.startByte,absolute.endByte);
      inheritEdge(db,{kind:"record",id:candidateId,version:1},{kind:"source",id:String(source!.id)});
      const {subject,predicate,claimType,update}=candidate;
      if(subject&&predicate)db.prepare("UPDATE memory_record_details SET entities=? WHERE record_id=? AND record_version=1").run(JSON.stringify([subject,predicate]),candidateId);
      const target=subject&&predicate&&update&&source!.speaker==="owner"?correctionTarget(subject,predicate,candidate.text):null;
      const prior=target?{id:String(target.id),version:Number(target.version)}:null;
      if(prior||(claimType&&claimType!=="inference"&&candidate.text!==candidate.quote)){
        open.push({id:candidateId,claimType,update,prior});
      }else ready.push(()=>publish(candidateId,claimType,candidate.text,subject,predicate));
    }
    // A statement from this slice cannot be the previous fact for another statement in it.
    for(const activate of ready)activate();
    if(!open.length)return finishSlice(state!);
    // Extraction succeeded. Its reservation stays spent, but checking support cannot consume a slice attempt.
    state!.checks={...state!.checks,[at!]:open};
    persist(source!.scope_id,{...intent,...state!,status:"running",generation,sliceCalls,expiresAt:intent.expiresAt});
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    return {open};
  });
  if(!("open" in staged) || !staged.open)return staged;
  const open=staged.open;
  const bytes=Buffer.from(text!);
  let wait:string|undefined;
  for(const check of [...open]){
    const {id:candidateId,claimType,update,prior}=check;
    const row=db.prepare(`SELECT r.text,d.entities,e.start_byte,e.end_byte FROM memory_records r
      JOIN memory_record_details d ON d.record_id=r.id AND d.record_version=r.version
      JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version
      WHERE r.id=? AND r.version=1 AND r.state='candidate' AND r.text<>'' AND e.source_id=? AND e.source_revision=?
      AND NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=r.id)`).get(candidateId,source!.id,source!.revision);
    const close=()=>open.splice(open.indexOf(check),1);
    if(!row||holdsForgottenPhrase(db,learningSourceBot(String(source!.thread_id))?.id,String(row.text))){close();continue;}
    const [subject,predicate]=JSON.parse(String(row.entities));
    const text=String(row.text),quote=bytes.subarray(Number(row.start_byte)-at!,Number(row.end_byte)-at!).toString("utf8");
    // The original fact can still be active after another fact has made the correction ambiguous.
    const currentPrior=()=>{
      if(!prior)return null;
      const match=correctionTarget(subject,predicate,text);
      return match?.id===prior.id&&match.version===prior.version?match:null;
    };
    const previous=currentPrior();
    if((update&&prior===undefined)||(prior&&!previous)){close();continue;}
    const needsSupport=claimType&&claimType!=="inference"&&text!==quote;
    let support:{supported:boolean;reason:string}|undefined,correction:{id:string;version:number}|undefined;
    if(sliceCalls>=SLICE_CALL_GUARD)support={supported:false,reason:SLICE_CALL_LIMIT_REASON};
    else if(previous||needsSupport){
      const records=[{id:candidateId,version:1,digest:recordDigest(db,candidateId,1)}];
      if(prior)records.push({...prior,digest:recordDigest(db,prior.id,prior.version)});
      const call=tracked(false);
      const gate=learningGate("grounding",fenceAt,{sources:[held],records},{
        preSend:()=>preSend(check),
        onAdmit:()=>{
          if(prior&&!currentPrior())throw new MemorySendFenced();
          onAdmit();
        },
      });
      const checked=await groundMemoryClaim({text,quote,claimType:claimType??"owner-statement",speaker:String(source!.speaker),outcome:String(source!.outcome),
        ...previous?{previousClaim:String(previous.text)}:{}},extractor,signal,call.record,gate);
      if(checked.reason==="grounding-fenced"){dropped(call.call,false);wait="extraction-fenced";break;}
      if(checked.reason==="learning-wait"||checked.reason==="grounding-busy-or-cancelled"){wait=checked.reason;break;}
      if(prior&&(checked.reason==="budget-exhausted"||checked.reason==="spend-ceiling"||checked.reason==="extractor-busy")){wait=checked.reason;break;}
      if(checked.reason==="learning-unreachable"){wait=checked.reason;close();continue;}
      if(checked.reason==="learning-timeout"){wait=checked.reason;close();break;}
      if(prior&&checked.entailed===undefined){close();continue;}
      if(prior&&checked.supported)correction=prior;
      if(!previous||checked.supported)support=checked;
      else if(needsSupport)support=checked.entailed?{supported:true,reason:"source-entailment"}:{supported:false,reason:checked.entailed===false?"unsupported-claim":checked.reason};
    }
    close();
    transaction(()=>{
      const intent=currentIntent();
      if(intent.checks?.[at!]?.some(item=>item.id===candidateId))saveOpen(open);
      if(prior&&!currentPrior())return;
      if(db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=1 AND state='candidate' AND text=?").get(candidateId,text))
        publish(candidateId,claimType,text,subject,predicate,support,correction);
    });
    if(signal.aborted)break;
  }
  return transaction(()=>{
    const intent=currentIntent();
    state!.sliceCalls=Number(intent.sliceCalls)-unsent.calls;
    if(!wait&&!signal.aborted)return finishSlice(state!);
    const reason=wait??"extraction-incomplete";
    const nextRetry=reason==="learning-timeout"?Date.now()+HOUR_MS:retryAfter(reason);
    if(reason==="learning-timeout")state!.timeouts={...state!.timeouts,[at!]:nextRetry};
    persist(source!.scope_id,{...state!,status:"deferred",reason,retryAfter:nextRetry,updatedAt:Date.now()});
    return {status:"deferred" as const,reason,candidateIds:state!.candidateIds,cursor:state!.cursor,candidateCount:state!.candidateCount,retryAfter:nextRetry};
  });
}
