import { withFluxThread } from "../flux-page.ts";
import { frozenMemoryWriteOrigin } from "./own-write-context.ts";
import { appendDecision } from '../decision-log.ts';
import { DATA_DIR } from '../config.ts';
import { isDeepStrictEqual } from "node:util";
import { executeServiceSync, type RequestHandle, type ServiceCall, type ServiceExecution } from "../decision/index.ts";
import { MemoryApprovalQueue, producerBase, type ServiceAuthority, type OpenProducerRequest } from "./service-approval.ts";
import { isProjectCloseLesson } from "../project-close.ts";
import { roomRequest } from "../room-requests.ts";
import { executionStore, partitionOfScope } from "../execution-audience.ts";
import { randomUUID, createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { database, isDatabaseBusy, transaction } from "../database.ts";
import { claimMemoryJob, isStaleMemoryPublication, notifyOwnerSave, publishMemoryWork, redriveFailedMemoryJob } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { redactSecretsInText } from "../redact.ts";
import type { MemoryEvidenceHandle } from "../../shared/memory.ts";
import { groundMemoryClaim, type TextOnlyExtractor } from "./extract.ts";
import { learningGate, recordDigest, sampleLearningFence, sourceDigest } from "./learning-send.ts";
import { readMemoryLearning } from "./learning-policy.ts";
import { activateGroundedMemory, holdMemoryCandidate, ownerLearningRefusal, invitedCanonRefusal, type MemoryClaimType } from "./automatic-learning.ts";
import { evidenceEmailDerived, markRecordEmailDerived, recordEmailDerived } from "./email-derived.ts";
import { turnEmailDerived, turnOutsideRead, turnReadOutsideContent } from "../email/external-marks.ts";
import { markRecordOutsideDerived } from "./outside-derived.ts";
import { assertMemoryAccess, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { enqueueProcedureCorrectionReview } from "./procedure-review.ts";
import { isPipKind } from "./pip-kinds.ts";
import { assertOwnerPinsFit, ownerPinUse } from "./bundle.ts";
import { revokeAllDisclosures, revokeRecordDisclosures } from "./revocation.ts";
import { inheritEdge, inheritEdges } from "./revoke-commit.ts";
import { WORKSPACE_OWNER } from "../human-principals.ts";
import { ensureScope } from "./policy.ts";
import { memoryState } from "./repository.ts";
import { ownerNoteId, type LamDatePrecision } from "../../shared/learn-about-me/origin.ts";
import type { LamProvider } from "../../shared/learn-about-me/parse.ts";
import { memoryLookup } from "./deny-read.ts";
import type { LineageReader } from "./lineage-types.ts";
import { ownerDirectChat } from "./disclosures.ts";
import { learningDeletionEpoch, recordForgotten } from "./deny.ts";
export { recordForgotten };
import { closeKeptTwins, insertMemoryRecord } from "./record-write.ts";
import { rememberedMomentsForRecord } from "./memory-moments.ts";

const ownerTickets = new WeakSet<object>();
/** Mint only after the HTTP desktop-authority check; not exposed as an agent tool. */
export function ownerMemoryTicket() { const ticket = Object.freeze({}); ownerTickets.add(ticket); return ticket; }
export function requireMemoryOwner(ticket: object) { if (!ownerTickets.has(ticket)) throw new Error("MEMORY_OWNER_REQUIRED"); }

/** Identity writes have their own bounded imprint/reveal contract. Generic
 * corrections and audience promotion must not silently change that contract. */
export function assertGenericMemoryTarget(db:DatabaseSync,id:string,version:number){
  // I-10: a PIP kind is refused by kind as well as by partition, so no path that
  // forgets to set the partition can reach one through approve, correct, forget or promote.
  const kind=db.prepare("SELECT kind FROM memory_records WHERE id=? AND version=?").get(id,version);
  if(kind&&isPipKind(kind.kind))throw new Error("MEMORY_IDENTITY_WRITE_REQUIRED");
  if(db.prepare("SELECT 1 FROM memory_record_details WHERE record_id=? AND record_version=? AND partition='identity'").get(id,version))throw new Error("MEMORY_IDENTITY_WRITE_REQUIRED");
}

/** Memory screen B2 (spec r3 2.5): no write lands on a forgotten record. A forget leaves the record active until its job's affect step, so
 * a stale second window could otherwise re-pin it (and stop the next turn) or write new words under its id. */
export function assertNotForgotten(db:DatabaseSync,id:string,version?:number){
  if(recordForgotten(db,id,version))throw new Error("MEMORY_NOT_FOUND");
}


/** `validTo` (PEERS 6, routes.ts untilAt) is the until of a bot save, written with the record so a crash never leaves it without its end. */
export function saveMemoryCandidate(text: string, evidence: MemoryEvidenceHandle[], key: string, access: MemoryAccess, claimType?: MemoryClaimType, validTo: number | null = null) {
  return saveCandidate(text,evidence,key,access,claimType,undefined,validTo);
}

/** This authority is available only to a live, server-issued close lesson. */
export function saveProjectCloseLesson(text: string, evidence: MemoryEvidenceHandle[], key: string, access: MemoryAccess, requestId: string, validTo: number | null = null) {
  // The same capture fence every other save runs first (lane D).
  assertMemoryCaptureComplete(evidence,access);
  const db = database();
  const request = roomRequest(db,requestId);
  if (!request || request.state !== 'running' || request.toBotId !== access.botId || (request.targetThreadId ?? request.rootThreadId) !== access.threadId || !isProjectCloseLesson(db,request)) throw new Error('MEMORY_CLOSE_LESSON_REQUIRED');
  const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(access.botId);
  if (!scope) throw new Error('MEMORY_SCOPE_DENIED');
  assertMemoryAccess(access,String(scope.id));
  // Project room evidence may be carried into this member's own candidate,
  // but unrelated private or other-project evidence cannot be relabelled.
  for (const handle of evidence) {
    const source = db.prepare("SELECT s.kind,s.owner_key FROM memory_sources e JOIN memory_scopes s ON s.id=e.scope_id WHERE e.id=?").get(handle.sourceId);
    if (source?.kind !== 'room' || source.owner_key !== request.groupId) throw new Error('MEMORY_PROJECT_EVIDENCE_REQUIRED');
  }
  const lessonKey = createHash('sha256').update(JSON.stringify([request.id,access.botId,key])).digest('hex');
  return saveCandidate(text,evidence,lessonKey,access,undefined,String(scope.id),validTo);
}
function saveCandidate(text: string, evidence: MemoryEvidenceHandle[], key: string, access: MemoryAccess, claimType?: MemoryClaimType, candidateScope?: string, validTo: number | null = null, repeatId?: string) {
  assertMemoryAccess(access);
  if (!text.trim() || text.length > 4096 || !evidence.length || evidence.length > 20 || !/^[\w-]{1,160}$/.test(key)) throw new Error("INVALID_MEMORY_CANDIDATE");
  return transaction(db => {
    assertEvidenceAllowed(db,evidence,access);
    const scopes = new Set<string>();
    for (const handle of evidence) {
      const source = db.prepare("SELECT s.scope_id,s.state,s.revision,s.kind,s.outcome,v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=? WHERE s.id=?").get(handle.revision,handle.sourceId);
      if (!source || source.state !== "active" || source.revision !== handle.revision || (["tool-outcome", "activity"].includes(String(source.kind)) && source.outcome === "failed")) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
      assertMemoryAccess(access,String(source.scope_id)); scopes.add(String(source.scope_id));
      const payload = JSON.parse(String(source.payload));
      if (!Number.isSafeInteger(handle.startByte) || !Number.isSafeInteger(handle.endByte) || handle.startByte < 0 || handle.endByte <= handle.startByte || handle.endByte > Buffer.byteLength(payload.text ?? "")) throw new Error("INVALID_MEMORY_SPAN");
      if (db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(handle.sourceId,handle.revision)) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
    }
    // Cross-scope synthesis must not implicitly expand its audience.
    if (scopes.size !== 1) throw new Error("MEMORY_PROMOTION_REQUIRED");
    const id = memoryCandidateId(access.threadId,key), scope = candidateScope ?? [...scopes][0];
    if (partitionOfScope(scope)?.partition.kind === "general") throw new Error(`Only you can change what ${executionStore()?.bot(access.botId)?.name ?? "this bot"} knows for every team.`);
    const existing = db.prepare("SELECT text,state,scope_id FROM memory_records WHERE id=? AND version=1").get(id);
    const safeText = redactSecretsInText(text);
    const canonical=(rows:unknown[][])=>JSON.stringify(rows.map(row=>JSON.stringify(row)).sort());
    const cited=()=>canonical(evidence.map(h=>[h.sourceId,h.revision,h.startByte,h.endByte]));
    const asked=()=>createHash("sha256").update(cited()).digest("hex");
    const alias=memorySaveAlias(db,id);
    if(alias){
      if(existing || alias.asked!==asked() || !db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=1 AND state='active' AND scope_id=? AND text=? AND (valid_to IS NULL OR valid_to>?)")
        .get(alias.recordId,scope,safeText,Date.now()))throw rememberConflict();
      assertNotForgotten(db,alias.recordId,1);
      assertEvidenceCurrent(db,alias.recordId,1,access);
      return alias.recordId;
    }
    if (existing) {
      const saved=db.prepare("SELECT source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND record_version=1").all(id);
      if(existing.text!==safeText || !["candidate","active"].includes(String(existing.state)) || existing.scope_id!==scope ||
        canonical(saved.map(h=>[h.source_id,h.source_revision,h.start_byte,h.end_byte]))!==cited())throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
    }
    // A repeat may cite a wider span or use a fresh key. It cannot change the saved fact or its audience.
    if (repeatId && (!existing || id === repeatId) && ownerTurnEvidence(access) &&
        db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=1 AND state='active' AND scope_id=? AND text=? AND valid_to IS ? AND (valid_to IS NULL OR valid_to>?)")
          .get(repeatId,scope,safeText,validTo,Date.now())) {
      assertNotForgotten(db,repeatId,1);
      assertEvidenceCurrent(db,repeatId,1,access);
      // Keep the second key and its own evidence fingerprint, even if its quote was wider.
      if(!existing)db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system',?,0,'granted',?)")
        .run("memory-save:"+id,scope,REMEMBER_LEDGER,JSON.stringify({recordId:repeatId,asked:asked()}));
      return repeatId;
    }
    if (id === repeatId) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
    if (existing) return id;
    // NOLIMITS v1 F2 (r4 O4): saved on a marked turn at any level: the outside origin is bound to the record id (data only; kept
    // in the outside store, so it never moves the learning fence)
    if (frozenMemoryWriteOrigin()?.outside ?? (turnOutsideRead(access.threadId) !== null)) markRecordOutsideDerived(db,id,String(scope));
    insertMemoryRecord(db,{id,version:1,scopeId:String(scope),kind:"fact",text:safeText,assertion:"assistant-inference",state:"candidate",validFrom:Date.now(),validTo,createdAt:Date.now()});
    for (const h of evidence) { db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id,h.sourceId,h.revision,h.startByte,h.endByte); inheritEdge(db,{kind:"record",id,version:1},{kind:"source",id:h.sourceId}); }
    // bot email (5.4): a memory saved during a marked turn (it read outside mail or carried a marked row), or quoting a marked row,
    // carries the external-mail origin: held for the owner (automatic-learning.ts) and fenced wherever it is shown later
    if ((frozenMemoryWriteOrigin()?.email ?? turnEmailDerived(access.threadId)) || evidenceEmailDerived(db,evidence)) { markRecordEmailDerived(db,id,String(scope)); holdMemoryCandidate(db,id,"external-mail"); }
    if (!candidateScope) activateGroundedMemory(db,id,claimType);
    return id;
  });
}

/** MEMSAVE-1024: the most 64 KiB capture slices one save drives for all the sources it cites together, and the wall time it may
 * spend on them in all, lock waits included. */
export const SAVE_CAPTURE_SLICES=32, SAVE_CAPTURE_MS=250;
/** MEMSAVE-1024 (field 1.0.23: "Source capture is still pending. Try saving this memory again after capture finishes." for as long
 * as the background budget kept the capture worker out, BG_DEFERRED): a save never waits on the background queue. The capture of a
 * cited source is the worker's own cheap, synchronous step (chunks.ts captureWork, no model), so the save runs it here, for exactly
 * the sources it cites, claimed by job id through the same durable lease and publish fence the worker uses. A job that backed off
 * or that the worker leased and has not published is taken over (the generation moves, so a late publication is fenced as stale).
 * Bounded: every slice started is counted (the one that completes a job too), and every lock wait is given only the time that is
 * left, never the handle's own second. Whatever is still open after it does not refuse the save (see assertMemoryCaptureComplete). */
function captureCitedSourcesNow(jobIds:readonly string[]){
 const owner=`save-${randomUUID()}`,start=performance.now();
 const left=()=>Math.max(0,Math.floor(SAVE_CAPTURE_MS-(performance.now()-start)));
 let slices=0;
 for(const jobId of jobIds){
  while(slices<SAVE_CAPTURE_SLICES&&left()>0){
   slices++;
   try{
    transaction(db=>db.prepare("UPDATE memory_jobs SET retry_at=0,lease_until=0 WHERE id=? AND stage='capture' AND status IN ('pending','partial','deferred','leased')").run(jobId),{op:"save-capture",busyMs:left()});
    const work=claimMemoryJob(owner,Date.now(),undefined,{jobId,busyMs:left()});
    if(!work)break;
    const result=captureWork(work);
    publishMemoryWork(work,owner,result,Date.now(),{busyMs:left()});
    if(result.status==="complete")break;
   }catch(error){
    // "not now" (a held write lock, a source that moved under the claim): the save goes on, the worker finishes this capture later
    if(isDatabaseBusy(error)||isStaleMemoryPublication(error))break;
    throw error;
   }
  }
 }
}
/** A cited source whose capture can no longer complete is refused (400); on the owner's own save, only once the redrive would not revive it. A capture that is only waiting never refuses the save
 * (MEMSAVE-1024, owner turns are never held): it is run now, and if it still could not finish inside the bound the save goes on
 * with the evidence already linked to the source; the worker completes that capture when it next runs. */
export function assertMemoryCaptureComplete(evidence:ReadonlyArray<{sourceId:string;revision:number}>,access:MemoryAccess){
 const db=database(),open:string[]=[];
 for(const h of evidence){
  const source=db.prepare("SELECT scope_id FROM memory_sources WHERE id=? AND revision=? AND state='active'").get(h.sourceId,h.revision);
  if(!source)continue;
  assertMemoryAccess(access,String(source.scope_id));
  const jobs=db.prepare("SELECT id,status FROM memory_jobs WHERE source_id=? AND source_revision=? AND stage='capture'").all(h.sourceId,h.revision);
  if(jobs.some(j=>j.status==="complete"))continue;
  // c13: on the owner's own save a capture that failed for a cause the redrive revives is put back and waited on as one still waiting
  const waiting=jobs.filter(j=>["pending","leased","partial","deferred"].includes(String(j.status))||j.status==="failed"&&ownerTurnEvidence(access)&&redriveFailedMemoryJob(String(j.id)));
  if(!waiting.length)throw Object.assign(new Error("This source cannot be used because its capture did not complete."),{status:400});
  for(const j of waiting)open.push(String(j.id));
 }
 if(open.length)captureCitedSourcesNow(open);
}

/** S4 supplies a verifier-issued service claim. Callers without a live service
 * request retain the automatic-learning BASE path and cannot activate a held
 * candidate by inventing an owner turn. */
export async function saveGroundedMemory(text:string,evidence:MemoryEvidenceHandle[],key:string,access:MemoryAccess,claimType:MemoryClaimType|undefined,extractor:TextOnlyExtractor|null,ownerInvitation?:MemoryEvidenceHandle,options:{budgetGate?:(scopeId:string)=>boolean;authority?:ServiceAuthority;validTo?:number|null;repeatId?:string}={}) {
  if (!options.authority) return rememberedChip(await saveGroundedMemoryBase(text,evidence,key,access,claimType,extractor,ownerInvitation,options));
  if(ownerInvitation&&claimType!=="character-canon")throw Object.assign(new Error("Owner invitations can only support character canon."),{status:400});
  const cited=ownerInvitation?[...evidence,ownerInvitation]:evidence;
  assertMemoryCaptureComplete(cited,access);
  const id=saveCandidate(text,cited,key,access,undefined,undefined,options.validTo??null,options.repeatId);
  if(id===options.repeatId || id!==memoryCandidateId(access.threadId,key))return id;
  if(ownerTurnActivates(id,access))return rememberedChip(id);
  const request=openMemoryRequest(options.authority,access,id,1);
  if(request.baseBranch && request.outcome.kind==='card') {
    // the capture fence above was this save's one capture step (no await lies between it and the base path's own start): not run twice
    await saveGroundedMemoryBase(text,evidence,key,access,claimType,extractor,ownerInvitation,{budgetGate:options.budgetGate,captureFenced:true,validTo:options.validTo??null});
    if(database().prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(id)?.state==='candidate') presentMemoryRequest(request,request.outcome.ref,access,id,1);
    else memoryApprovalQueue().drop(request);
  } else finishMemoryRequest(request,access,id,1);
  return rememberedChip(id);
}
/** q1024-memhonest (PEERS 1): a save that went active now shows the Remembered chip with Undo (memory-moments.ts). */
function rememberedChip(id:string):string{
  try{rememberedMomentsForRecord(database(),id);}catch{/* the chip is optional; the memory is already stored */}
  return id;
}

/** Pause leaves the policy revision unchanged and owner recall can survive an epoch change. Check inside the commit after grounding. */
export function assertGroundedWriteAccess(access: MemoryAccess, scope?: string) {
  assertMemoryAccess(access, scope);
  if (memoryState().mode !== "active") throw new Error("MEMORY_CONTEXT_REVOKED");
}

/** Ground through the configured isolated text-only evaluator. The durable
 * candidate exists before optional synthesis; a changed audience/source/config
 * fences activation, while unavailable synthesis remains honestly provisional. */
async function saveGroundedMemoryBase(text:string,evidence:MemoryEvidenceHandle[],key:string,access:MemoryAccess,claimType:MemoryClaimType|undefined,extractor:TextOnlyExtractor|null,ownerInvitation?:MemoryEvidenceHandle,options:{budgetGate?:(scopeId:string)=>boolean;/** The caller (saveGroundedMemory) already ran the capture fence for this same save. */captureFenced?:boolean;validTo?:number|null}={}){
  if(ownerInvitation&&claimType!=="character-canon")throw Object.assign(new Error("Owner invitations can only support character canon."),{status:400});
  assertMemoryAccess(access);
  const cited=ownerInvitation?[...evidence,ownerInvitation]:evidence;
  if(!options.captureFenced)assertMemoryCaptureComplete(cited,access);
  const id=saveMemoryCandidate(text,cited,key,access,undefined,options.validTo??null);
  // an external-mail memory is already held for the owner (saveCandidate): no grounding, no other reason in its place
  if(recordEmailDerived(database(),id,1))return id;
  // q1024-memhonest (GAPCHECK 8b, PEERS 1): a save with no classification is read as the owner's statement. That is a hint, never authority:
  // it becomes active only on the owner's exact quoted words under the owner's learning policy (activateGroundedMemory), else it waits.
  claimType??="owner-statement";
  if(database().prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(id)?.state==="active")return id;
  const db=database(),learningRevision=readMemoryLearning(db).revision;
  // sampled before the evidence words are read: the support check below is dropped unsent if a Forget, delete or edit commits before
  // its send (memory/learning-send.ts)
  const fenceAt=sampleLearningFence(), deletionAt=learningDeletionEpoch(db);
  if(db.prepare("SELECT supersedes_id FROM memory_records WHERE id=? AND version=1").get(id)?.supersedes_id){transaction(()=>holdMemoryCandidate(db,id,"correction-review"));return id;}
  {
    const reason=ownerInvitation?invitedCanonRefusal(db,evidence,ownerInvitation,access.botId):ownerLearningRefusal(db,cited);
    if(reason){transaction(()=>holdMemoryCandidate(db,id,reason));return id;}
  }
  if(evidence.length!==1)return id;
  const h=evidence[0],source=db.prepare("SELECT s.*,v.payload FROM memory_sources s JOIN memory_source_versions v ON s.id=v.source_id AND s.revision=v.revision WHERE s.id=?").get(h.sourceId)!;
  const quote=Buffer.from(JSON.parse(String(source.payload)).text).subarray(h.startByte,h.endByte).toString("utf8");
  let invitation:string|undefined;
  if(ownerInvitation){
    const invited=db.prepare("SELECT s.*,v.payload FROM memory_sources s JOIN memory_source_versions v ON s.id=v.source_id AND s.revision=v.revision WHERE s.id=? AND s.revision=? AND s.state='active' AND s.speaker='owner'").get(ownerInvitation.sourceId,ownerInvitation.revision);
    if(!invited||invited.scope_id!==source.scope_id)throw new Error("MEMORY_INVITATION_UNAVAILABLE");
    assertMemoryAccess(access,String(invited.scope_id));
    const bytes=Buffer.from(JSON.parse(String(invited.payload)).text);
    if(ownerInvitation.startByte<0||ownerInvitation.endByte>bytes.length||ownerInvitation.endByte<=ownerInvitation.startByte)throw new Error("INVALID_MEMORY_SPAN");
    invitation=bytes.subarray(ownerInvitation.startByte,ownerInvitation.endByte).toString("utf8");
  }
  const needsGrounding=text!==quote||claimType==="character-canon"&&(source.speaker!=="owner"||Boolean(invitation));
  if(needsGrounding&&options.budgetGate&&!options.budgetGate(String(source.scope_id))){transaction(()=>holdMemoryCandidate(db,id,"project-budget-reached"));return id;}
  const support=needsGrounding?await withFluxThread(String(source.thread_id),()=>groundMemoryClaim({text,quote,claimType,speaker:String(source.speaker),outcome:String(source.outcome),ownerInvitation:invitation},extractor,new AbortController().signal,undefined,learningGate("grounding",fenceAt,{records:[{id,version:1,digest:recordDigest(db,id,1)}],sources:[{id:String(source.id),revision:Number(source.revision),digest:sourceDigest(db,String(source.id),Number(source.revision))},...(ownerInvitation?[{id:ownerInvitation.sourceId,revision:ownerInvitation.revision,digest:sourceDigest(db,ownerInvitation.sourceId,ownerInvitation.revision)}]:[])]}))):undefined;
  return transaction(()=>{
    if(learningDeletionEpoch(db)!==deletionAt)throw new Error("MEMORY_CONSOLIDATION_REVOKED");
    assertGroundedWriteAccess(access,String(source.scope_id));assertEvidenceCurrent(db,id,1,access);
    if(readMemoryLearning(db).revision!==learningRevision)throw new Error("MEMORY_CONSOLIDATION_REVOKED");
    if(ownerInvitation){
      const current=db.prepare("SELECT 1 FROM memory_sources WHERE id=? AND revision=? AND state='active' AND speaker='owner'").get(ownerInvitation.sourceId,ownerInvitation.revision);
      if(!current||db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(ownerInvitation.sourceId,ownerInvitation.revision))throw new Error("MEMORY_INVITATION_UNAVAILABLE");
    }
    const activated=activateGroundedMemory(db,id,claimType,support?{...support,ownerInvitation:invitation,ownerInvitationSourceId:ownerInvitation?.sourceId}:undefined,{botId:access.botId,connection:extractor?.learningConnection,reviewOnly:needsGrounding&&extractor?.reviewOnly});
    if(activated&&ownerInvitation){db.prepare("INSERT OR IGNORE INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id,ownerInvitation.sourceId,ownerInvitation.revision,ownerInvitation.startByte,ownerInvitation.endByte);inheritEdge(db,{kind:"record",id,version:1},{kind:"source",id:ownerInvitation.sourceId});}
    // q1024-memhonest (GAPCHECK 8b): a paraphrase no check confirmed waits as "not the owner's exact words", so the bot is told how to save it now
    const reason=!support?"":!support.supported&&support.reason!=="unsupported-claim"&&claimType!=="character-canon"?"paraphrase":support.reason;
    if(!activated&&support&&!db.prepare("SELECT 1 FROM memory_record_details WHERE record_id=? AND confidence_basis IS NOT NULL").get(id))db.prepare("UPDATE memory_record_details SET confidence_basis=? WHERE record_id=? AND record_version=1 AND claim_status='provisional'").run(reason,id);
    return id;
  });
}

/** What the owner decides about an owner pin on the fact a correction replaces. */
export type CorrectionPinChoice = "transfer" | "unpin";
/** `changed`: the target was corrected or replaced after the proposal.
 * `unavailable`: forgotten, archived, missing or an ambiguous derivation. */
export type CorrectionTargetStatus = "current" | "changed" | "unavailable";
export interface CorrectionTargetReview {
  status: CorrectionTargetStatus;
  target: { id: string; version: number; text: string; state: string; ownerPinned: boolean; scopeId: string } | null;
}

/** The exact target version an agent-proposed correction was made against
 * (`supersedes_id` plus its single recorded derivation), or null when the
 * candidate is not a correction proposal. Approval never guesses a target. */
export function readCorrectionTarget(db: DatabaseSync, id: string, version: number): CorrectionTargetReview | null {
  const candidate = db.prepare("SELECT supersedes_id FROM memory_records WHERE id=? AND version=?").get(id,version);
  if (!candidate || typeof candidate.supersedes_id !== "string" || !candidate.supersedes_id) return null;
  const targetId = candidate.supersedes_id;
  const links = db.prepare("SELECT parent_version FROM memory_derivations WHERE child_id=? AND child_version=? AND parent_id=?").all(id,version,targetId);
  if (links.length !== 1) return {status:"unavailable",target:null};
  const row = db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(targetId,Number(links[0].parent_version));
  if (!row) return {status:"unavailable",target:null};
  const target = {id:targetId,version:Number(row.version),text:String(row.text),state:String(row.state),ownerPinned:row.owner_pinned===1,scopeId:String(row.scope_id)};
  const latest = Number(db.prepare("SELECT max(version) AS version FROM memory_records WHERE id=?").get(targetId)?.version);
  const tombstoned = db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?)").get(targetId,target.version);
  // a forgotten target shows no words (Learn about me R5 C2): the same answer as a target that is gone
  if (tombstoned) return {status:"unavailable",target:null};
  if (target.state === "deleted" || target.state === "archived" || target.state === "candidate") return {status:"unavailable",target};
  if (latest !== target.version || target.state !== "active") return {status:"changed",target};
  return {status:"current",target};
}

/** MEMSWEEP-1024: the accesses of a save or correction made in the owner's own typed turn (routes.ts marks them from index.ts ownerDirectLine). */
const ownerTurnSaves=new WeakSet<MemoryAccess>();
/** MEMREMOVE-1024 R2: the owner's own approval or edit in the Memory UI (requireMemoryOwner ticket) judges the owner's own words as the owner's turn does. */
const OWNER_UI=Symbol("owner-ui");
export function markOwnerTurnSave(access:MemoryAccess){ownerTurnSaves.add(access);}
/** Whether a save's evidence may be judged by the last settled view: only in the owner's own direct turn (MAIN-RULING
 * 2026-11-26T20:15:28Z, lineage-types.ts LineageReader.settled), as its recall and replay already are (readable.ts, bundle.ts). Field
 * 1.0.23 on a real store: thousands of revoke jobs stay open for hours after start-up, their pending window covers the bot's scope, and
 * every line the owner wrote after it began read checking:pending here, so every memory_save of the owner's new words was refused
 * MEMORY_EVIDENCE_UNAVAILABLE. */
function ownerTurnEvidence(access?:MemoryAccess|typeof OWNER_UI):boolean{
  return access===OWNER_UI||access!==undefined&&ownerTurnSaves.has(access)&&ownerDirectChat(access.threadId,access);
}
/** MEMREMOVE-1024 R1 (MAIN-RULING simplify R-A): a save or correction proposal of the owner's own direct turn is active at once at every level,
 * as at No limits: no Keep/Discard card and no claim-type, single-evidence, exact-quote or model check. The Learned chip with Undo is its review.
 * Still held: review mode ON (the owner's own switch), a turn marked by outside content, an external-mail record, a correction of a pinned fact (the pin choice). */
function ownerTurnActivates(id:string,access:MemoryAccess):boolean{
  if(!ownerTurnEvidence(access))return false;
  const db=database(),record=db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=1 AND state='candidate'").get(id);
  // a turn that read outside content at any point keeps the card (P6); the mark a recalled memory leaves ("memory", a corrected fact
  // included) does not, but a "memory" first mark never hides a later web, tool, file or bot source
  const outside=frozenMemoryWriteOrigin()?.outside??turnReadOutsideContent(access.threadId);
  if(!record||readMemoryLearning(db).reviewMode||outside||recordEmailDerived(db,id,1)||readCorrectionTarget(db,id,1)?.target?.ownerPinned)return false;
  transaction(db=>{assertMemoryAccess(access);assertEvidenceCurrent(db,id,1,access);});
  applyMemoryApproval(id,1,{},access);
  return true;
}
export function activateOwnerTurnProposal(id:string,access:MemoryAccess):boolean{return ownerTurnActivates(id,access);}
/** A text line the owner wrote and sent in person (origin attended or channel, the rule of learnable.ts isLearnableSource). capture.ts gives
 * speaker 'owner' to every user-role line of the owner's thread, an automation's or an unproven one included: those are not the owner's words. */
function ownerAttendedLine(db:DatabaseSync,sourceId:string):boolean{
  const source=db.prepare("SELECT v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.speaker='owner' AND s.kind='text'").get(sourceId);
  if(!source)return false;
  let origin:unknown;
  try{origin=JSON.parse(String(source.payload)).origin;}catch{return false;}
  if(origin===undefined||origin===null){
    const binding=db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='source-origin' AND subject_id=? AND state='granted'").get(sourceId);
    try{origin=binding?JSON.parse(String(binding.intent)):null;}catch{return false;}
  }
  const kind=(origin as {kind?:unknown}|null)?.kind;
  return kind==="attended"||kind==="channel";
}
const STRICT_EVIDENCE:LineageReader={audience:null,ownFlag:true}, SETTLED_EVIDENCE:LineageReader={audience:null,ownFlag:true,settled:true};
/** Durable source denies and pending lineage apply even while source cleanup has not changed its active state. In the owner's own
 * direct turn, a line the OWNER wrote is judged by the settled view: a revoke walk still in flight is no verdict for the owner's own
 * words, while durable denies, tombstones and the owner's own flag still refuse them. Every other line (a bot's reply, a tool outcome,
 * anything that may restate what is being forgotten) and every other save (rooms, outside input, automations, background learning)
 * keeps every pending window. */
function assertEvidenceAllowed(db: DatabaseSync, handles: ReadonlyArray<{sourceId:string;revision:number}>, access?: MemoryAccess|typeof OWNER_UI) {
  const ownerTurn=ownerTurnEvidence(access);
  const ownerWords=(sourceId:string)=>ownerTurn&&ownerAttendedLine(db,sourceId);
  const strict:Array<{kind:"source";id:string;version:number}>=[],settled:typeof strict=[];
  for(const h of handles)(ownerWords(h.sourceId)?settled:strict).push({kind:"source",id:h.sourceId,version:h.revision});
  for(const [refs,reader] of [[strict,STRICT_EVIDENCE],[settled,SETTLED_EVIDENCE]] as const) {
    if(!refs.length)continue;
    for(const verdict of memoryLookup(db,refs,reader).values()) {
      if(verdict.state!=="shown")throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
    }
  }
}
/** Evidence must still be exactly what the owner reviewed: active sources at
 * the recorded revision, not tombstoned, spans inside the stored text. */
function assertEvidenceCurrent(db: DatabaseSync, id: string, version: number, access?: MemoryAccess|typeof OWNER_UI) {
  const handles = db.prepare("SELECT source_id,source_revision,end_byte FROM memory_evidence WHERE record_id=? AND record_version=?").all(id,version);
  if (!handles.length) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
  assertEvidenceAllowed(db,handles.map(h=>({sourceId:String(h.source_id),revision:Number(h.source_revision)})),access);
  for (const handle of handles) {
    const source = db.prepare("SELECT s.state,s.revision,v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=? WHERE s.id=?").get(handle.source_revision,handle.source_id);
    if (!source || source.state !== "active" || source.revision !== handle.source_revision) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
    if (db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(handle.source_id,handle.source_revision)) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
    const text = JSON.parse(String(source.payload)).text;
    if (typeof text !== "string" || Number(handle.end_byte) > Buffer.byteLength(text)) throw new Error("MEMORY_EVIDENCE_UNAVAILABLE");
  }
}

/** Owner approval of an agent-proposed correction (audit C1, decision U-16):
 * validate the exact recorded target version, revalidate the candidate's
 * evidence, then supersede only that target and activate the replacement in
 * one transaction. A pinned target needs an explicit transfer/unpin choice. */
export function approveCorrection(db: DatabaseSync, record: Record<string, unknown>, review: CorrectionTargetReview, options: {pin?: boolean; scopeId?: string; correctionPin?: CorrectionPinChoice},
  /** MEMSWEEP-1024: the access of the registered memory request that runs this approval (applyRegisteredMemory); OWNER_UI for the owner's own UI approval (R2); absent everywhere else (strict). */
  access?: MemoryAccess|typeof OWNER_UI) {
  // A correction replaces one reviewed fact in its own audience. Promotion and
  // an implicit pin flag are separate owner decisions, never folded in here.
  if (options.pin !== undefined || (options.scopeId !== undefined && options.scopeId !== record.scope_id)) throw new Error("MEMORY_CORRECTION_OPTIONS_INVALID");
  if (options.correctionPin !== undefined && options.correctionPin !== "transfer" && options.correctionPin !== "unpin") throw new Error("MEMORY_CORRECTION_OPTIONS_INVALID");
  if (!review.target || review.status === "unavailable") throw new Error("MEMORY_CORRECTION_TARGET_UNAVAILABLE");
  if (review.status === "changed") throw new Error("MEMORY_CORRECTION_TARGET_CHANGED");
  const target = review.target;
  assertGenericMemoryTarget(db,target.id,target.version);
  // B2 (spec r3 2.5): neither the correction nor the fact it replaces may be a forgotten record
  assertNotForgotten(db,String(record.id)); assertNotForgotten(db,target.id);
  if (target.scopeId !== record.scope_id) throw new Error("MEMORY_CORRECTION_SCOPE_MISMATCH");
  assertEvidenceCurrent(db,String(record.id),Number(record.version),access);
  if (target.ownerPinned && options.correctionPin === undefined) throw new Error("MEMORY_CORRECTION_PIN_CHOICE_REQUIRED");
  // The owner chose for a pin that is no longer there: the review is stale.
  if (!target.ownerPinned && options.correctionPin !== undefined) throw new Error("MEMORY_CORRECTION_PIN_CHANGED");
  const pinUse = target.ownerPinned && options.correctionPin === "transfer" ? ownerPinUse(db,String(record.scope_id)) : undefined;
  const retired = db.prepare("UPDATE memory_records SET state='superseded',valid_to=? WHERE id=? AND version=? AND state='active'").run(Date.now(),target.id,target.version);
  if (retired.changes !== 1) throw new Error("MEMORY_CORRECTION_TARGET_CHANGED");
  // MEMSWEEP-1024 (ASTRA-MEMAUDIT 30): the replaced fact leaves the index as replaced, in the same transaction (as routes.ts and review.ts do)
  db.prepare("UPDATE memory_projection_receipts SET lexical_status='pending-archive' WHERE record_id=? AND record_version=? AND lexical_status IN ('pending','indexed')").run(target.id,target.version);
  const activated = db.prepare("UPDATE memory_records SET state='active',owner_pinned=? WHERE id=? AND version=? AND state='candidate'")
    .run(target.ownerPinned && options.correctionPin === "transfer" ? 1 : 0,String(record.id),Number(record.version));
  if (activated.changes !== 1) throw new Error("MEMORY_VERSION_CONFLICT");
  // The pin moves to the new words: they must fit with the scope's other pins (1.0.4).
  if (pinUse !== undefined) assertOwnerPinsFit(db,String(record.scope_id),pinUse);
  db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
  revokeRecordDisclosures(db,"approve-correction",{recordIds:[target.id,String(record.id)]});
  enqueueProcedureCorrectionReview(db,String(record.id),Number(record.version),{ownerAuthorized:true});
  return String(record.id);
}

export function approveMemory(ticket: object, id: string, version: number, options: {pin?: boolean; scopeId?: string; correctionPin?: CorrectionPinChoice} = {}) {
  requireMemoryOwner(ticket);
  return applyMemoryApproval(id,version,options,OWNER_UI);
}
/** Build the action from the durable candidate, never from the display prose.
 * The source evidence, exact target revision and pin state are part of the
 * registered input as well as the candidate identity and requesting access. */
function requestedMemoryInput(access: MemoryAccess, id: string, version: number) {
  const db=database(), record=db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(id,version);
  if(!record)throw new Error("MEMORY_VERSION_CONFLICT");
  const target=readCorrectionTarget(db,id,version)?.target;
  return {operation:record.supersedes_id?'correction':'save',candidateId:id,version,botId:access.botId,threadId:access.threadId,generation:access.generation,
    scopeId:String(record.scope_id),text:String(record.text),
    evidence:db.prepare("SELECT source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND record_version=? ORDER BY source_id,source_revision,start_byte,end_byte").all(id,version).map(row=>({...row})),
    target:target?{id:target.id,version:target.version,ownerPinned:target.ownerPinned}:null};
}

/** The registered call, including its exact operation, is the authority. This
 * private mutation is shared with the queue's authenticated answer delivery;
 * neither service nor routine claims mint a desktop owner ticket. */
function applyRegisteredMemory(call:ServiceCall,access:MemoryAccess,id:string,version:number):void {
  transaction(db=>{
    const expected=requestedMemoryInput(access,id,version);
    const tool=expected.operation==='correction'?'memory_correction':'memory_save';
    // The decision executor delivers null-prototype objects. Compare exact
    // values after cloning, so an object prototype cannot reject an owner RUN.
    if(call.tool!==tool || !isDeepStrictEqual(structuredClone(call.input),expected))throw new Error("MEMORY_REQUEST_MISMATCH");
    const record=db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(id,version)!;
    if(db.prepare("SELECT max(version) AS version FROM memory_records WHERE id=?").get(id)?.version!==version)throw new Error("MEMORY_VERSION_CONFLICT");
    assertMemoryAccess(access,String(record.scope_id)); assertEvidenceCurrent(db,id,version,access);
    if(record.state==='active')return;
    const target=readCorrectionTarget(db,id,version);
    applyMemoryApproval(id,version,target?.target?.ownerPinned?{correctionPin:'transfer'}:{},access);
  });
}

/** Final deny recheck and at-most-once execution belong to the decision executor. */
export function applyRequestedMemory(handle:RequestHandle,access:MemoryAccess,id:string,version:number):ServiceExecution<void> {
  return executeServiceSync(handle,call=>applyRegisteredMemory(call,access,id,version));
}

// The producer owns this actual durable queue; S4 binds its recovery/reopen and
// synchronous delivery capabilities before recover. A recovery access must be
// freshly revalidated, never deserialized from the saved proof.
const queues=new WeakMap<DatabaseSync,MemoryApprovalQueue>();
// Recovery reader owner: askcards-flake-b; queue delivery/release owner: memory approval queue.
type RecoveryReader={access:MemoryAccess;release:()=>void};
let recoveryAccess:((proof:unknown)=>RecoveryReader|undefined)|undefined;
export function installMemoryApprovalAccess(resolve:(proof:unknown)=>RecoveryReader|undefined):()=>void {
  recoveryAccess=resolve; return ()=>{if(recoveryAccess===resolve)recoveryAccess=undefined;};
}
export function memoryApprovalQueue():MemoryApprovalQueue {
  const db=database();
  let queue=queues.get(db);
  if(!queue) {
    const deliver=(item:import('../decision/index.ts').PendingQueueApproval,answer:import('../decision/index.ts').ApprovalAnswer)=>{
      if(answer.behavior!=='allow')return;
      const reader=recoveryAccess?.(item.proof);
      if(!reader)throw new Error('MEMORY_UNAUTHORIZED');
      const input=item.call.input as {candidateId:string;version:number};
      try { applyRegisteredMemory(item.call,reader.access,input.candidateId,input.version); }
      finally { reader.release(); }
    };
    queue=new MemoryApprovalQueue('memory',undefined,deliver,deliver);
    queues.set(db,queue);
  }
  return queue;
}
export function openMemoryRequest(authority:ServiceAuthority,access:MemoryAccess,id:string,version:number,operation:'save'|'correction'='save'):OpenProducerRequest {
  const input=requestedMemoryInput(access,id,version),tool=operation==='correction'?'memory_correction':'memory_save';
  if(input.operation!==operation)throw new Error('MEMORY_REQUEST_MISMATCH');
  return memoryApprovalQueue().open({authority,ref:`memory-${id}-${version}`,tool,input,
    action:{requestId:`memory-${id}-${version}`,tool,options:['Keep','Discard'],candidateId:id,version,target:input.target},
    view:{title:'This memory needs you before it is used.',subtitle:input.text},base:producerBase(true)});
}
export function presentMemoryRequest(request:OpenProducerRequest,ref:import('../decision/index.ts').ApprovalRef,access:MemoryAccess,id:string,version:number):void {
  memoryApprovalQueue().presentNow(request,ref,(item,answer)=>{
    if(answer.behavior==='allow')applyRegisteredMemory(item.call,access,id,version);
  });
}
export function finishMemoryRequest(request:OpenProducerRequest,access:MemoryAccess,id:string,version:number):void {
  const result=request.outcome.kind==='run'?applyRequestedMemory(request.handle,access,id,version):request.outcome;
  if(result.kind==='refuse')throw new Error(result.message);
  if(result.kind!=='executed')presentMemoryRequest(request,result.ref,access,id,version);
  else if(!request.baseBranch) appendDecision(DATA_DIR,{threadId:access.threadId,botId:access.botId,requestId:request.item.ref,tool:request.item.call.tool,summary:request.item.call.tool,decision:'auto-approved',source:'no-limits'});
}

/** q1024-memrecall (ASTRA-MEMAUDIT NEW 8): an approved record reaches the index worker's queue (projection.ts PENDING) in the
 * same transaction that activates it, on every approval path: the desktop route, service RUN and Keep on the queued card.
 * Without it words still find it, but the helper never embeds it, so a later turn's paraphrase misses it. */
function queueApprovedProjection(db: DatabaseSync, id: string, version: number) {
  // Continuity rows never enter the shared recall index (settings.ts reindex).
  if (isPipKind(db.prepare("SELECT kind FROM memory_records WHERE id=? AND version=?").get(id,version)?.kind)) return;
  db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL) ON CONFLICT(record_id,record_version,index_generation) DO UPDATE SET lexical_status='pending',embedding_status='pending',error=NULL").run(id,version);
}

function applyMemoryApproval(id: string, version: number, options: {pin?: boolean; scopeId?: string; correctionPin?: CorrectionPinChoice}, access?: MemoryAccess|typeof OWNER_UI) {
  const saved = transaction(db => {
    const approved = approveCandidate(db,id,version,options,access);
    queueApprovedProjection(db,approved,approved===id?version:1);
    return approved;
  });
  // q1024-memsearch-fable (MAIN-RULING memint-3 (3)): the owner's own save is indexed now, not by a later background batch.
  notifyOwnerSave(saved,saved===id?version:1);
  return saved;
}
function approveCandidate(db: DatabaseSync, id: string, version: number, options: {pin?: boolean; scopeId?: string; correctionPin?: CorrectionPinChoice}, access?: MemoryAccess|typeof OWNER_UI): string {
    assertNotForgotten(db,id);
    const record = db.prepare("SELECT * FROM memory_records WHERE id=? AND version=? AND state='candidate'").get(id,version);
    if (!record) throw new Error("MEMORY_VERSION_CONFLICT");
    const correction = readCorrectionTarget(db,id,version);
    if (correction) return approveCorrection(db,record,correction,options,access);
    if (options.correctionPin !== undefined) throw new Error("MEMORY_CORRECTION_PIN_CHOICE_INVALID");
    // A candidate was never in a bundle; approving it ends only receipts that
    // somehow cite it (none, in practice). No policy change: who may read
    // what is unchanged.
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
    revokeRecordDisclosures(db,"approve",{recordIds:[id],viaSources:false});
    if (options.scopeId && options.scopeId !== record.scope_id) {
      assertGenericMemoryTarget(db,id,version);
      if (!db.prepare("SELECT 1 FROM memory_scopes WHERE id=?").get(options.scopeId)) throw new Error("MEMORY_SCOPE_UNKNOWN");
      const copy = randomUUID();
      insertMemoryRecord(db,{id:copy,version:1,scopeId:String(options.scopeId),kind:String(record.kind),text:String(record.text),assertion:"owner-statement",state:"active",ownerPinned:options.pin?1:0,validFrom:Date.now(),createdAt:Date.now()});
      db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,1)").run(id,version,copy);
      inheritEdge(db,{kind:"record",id:copy,version:1},{kind:"record",id,version});
      if (options.pin) assertOwnerPinsFit(db,options.scopeId);
      return copy;
    }
    db.prepare("UPDATE memory_records SET state='active',owner_pinned=? WHERE id=? AND version=?").run(options.pin?1:0,id,version);
    if (options.pin) assertOwnerPinsFit(db,String(record.scope_id));
    closeKeptTwins(db,id,version);
    return id;
}

/** PEERS 6: an owner edit or a Copy to (settings.ts promote) keeps the version's until while it is still ahead (the edit restates the fact, not its end);
 * one already past is dropped, so the owner's restated words are current. */
export function untilKept(row: Record<string, unknown>): number | null {
  return row.valid_to !== null && row.valid_to !== undefined && Number(row.valid_to) > Date.now() ? Number(row.valid_to) : null;
}
export function correctMemory(ticket: object, id: string, version: number, text: string, options: {correctionPin?: CorrectionPinChoice} = {}) {
  requireMemoryOwner(ticket);
  if (!text.trim() || text.length > 4096) throw new Error("INVALID_MEMORY_TEXT");
  return transaction(db => {
    assertNotForgotten(db,id,version);
    const row = db.prepare("SELECT * FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id);
    if (!row || row.version !== version || row.state === "deleted") throw new Error("MEMORY_VERSION_CONFLICT");
    if(row.state==="archived")throw new Error("Restore this memory before editing it.");
    if(row.state==="superseded")throw new Error("This was replaced; edit the current version.");
    assertGenericMemoryTarget(db,id,version);
    const correction=row.state==="candidate"?readCorrectionTarget(db,id,version):null;
    if(correction){
      if(correction.status!=="current")throw new Error("The memory this corrects has changed. Forget this proposal or approve a fresh one.");
      const next=version+1;
      insertMemoryRecord(db,{id,version:next,scopeId:String(row.scope_id),kind:String(row.kind),text,assertion:"owner-statement",state:"candidate",validFrom:Date.now(),validTo:untilKept(row),supersedesId:row.supersedes_id==null?null:String(row.supersedes_id),createdAt:Date.now()});
      db.prepare("INSERT INTO memory_evidence SELECT record_id,?,source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND record_version=?").run(next,id,version);
      db.prepare("INSERT INTO memory_derivations SELECT parent_id,parent_version,child_id,? FROM memory_derivations WHERE child_id=? AND child_version=?").run(next,id,version);
      inheritEdges(db,{id,version:next});
      const edited=db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(id,next)!;
      approveCorrection(db,edited,correction,options,OWNER_UI);
      db.prepare("UPDATE memory_records SET state='superseded',valid_to=? WHERE id=? AND version=?").run(Date.now(),id,version);
      db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,?)").run(id,version,id,next);
      inheritEdge(db,{kind:"record",id,version:next},{kind:"record",id,version});
      return next;
    }else if(options.correctionPin!==undefined)throw new Error("MEMORY_CORRECTION_PIN_CHOICE_INVALID");
    const pinUse=row.owner_pinned===1?ownerPinUse(db,String(row.scope_id)):undefined;
    db.prepare("UPDATE memory_records SET state='superseded',valid_to=? WHERE id=? AND version=?").run(Date.now(),id,version);
    insertMemoryRecord(db,{id,version:version+1,scopeId:String(row.scope_id),kind:String(row.kind),text,assertion:"owner-statement",state:"active",ownerPinned:Number(row.owner_pinned),validFrom:Date.now(),validTo:untilKept(row),supersedesId:id,createdAt:Date.now()});
    // Owner edits keep the family selection on the edited version; existing
    // citations still name the exact old record and are revoked below.
    db.prepare('UPDATE memory_checkpoint_heads SET record_version=? WHERE record_id=?').run(version+1,id);
    db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,?)").run(id,version,id,version+1);
    inheritEdge(db,{kind:"record",id,version:version+1},{kind:"record",id,version});
    // The new version keeps the pin: its words must fit with the scope's other pins (1.0.4).
    if (pinUse !== undefined) assertOwnerPinsFit(db,String(row.scope_id),pinUse);
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
    revokeRecordDisclosures(db,"correct",{recordIds:[id]});
    enqueueProcedureCorrectionReview(db,id,version+1,{ownerAuthorized:true});
    return version+1;
  });
}

export function pinMemory(ticket: object, id: string, version: number, pinned: boolean, roster?: MemoryRoster) {
  requireMemoryOwner(ticket);
  transaction(db => {
    // Owner-authored continuity is delivered by its own slot, never pinned (PIP A8). Unpinning stays open: a brief
    // pinned before it became a PIP kind keeps a repair path, and the bundle delivers it in the brief slot meanwhile.
    const target = db.prepare("SELECT kind,scope_id FROM memory_records WHERE id=? AND version=?").get(id,version);
    if (pinned && target && isPipKind(target.kind)) throw new Error("MEMORY_IDENTITY_NOT_PINNABLE");
    if (pinned) assertNotForgotten(db,id,version);
    const result = db.prepare("UPDATE memory_records SET owner_pinned=? WHERE id=? AND version=? AND state='active'").run(pinned?1:0,id,version);
    if (!result.changes) throw new Error("MEMORY_VERSION_CONFLICT");
    // 1.0.4: a pin is taken only when the scope's pins, this one included, fit the share every default engine gives them. Unpin is never checked.
    if (pinned) assertOwnerPinsFit(db,String(target!.scope_id),undefined,roster);
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
    // pinning adds a mark and withdraws nothing; unpinning can take the mark away (and an unsettled source's readability), so it ends receipts
    revokeRecordDisclosures(db,"pin",pinned?{recordIds:[id],withdraws:false}:{recordIds:[id],viaSources:false});
  });
}

/** The durable outcome of every `remember` action (memory_scope_bindings system rows): the record it wrote or the record it found
 * already holding the words, and a hash of what was asked. It is never removed by Forget, so a retried action id answers what the
 * first call did and never writes the line again (Learn about me, Astra r3 H1 and N2). */
const REMEMBER_LEDGER = "remember-action";
export const REDACTION = /\u00abredacted \d+ chars\u00bb/g;
export interface RememberInput { actionId: string; text: string; origin?: { provider: LamProvider; date?: string }; scopeId?: string }
export interface RememberOutcome { id: string; version: number; duplicate: boolean; fresh: boolean }
const rememberConflict = () => Object.assign(new Error("MEMORY_IDEMPOTENCY_CONFLICT"), { status: 409 });

/** The start of the given day, month or year in this machine's time zone (the owner's desktop); undated, malformed, before
 * 1970 or in the future: now. */
export function rememberedStart(date: string | undefined, now = Date.now()): { at: number; precision: LamDatePrecision } {
  const undated = { at: now, precision: "u" as const };
  const match = date ? /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(date) : null;
  if (!match) return undated;
  const year = Number(match[1]), month = match[2] ? Number(match[2]) : undefined, day = match[3] ? Number(match[3]) : undefined;
  if (month !== undefined && (month < 1 || month > 12)) return undated;
  if (day !== undefined && (day < 1 || day > new Date(year, month!, 0).getDate())) return undated;
  const at = new Date(year, (month ?? 1) - 1, day ?? 1).getTime();
  if (year < 1970 || at > now) return undated;
  return { at, precision: day !== undefined ? "d" : month !== undefined ? "m" : "y" };
}

/** Learn about me (r3 C1): one kept line becomes one active owner memory in the owner's own preferences scope, the scope only an
 * owner-audience turn reads (policy.ts). No source, no evidence: an owner statement needs neither (eligibility.ts, readable.ts).
 * The words are the exact ones the owner kept, secrets redacted. The action id is the key, in its own namespace whichever
 * provider the line names: the same id with other words or another origin is refused, and its outcome row outlives Forget. */
/** `liveRoom` decides a scopeId (DESIGN-PROJECTS-1026-r4 6.3): only the room scope of a live project the owner keeps; anything else is
 * refused with nothing written. Without a scopeId the line goes to the owner's preferences, as before. */
export function rememberMemory(ticket: object, input: RememberInput, liveRoom: (scopeId: string) => boolean = () => false): RememberOutcome {
  requireMemoryOwner(ticket);
  const text = input.text.trim();
  if (!text || text.length > 4096) throw Object.assign(new Error("INVALID_MEMORY_TEXT"), { status: 400 });
  const safeText = redactSecretsInText(input.text).trim();
  if (!safeText.replace(REDACTION, "").replace(/[\s\p{P}\p{S}]/gu, "")) throw Object.assign(new Error("That line looked like a key or password, so it was not kept."), { status: 400, code: "MEMORY_TEXT_REDACTED" });
  const provider = input.origin?.provider ?? "typed";
  const start = rememberedStart(input.origin?.date);
  const key = createHash("sha256").update("murage-remember\u0000" + input.actionId).digest("hex");
  const ledgerId = `${REMEMBER_LEDGER}:${key.slice(0, 40)}`;
  // the scope is part of the receipt: one action id never lands in two places (an unscoped receipt keeps its old form)
  const asked = createHash("sha256").update(JSON.stringify([safeText, provider, input.origin?.date ?? null, ...(input.scopeId ? [input.scopeId] : [])])).digest("hex");
  return transaction(db => {
    // before the receipt: a kept action replayed after its project closed is refused too, never answered as accepted
    if (input.scopeId && !liveRoom(input.scopeId)) throw Object.assign(new Error("MEMORY_SCOPE_DENIED"), { status: 403 });
    const prior = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=? AND subject_type='system' AND subject_id=?").get(ledgerId, REMEMBER_LEDGER);
    if (prior) {
      const outcome = JSON.parse(String(prior.intent)) as { recordId: string; version: number; outcome: string; asked: string };
      if (outcome.asked !== asked) throw rememberConflict();
      return { id: outcome.recordId, version: outcome.version, duplicate: outcome.outcome === "duplicate", fresh: false };
    }
    if (memoryState().mode !== "active" && memoryState().mode !== "capture") throw Object.assign(new Error("Turn memory on to keep lines."), { status: 409, code: "MEMORY_NOT_ACTIVE" });
    const scope = input.scopeId ?? ensureScope("preferences", "person:" + WORKSPACE_OWNER);
    const id = ownerNoteId(provider, start.precision, key.slice(0, 32));
    if (db.prepare("SELECT 1 FROM memory_records WHERE id=? LIMIT 1").get(id)) throw rememberConflict();
    // the words are already an active memory of the owner's: say so and write no second copy
    const same = db.prepare("SELECT id,version FROM memory_records WHERE scope_id=? AND kind='fact' AND state='active' AND text=? LIMIT 1").get(scope, safeText);
    const outcome = same ? { recordId: String(same.id), version: Number(same.version), outcome: "duplicate" } : { recordId: id, version: 1, outcome: "inserted" };
    if (!same) {
      insertMemoryRecord(db, { id, version: 1, scopeId: String(scope), kind: "fact", text: safeText, assertion: "owner-statement", state: "active", validFrom: start.at, createdAt: Date.now() });
      db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
      // a fresh id (an existing one is refused above): nothing was ever shown from it, so nothing ends
      revokeRecordDisclosures(db, "remember", { recordIds: [id], withdraws: false });
    }
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system',?,0,'granted',?)").run(ledgerId, scope, REMEMBER_LEDGER, JSON.stringify({ ...outcome, asked, at: Date.now() }));
    return { id: outcome.recordId, version: outcome.version, duplicate: Boolean(same), fresh: !same };
  });
}

export function bindMemoryScope(ticket: object, scopeId: string, subjectType: "bot" | "room", subjectId: string) {
  requireMemoryOwner(ticket);
  transaction(db => {
    if (!db.prepare("SELECT 1 FROM memory_scopes WHERE id=?").get(scopeId)) throw new Error("MEMORY_SCOPE_UNKNOWN");
    db.exec("UPDATE memory_meta SET policy_revision=policy_revision+1 WHERE id=1");
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,?,?,?,'granted','{}')").run(randomUUID(),scopeId,subjectType,subjectId,Number(database().prepare("SELECT policy_revision FROM memory_meta").get()?.policy_revision));
  });
}

/** Rename identity only as part of an owner-reviewed roster rename operation. */
export function renameMemoryTeam(ticket: object, oldName: string, newName: string) {
  requireMemoryOwner(ticket);
  const from = oldName.trim(), to = newName.trim();
  if (from === to) return;
  transaction(db => {
    if (db.prepare("SELECT 1 FROM memory_scopes WHERE kind='team' AND owner_key=?").get(to)) throw new Error("MEMORY_TEAM_EXISTS");
    const changed = db.prepare("UPDATE memory_scopes SET owner_key=?,revision=revision+1 WHERE kind='team' AND owner_key=?").run(to,from);
    if (!changed.changes) throw new Error("MEMORY_TEAM_UNKNOWN");
    db.exec("UPDATE memory_meta SET policy_revision=policy_revision+1 WHERE id=1");
    revokeAllDisclosures(db,"team-rename");
  });
}

/** The id a save with idempotency key `key` in `threadId` is stored under (saveMemoryCandidate). */
export function memoryCandidateId(threadId:string,key:string):string{return createHash("sha256").update(JSON.stringify([threadId,key])).digest("hex");}
/** Like a duplicate remember action, a repeat consumes its key without storing the words again. */
export function memorySaveAlias(db:DatabaseSync,id:string):{recordId:string;asked:string}|undefined{
  const row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=? AND subject_type='system' AND subject_id=?").get("memory-save:"+id,REMEMBER_LEDGER);
  return row ? JSON.parse(String(row.intent)) : undefined;
}
/** The evidence an earlier save with the same key already rests on (none: no earlier save). A retried save re-resolves its quotes to these
 * first, so the same arguments meet the same evidence and the retry is the same save, not an idempotency conflict. */
export function savedMemoryEvidence(db:DatabaseSync,threadId:string,key:string):MemoryEvidenceHandle[]{
  const id=memoryCandidateId(threadId,key);
  return db.prepare("SELECT source_id,source_revision,start_byte,end_byte FROM memory_evidence WHERE record_id=? AND record_version=1").all(memorySaveAlias(db,id)?.recordId??id)
    .map(row=>({sourceId:String(row.source_id),revision:Number(row.source_revision),startByte:Number(row.start_byte),endByte:Number(row.end_byte)}));
}
