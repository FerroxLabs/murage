import { openMemoryRequest, finishMemoryRequest, presentMemoryRequest, memoryApprovalQueue } from "./authority.ts";
import type { ServiceAuthority } from "./service-approval.ts";
import { learningDeletionEpoch } from "./deny.ts";
import { isProjectCloseLesson, isCloseTurnRequest } from "../project-close.ts";
import { RecallViewLost } from "./recall-recovery.ts";
import { roomRequest } from "../room-requests.ts";
import { z } from "zod";
import { MEMORY_CURSOR_MAX_CHARS } from "./cursor-limits.ts";
import { Buffer } from "node:buffer";
import { database,transaction } from "../database.ts";
import { assertMemoryAccess,memoryAccessIsOwnerAudience,type MemoryAccess } from "./policy.ts";
import { recallHydrationLimitMs,searchMemory,type MemorySearchBridge } from "./search.ts";
import { hydrateDisclosedMemoryRecord, hydrateMemoryRecord } from "./bundle.ts";
import { readerWithheldMessage } from "./disclosures.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { memoryState } from "./repository.ts";
import { groundMemoryClaim, type TextOnlyExtractor } from "./extract.ts";
import { learningGate, recordDigest, sampleLearningFence, sourceDigest } from "./learning-send.ts";
import { learningWriteDecision,learningEvidenceScopes,learningSourceBot } from "./learning-guard.ts";
import { recordLearningEvent } from "./learning-ledger.ts";
import { activateGroundedMemory, candidateReviewReason, holdMemoryCandidate, learningReviewReason, ownerLearningRefusal, pendingSaveNote } from "./automatic-learning.ts";
import { readMemoryLearning } from "./learning-policy.ts";
import { activateOwnerTurnProposal, markOwnerTurnSave, saveProjectCloseLesson, saveMemoryCandidate, saveGroundedMemory, assertMemoryCaptureComplete, assertGenericMemoryTarget, savedMemoryEvidence, memoryCandidateId } from "./authority.ts";
import { MEMORY_HANDLE_PATTERN } from "../../shared/memory.ts";
import { enqueueProcedureCorrectionReview } from "./procedure-review.ts";
import { revokeRecordDisclosures } from "./revocation.ts";
import { resolveQuotedEvidence } from "./quote-evidence.ts";
import { inheritEdge } from "./revoke-commit.ts";
import { fenceEmailDerivedRecords } from "./email-derived.ts";
import { memoryReadResponse } from "./read-response.ts";
import { resolveTimeWindow } from "../time-window.ts";
import { markRecallRecords } from "./outside-derived.ts";

/** Resolves the turn-local handles of the dispatch this capability belongs to
 * (MemoryDispatchReceipt.resolveHandle). Absent when no dispatch is live. */
export interface MemoryHandleResolver {
  resolveHandle(handle:string,access:MemoryAccess):{id:string;version:number}|undefined;
  /** The dispatch notes what a lookup handed the turn (0.1.61 T2 R3-4). */
  noteLookup?(records:ReadonlyArray<{id:string;version:number;evidence:ReadonlyArray<{sourceId:string;revision:number}>}>,access:MemoryAccess):void;
}

const id=z.string().min(1).max(256);
const version=z.number().int().min(1);
const evidenceHandle=z.object({sourceId:id,revision:version,startByte:z.number().int().nonnegative(),endByte:z.number().int().positive()}).strict();
// 1.0.5: or the words themselves, from this conversation or from a message thread_search/thread_read returned (quote-evidence.ts)
const quotedEvidence=z.object({quote:z.string().min(1).max(4096),messageId:id.optional()}).strict();
const evidenceItem=z.union([evidenceHandle,quotedEvidence]);
const evidence=z.array(evidenceItem).min(1).max(20);
const key=z.string().regex(/^[\w-]{1,160}$/);
const search=z.object({query:z.string().min(1).refine(s=>Buffer.byteLength(s)<=4096),limit:z.number().int().min(1).max(20).optional(),historical:z.boolean().optional(),cursor:z.string().min(1).max(MEMORY_CURSOR_MAX_CHARS).optional(),since:z.string().min(1).max(40).optional(),until:z.string().min(1).max(40).optional()}).strict();
const turnHandle=z.string().regex(MEMORY_HANDLE_PATTERN);
// A remembered line is addressed by its turn-local handle (m1, m2, …) or by
// the exact id/version memory_search returned; never by a mix of the two.
const reference=z.union([z.object({id,version}).strict(),z.object({handle:turnHandle}).strict()]);
const get=z.object({handles:z.array(reference).min(1).max(20)}).strict();
// PEERS 6 (q1024-memsupersede): when a saved or corrected fact stops being true. Stored as the new version's valid_to; past it the
// version is no longer current (readable.ts) and stays readable only as history.
const until=z.string().min(10).max(40).optional();
const save=z.object({text:z.string().min(1).max(4096),evidence,idempotencyKey:key,until,ownerInvitation:evidenceItem.optional(),claimType:z.enum(["owner-statement","observation","inference","character-canon","procedure"]).optional()}).strict();
const proposal={replacement:z.string().min(1).max(4096),evidence,idempotencyKey:key,until};
const correction=z.union([z.object({id,version,...proposal}).strict(),z.object({handle:turnHandle,...proposal}).strict()]);

function bounded<T>(result:T):T {
  if(Buffer.byteLength(JSON.stringify(result))>32768)throw Object.assign(new Error("MEMORY_RESPONSE_LIMIT: request fewer records"),{status:413});
  return result;
}

/** Called only after the harness binds a live memory capability to this context. */
/** An `until` as the instant the fact stops being current: a date is through the end of that day on this computer's clock (the owner's
 * own), a date-time is that instant. Refused (400) unless it is a real date in the future, before anything is written. */
export function untilAt(value:string|undefined,now=Date.now()):number|null{
  if(value===undefined)return null;
  const day=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date=day?new Date(Number(day[1]),Number(day[2])-1,Number(day[3])):null;
  const at=date?(date.getMonth()===Number(day![2])-1&&date.getDate()===Number(day![3])?new Date(date.getFullYear(),date.getMonth(),date.getDate()+1).getTime():NaN)
    :/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)?Date.parse(value):NaN;
  if(!Number.isFinite(at)||at<=now)throw Object.assign(new Error("until must be a future date (YYYY-MM-DD) or ISO date-time."),{status:400});
  return at;
}
/** The first write of this version sets its until; a retry of the same key never moves it, and a version already replaced keeps its date. */
function stampUntil(db:ReturnType<typeof database>,id:string,at:number|null){
  if(at!==null)db.prepare("UPDATE memory_records SET valid_to=? WHERE id=? AND version=1 AND valid_to IS NULL AND state IN ('candidate','active')").run(at,id);
}
export async function memoryAgentRoute(path:string,body:unknown,access:MemoryAccess,bridge:MemorySearchBridge,handles?:MemoryHandleResolver,extractor:TextOnlyExtractor|null=null,options:{authority?:ServiceAuthority;budgetGate?:(scopeId:string)=>boolean;executingRequestId?:string;
  /** MEMSWEEP-1024 (MAIN-RULING memory G/H): this call was made by the owner's own typed turn in the owner's direct chat (index.ts
   * ownerDirectLine, same generation). Its search, get and correction target are read by the settled view (readable.ts ownerTurn), and a
   * save or a correction judges the owner's own attended words by it (authority.ts assertEvidenceAllowed). Absent or false: strict. */
  ownerTurn?:boolean;
  /** The captured sources whose text a read hands the turn (every record's evidence): they join the calling turn's sources (server/steer-lineage.ts). */
  onRead?:(sourceIds:string[])=>void}={}) {
  const executingRequestId=options.executingRequestId;
  try { assertMemoryAccess(access); }
  catch(error) {
    // A revoked access is a lost view or (oneindex, policy.ts assertMemoryAccess) a moved authority epoch or principal: a Reopen moves the
    // epoch, so a close turn whose lesson path it ended reports the lesson refusal either way, never the generic revoke.
    const revoked = error instanceof RecallViewLost || error instanceof Error && error.message==="MEMORY_CONTEXT_REVOKED";
    const executing = revoked && path==="/api/internal/memory/save" && executingRequestId ? roomRequest(database(),executingRequestId) : null;
    if(executing && executing.toBotId===access.botId && (executing.targetThreadId??executing.rootThreadId)===access.threadId
      && isCloseTurnRequest(database(),executing) && !isProjectCloseLesson(database(),executing))throw new Error("MEMORY_CLOSE_LESSON_REQUIRED");
    throw error;
  }
  if(memoryState().mode!=="active")throw Object.assign(new Error("MEMORY_NOT_ACTIVE"),{status:409});
  /** A handle names a line of this turn's frame; anything else is unknown, not
   * a guessable record. The record it names is the one the turn was shown. */
  const resolve=(handle:string)=>{
    const record=handles?.resolveHandle(handle,access);
    if(!record)throw Object.assign(new Error(`MEMORY_HANDLE_UNKNOWN: ${handle} is not a remembered line of this request`),{status:404});
    return record;
  };
  try {
    if(path==="/api/internal/memory/search"){
      const {since:sinceWord,until:untilWord,...input}=search.parse(body);
      // the time window (since/until, plain words or ISO): the owner's own memory only, applied to the records the search found
      const windowed=sinceWord!==undefined||untilWord!==undefined;
      if(windowed&&!memoryAccessIsOwnerAudience(access))throw Object.assign(new Error("MEMORY_WINDOW_OWNER_ONLY: a time window is for the owner's own conversation"),{status:403});
      const span=windowed?resolveTimeWindow({...sinceWord!==undefined?{since:sinceWord}:{},...untilWord!==undefined?{until:untilWord}:{}}):undefined;
      // inside the search, before its limit counts a record: a record outside the window never takes the slot of one inside it
      const keep=span?(hit:{recordedAt:number})=>(span.since===undefined||hit.recordedAt>=span.since)&&(span.until===undefined||hit.recordedAt<span.until):undefined;
      const found=await searchMemory(input.query,access,bridge,{...input,...keep?{keep}:{},allowance:LineageAllowance.search(recallHydrationLimitMs("tool")),withheldMessage:readerWithheldMessage(access),caller:"tool",ownerTurn:options.ownerTurn===true});
      const inWindow=found.hits;
      // bot email (5.4): a hit resting on a source from a marked row is fenced, kind email-derived, and marks this turn
      const result=bounded({...found,hits:fenceEmailDerivedRecords(database(),inWindow,access.threadId)});
      // NOLIMITS v1 1.0.19 4.2 r3: the reading turn marks memory only when a returned record is not proven clean
      markRecallRecords(database(),access.threadId,result.hits.map(hit=>({id:hit.id,version:hit.version})));
      handles?.noteLookup?.(result.hits.map(hit=>({id:hit.id,version:hit.version,evidence:hit.evidence.map(handle=>({sourceId:String(handle.sourceId),revision:Number(handle.revision)}))})),access);
      options.onRead?.(result.hits.flatMap(hit=>hit.evidence.map(handle=>String(handle.sourceId))));
      return memoryReadResponse(result,result.hits);
    }
    if(path==="/api/internal/memory/get"){
      const input=get.parse(body);
      // A room reader that is not the owner is not handed a line its
      // transcript leaves out (disclosures.ts readerWithheldMessage).
      const withheld=readerWithheldMessage(access);
      // A bot's own read (agent): owner-authored continuity reaches the bot only through the frame (PIP A1). Every
      // check is readableMemoryRecord's (readable.ts), the same one memory_search applies to each hit.
      const reader={allowance:LineageAllowance.tool(),agent:true,...withheld?{withheldMessage:withheld}:{},...options.ownerTurn===true?{ownerTurn:true}:{}};
      const records=input.handles.map(item=>{
        if(!("handle" in item))return hydrateMemoryRecord(item.id,item.version,access,reader);
        const {id:recordId,version:recordVersion}=resolve(item.handle);
        return {handle:item.handle,...hydrateDisclosedMemoryRecord(recordId,recordVersion,access,reader)};
      });
      assertMemoryAccess(access);
      const result=bounded({records:fenceEmailDerivedRecords(database(),records,access.threadId)});
      // NOLIMITS v1 1.0.19 4.2 r3: as memory_search, on every record this read hydrated
      markRecallRecords(database(),access.threadId,records.map(record=>({id:record.id,version:record.version})));
      handles?.noteLookup?.(records.map(record=>({id:record.id,version:record.version,evidence:record.evidence.map(handle=>({sourceId:handle.sourceId,revision:handle.revision}))})),access);
      options.onRead?.(records.flatMap(record=>record.evidence.map(handle=>String(handle.sourceId))));
      return memoryReadResponse(result,records);
    }
    // MEMSWEEP-1024: a save or a correction proposal of the owner's own typed turn (the two writers of this route).
    if(options.ownerTurn===true&&(path==="/api/internal/memory/save"||path==="/api/internal/memory/propose-correction"))markOwnerTurnSave(access);
    if(path==="/api/internal/memory/save"){
      const parsed=save.parse(body),db=database(),validTo=untilAt(parsed.until);
      // a retry of the same save (same key) re-resolves its quotes to the evidence the first one stored, never to a newer echo of the words
      const prior=savedMemoryEvidence(db,access.threadId,parsed.idempotencyKey);
      const input={...parsed,evidence:resolveQuotedEvidence(db,parsed.evidence,access,prior),ownerInvitation:parsed.ownerInvitation?resolveQuotedEvidence(db,[parsed.ownerInvitation],access,prior)[0]:undefined};
      if(input.ownerInvitation&&input.claimType!=="character-canon")throw Object.assign(new Error("Owner invitations can only support character canon."),{status:400});
      const executing = executingRequestId ? roomRequest(database(),executingRequestId) : null;
      // A close turn saves only through the lesson path, which refuses once its authority is gone
      // (a Reopen while the body was read); it never falls back to an ordinary grounded save.
      const closing=executing && (isProjectCloseLesson(database(),executing) || isCloseTurnRequest(database(),executing));
      const candidateId=closing
        ? saveProjectCloseLesson(input.text,input.evidence,input.idempotencyKey,access,executing!.id,validTo)
        : await saveGroundedMemory(input.text,input.evidence,input.idempotencyKey,access,input.claimType,extractor,input.ownerInvitation,{budgetGate:options.budgetGate,authority:options.authority,validTo});
      // both writers put the until in the same insert as the record (authority.ts saveCandidate): a crash never leaves it without its end
      const state=String(database().prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(candidateId)!.state);
      // q1024-memtruth (ASTRA-MEMCLAIMS row 2): `remembered` is true only after the active write (the tool tells the bot to say remembered
      // only then). A held save says so, and why, so the bot does not search for it and conclude it was lost.
      if(state!=="candidate")return {candidateId,state,remembered:state==="active",pendingReview:false};
      return {candidateId,state,remembered:false,pendingReview:true,note:pendingSaveNote(candidateReviewReason(database(),candidateId,1)??learningReviewReason("needs-owner-approval"))};
    }
    if(path==="/api/internal/memory/propose-correction"){
      const parsed=correction.parse(body),validTo=untilAt(parsed.until),input={...parsed,evidence:resolveQuotedEvidence(database(),parsed.evidence,access)};
      const target="handle" in input?resolve(input.handle):{id:input.id,version:input.version};
      // A proposal key already bound to a target version cannot be replayed
      // against another one. Judge that durable binding before spending a
      // hydration allowance on the replacement target.
      const priorId=memoryCandidateId(access.threadId,input.idempotencyKey), prior=database().prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=1").get(priorId);
      if(prior){
        assertMemoryAccess(access,String(prior.scope_id));
        if(database().prepare("SELECT 1 FROM memory_derivations WHERE child_id=? AND child_version=1 AND (parent_id<>? OR parent_version<>?) LIMIT 1").get(priorId,target.id,target.version))throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
      }
      // the reader's own rule, as memory_get applies it: a record resting on a line this reader may not see is not a target
      const withheld=readerWithheldMessage(access);
      hydrateMemoryRecord(target.id,target.version,access,{allowance:LineageAllowance.tool(),...withheld?{withheldMessage:withheld}:{},...options.ownerTurn===true?{ownerTurn:true}:{}});
      const db=database();
      assertGenericMemoryTarget(db,target.id,target.version);
      // sampled before the target and evidence words are read: the support check is dropped unsent if anything they rest on moves
      const fenceAt=sampleLearningFence();
      const targetBefore=db.prepare("SELECT text,state,owner_pinned,scope_id FROM memory_records WHERE id=? AND version=?").get(target.id,target.version)!;
      const policyBefore=db.prepare("SELECT policy_revision,deletion_epoch FROM memory_meta").get()!;
      const learningBefore=readMemoryLearning(db).revision, deletionFence=learningDeletionEpoch(db);
      // Persist the provisional proposal before optional evaluation. A quote
      // proves the owner's words, not their intent to replace this target.
      assertMemoryCaptureComplete(input.evidence,access);
      const proposalId=transaction(db=>{
        const candidateId=saveMemoryCandidate(input.replacement,input.evidence,input.idempotencyKey,access);
        const previous=db.prepare("SELECT state,supersedes_id FROM memory_records WHERE id=? AND version=1").get(candidateId);
        if(!previous||!["candidate",...(options.authority?["active"]:[])].includes(String(previous.state))||(previous.supersedes_id&&previous.supersedes_id!==target.id))throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
        const recorded=db.prepare("SELECT parent_id,parent_version FROM memory_derivations WHERE child_id=? AND child_version=1").all(candidateId);
        if(recorded.some(row=>row.parent_id!==target.id||Number(row.parent_version)!==target.version))throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
        if(previous.state==='active'){
          if(previous.supersedes_id!==target.id||recorded.length!==1)throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
          return candidateId;
        }
        db.prepare("UPDATE memory_records SET supersedes_id=? WHERE id=? AND version=1").run(target.id,candidateId);
        stampUntil(db,candidateId,validTo);
        db.prepare("INSERT OR IGNORE INTO memory_derivations VALUES(?,?,?,1)").run(target.id,target.version,candidateId);
        inheritEdge(db,{kind:"record",id:candidateId,version:1},{kind:"record",id:target.id,version:target.version});
        return candidateId;
      });
      // MEMREMOVE-1024 R1: the owner's own direct turn replaces the fact at once (no card, no grounding check); pin and scope checks stay
      if(activateOwnerTurnProposal(proposalId,access))return {candidateId:proposalId,state:"active",pendingReview:false,record:{id:target.id,version:target.version}};
      const request=options.authority?openMemoryRequest(options.authority,access,proposalId,1,'correction'):undefined;
      if(request && !(request.baseBranch && request.outcome.kind==='card')) {
        finishMemoryRequest(request,access,proposalId,1);
        const state=String(db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(proposalId)!.state);
        return {candidateId:proposalId,state,pendingReview:state==='candidate',record:{id:target.id,version:target.version}};
      }
      if(db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(proposalId)?.state === "active") return {candidateId:proposalId,state:"active",pendingReview:false,record:{id:target.id,version:target.version}};
      let refusal=ownerLearningRefusal(db,input.evidence);
      let support={supported:false,reason:"correction-grounding-unavailable"};
      if(!refusal&&input.evidence.length===1&&targetBefore.state==="active"&&targetBefore.owner_pinned===0){
        const h=input.evidence[0];
        const source=db.prepare("SELECT s.*,v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.revision=?").get(h.sourceId,h.revision);
        if(source?.speaker==="owner"&&source.scope_id===targetBefore.scope_id){
          const quote=Buffer.from(JSON.parse(String(source.payload)).text).subarray(h.startByte,h.endByte).toString("utf8");
          if(options.budgetGate&&!options.budgetGate(String(source.scope_id)))refusal="project-budget-reached";
          else support=await groundMemoryClaim({text:input.replacement,quote,claimType:"owner-statement",speaker:"owner",outcome:String(source.outcome),previousClaim:String(targetBefore.text)},extractor,new AbortController().signal,undefined,learningGate("grounding",fenceAt,{records:[{id:target.id,version:target.version,digest:recordDigest(db,target.id,target.version)},{id:proposalId,version:1,digest:recordDigest(db,proposalId,1)}],sources:[{id:h.sourceId,revision:h.revision,digest:sourceDigest(db,h.sourceId,h.revision)}]}));
        }
      }
      if(refusal)transaction(()=>holdMemoryCandidate(db,proposalId,refusal!));
      const result=transaction(db=>{
        assertMemoryAccess(access);assertGenericMemoryTarget(db,target.id,target.version);
        const policyAfter=db.prepare("SELECT policy_revision,deletion_epoch FROM memory_meta").get()!;
        if(learningDeletionEpoch(db)!==deletionFence||policyAfter.policy_revision!==policyBefore.policy_revision||policyAfter.deletion_epoch!==policyBefore.deletion_epoch||readMemoryLearning(db).revision!==learningBefore)throw new Error("MEMORY_CONSOLIDATION_REVOKED");
        const latest=database().prepare("SELECT max(version) AS version FROM memory_records WHERE id=?").get(target.id);
        if(latest?.version!==target.version)throw new Error("MEMORY_VERSION_CONFLICT");
        const candidateId=saveMemoryCandidate(input.replacement,input.evidence,input.idempotencyKey,access);
        const previous=db.prepare("SELECT state,supersedes_id FROM memory_records WHERE id=? AND version=1").get(candidateId);
        const recorded=db.prepare("SELECT parent_id,parent_version FROM memory_derivations WHERE child_id=? AND child_version=1").all(candidateId);
        if(previous?.state!=="candidate"||previous.supersedes_id!==target.id||recorded.length!==1||recorded[0].parent_id!==target.id||Number(recorded[0].parent_version)!==target.version)throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
        const targetRow=db.prepare("SELECT state,owner_pinned,scope_id FROM memory_records WHERE id=? AND version=?").get(target.id,target.version);
        const candidateRow=db.prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=1").get(candidateId);
        const evidence=input.evidence[0],source=evidence?db.prepare("SELECT thread_id FROM memory_sources WHERE id=?").get(evidence.sourceId):undefined;
        const bot=learningSourceBot(source?.thread_id?String(source.thread_id):null);
        const decision=evidence?learningWriteDecision(db,{writer:"correction-supersede",sourceId:evidence.sourceId,sourceRevision:evidence.revision,targetScopeId:String(candidateRow?.scope_id),evidenceScopeIds:[...learningEvidenceScopes(db,candidateId,1),...learningEvidenceScopes(db,target.id,target.version)],botId:bot?.id,target:"memory"}):undefined;
        const active=support.supported&&targetRow?.state==="active"&&targetRow.owner_pinned===0&&targetRow.scope_id===candidateRow?.scope_id&&activateGroundedMemory(db,candidateId,"owner-statement",support,{decision,connection:extractor?.learningConnection,superseding:true,reviewOnly:extractor?.reviewOnly});
        if(active){
          db.prepare("UPDATE memory_records SET state='superseded',valid_to=? WHERE id=? AND version=?").run(Date.now(),target.id,target.version);
          db.prepare("UPDATE memory_projection_receipts SET lexical_status='pending-archive' WHERE record_id=? AND record_version=?").run(target.id,target.version);
          db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
          revokeRecordDisclosures(db,"correction-supersede",{recordIds:[target.id,candidateId]});
          recordLearningEvent(db,{kind:"superseded",scopeId:String(candidateRow!.scope_id),recordId:candidateId,recordVersion:1,priorId:target.id,priorVersion:target.version,sourceId:evidence.sourceId,sourceRevision:evidence.revision,botId:bot?.id,connection:extractor?.learningConnection});
          enqueueProcedureCorrectionReview(db,candidateId,1);
        }
        const savedState=String(db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(candidateId)!.state);
        return {candidateId,state:savedState,pendingReview:savedState==="candidate",record:{id:target.id,version:target.version},...("handle" in input?{handle:input.handle}:{})};
      });
      if(request && request.outcome.kind==='card' && result.state==='candidate')presentMemoryRequest(request,request.outcome.ref,access,proposalId,1);
      return result;
    }
    throw Object.assign(new Error("MEMORY_ROUTE_UNAVAILABLE"),{status:404});
  }catch(error){
    if(error instanceof z.ZodError)throw Object.assign(new Error("INVALID_MEMORY_ARGUMENTS"),{status:400});
    throw error;
  }
}

export function pendingMemoryApprovals(){return memoryApprovalQueue().pendingApprovals();}
