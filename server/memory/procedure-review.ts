import { sourceDenied, learningDeletionEpoch } from "./deny.ts";
import { learningWriteDecision,learningSourceBot,learningEvidenceScopes } from "./learning-guard.ts";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { database, transaction } from "../database.ts";
import { dataVersion } from "./data-version.ts";
import { readMemoryLearning } from "./learning-policy.ts";
import { capturedSourceWithheld, derivationAncestryCurrent, LineageAllowance, recordRestsOnWithheldMessage } from "./replay-lineage.ts";
import { isGepaCallNotStarted } from "../gepa-worker.ts";
import { reconcilePublishing, settleAppliedChange, recordAppliedChange, recordProcedureSuggestion, type AppliedChange, type LandingDecision } from "./procedure-landing.ts";
import { inEligibilityPass } from "./eligibility-pass.ts";
import { memoryGate } from "./memory-gate.ts";
import { writeObjectLineage } from "./lineage-write.ts";
import type { LineageRef } from "./lineage-types.ts";
import { memoryRefs, murageObjectRef } from "./prompt-parts.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const procedureCandidateHash = (text: string) => createHash("sha256").update(text).digest("hex");
const PENDING = "procedure-review-pending", COMPLETE = "procedure-review";
const MAX_EVIDENCE = 64, LEASE_MS = 65000;
export type ProcedureEvidence = { kind:"source"; id:string; revision:number } | { kind:"record"; id:string; revision:number };
export interface ProcedureReviewTarget {
  kind:"skill"|"routine"|"memory-policy"; scopeId:string; ownerId:string; artifactId:string; baseRevision:string;
  threadId:string; bundleId:string;
}
export interface ProcedureReviewTrigger {
  kind:"turn-settled"|"owner-correction"; scopeId:string; threadId?:string; turnId?:string;
  outcome?:string; evidence:ProcedureEvidence[]; ownerAuthorized?:true;
}
export interface ProcedureReviewSnapshot {
  requestId:string; scopeId:string; target:ProcedureReviewTarget; evidenceDigest:string;
  policyRevision:number; deletionEpoch:number; learningRevision:number;
  evidence:Array<ProcedureEvidence & {scopeId:string; text:string; speaker:string; outcome:string}>;
  /** Lifecycle completion is never independent verification of an effect. */
  outcomeBasis:"source-reported";
}
const receiptSchema = z.object({
  id:z.string().min(1).max(200), requestId:z.string().min(1), targetDigest:z.string().regex(/^[a-f0-9]{64}$/),
  evidenceDigest:z.string().regex(/^[a-f0-9]{64}$/), candidate:z.string().min(1).max(20000),
  snapshotDigest:z.string().regex(/^[a-f0-9]{64}$/),
  corpusDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  accounting:z.object({costLimitUsd:z.number().finite().nonnegative().nullable(),actualCostUsd:z.number().finite().nonnegative().nullable(),costKnown:z.boolean(),authorityReference:z.string().min(1),metricCalls:z.number().int().nonnegative().max(24),reflectionCalls:z.number().int().nonnegative().max(2)}).strict().optional(),
  candidateHash:z.string().regex(/^[a-f0-9]{64}$/), evaluator:z.string().min(1).max(200),
  decision:z.enum(["accepted","rejected","no-change"]),
  heldout:z.object({corpusDigest:z.string().regex(/^[a-f0-9]{64}$/), untouched:z.literal(true),
    cases:z.number().int().positive(), baseline:z.number().finite(), candidate:z.number().finite(), regressions:z.number().int().nonnegative()}).strict(),
  budgetRespected:z.literal(true), cancelled:z.literal(false),
}).strict();
export type ProcedureEvaluationReceipt = z.infer<typeof receiptSchema>;
export const procedureTargetDigest = (target:ProcedureReviewTarget) => hash(target);
export const procedureSnapshotDigest = (snapshot:ProcedureReviewSnapshot) => hash(snapshot);
export function validateProcedureEvaluationReceipt(snapshot:ProcedureReviewSnapshot,value:unknown):ProcedureEvaluationReceipt {
  const receipt=receiptSchema.parse(value);
  if(receipt.requestId!==snapshot.requestId||receipt.snapshotDigest!==procedureSnapshotDigest(snapshot)||receipt.targetDigest!==procedureTargetDigest(snapshot.target)||receipt.evidenceDigest!==snapshot.evidenceDigest||receipt.candidateHash!==procedureCandidateHash(receipt.candidate))throw Error("PROCEDURE_RECEIPT_MISMATCH");
  if(receipt.decision==="accepted"&&(receipt.heldout.candidate<=receipt.heldout.baseline||receipt.heldout.regressions!==0))throw Error("PROCEDURE_HELDOUT_REJECTED");
  return receipt;
}
export interface ProcedureReviewHost {
  automaticFailureRetry?:boolean;
  /** Is there an evaluator at all — asked WITHOUT a snapshot, so it can be
   *  asked before any evidence is hydrated. See the note in
   *  memory/procedure-evaluator.ts: asking the snapshot-shaped question
   *  first is what made an unrunnable queue cost a permanent CPU core. */
  evaluatorAvailable?():{ready:true}|{ready:false;reason:string};
  evaluationReadiness?(snapshot:ProcedureReviewSnapshot):{ready:true}|{ready:false;reason:string};
  /** Host resolves only authorized immutable task pins, never model-selected targets. */
  resolveTargets(trigger:ProcedureReviewTrigger):ProcedureReviewTarget[];
  isTargetCurrent(target:ProcedureReviewTarget):boolean;
  canReadEvidence(reviewScopeId:string,evidenceScopeId:string,evidence:ProcedureEvidence):boolean;
  /** Evidence audience must cover the complete target audience, not only its owning bot. */
  canPublish(snapshot:ProcedureReviewSnapshot):boolean;
  /** Check actual committed target provenance after a publication/acknowledgement crash. */
  wasPublished?(snapshot:ProcedureReviewSnapshot,receipt:ProcedureEvaluationReceipt):boolean;
  /** Same requestId must recover an existing result; never charge/run it twice. */
  evaluate?(snapshot:ProcedureReviewSnapshot,signal:AbortSignal):Promise<ProcedureEvaluationReceipt>;
  /** Synchronous, idempotent by receipt.id, CAS against target.baseRevision. */
  publish?(snapshot:ProcedureReviewSnapshot,receipt:ProcedureEvaluationReceipt):void;
  /** B7c landing rules (design 12): applies on its own with a notice, waits as a suggestion, or is dropped by a hard check. Absent means apply. */
  landing?(snapshot:ProcedureReviewSnapshot,receipt:ProcedureEvaluationReceipt):LandingDecision;
  /** What Undo needs to know about a change that just landed. */
  appliedChange?(snapshot:ProcedureReviewSnapshot,receipt:ProcedureEvaluationReceipt,landing:Extract<LandingDecision,{mode:"auto"}>):Omit<AppliedChange,"via">;
}
interface Intent {
  schema:1; id:string; scopeId:string; status:"pending"|"running"|"deferred"|"complete"|"cancelled";
  trigger?:ProcedureReviewTrigger; target?:ProcedureReviewTarget; evidence:ProcedureEvidence[]; ownerAuthorized?:true;
  policyRevision:number; deletionEpoch:number; learningRevision:number;
  generation?:string; expiresAt?:number; retryAfter?:number|null; reason?:string;
  attempts?:number;
  targetCursor?:number; targetSetDigest?:string;
  snapshot?:ProcedureReviewSnapshot; receipt?:ProcedureEvaluationReceipt;
}
function versions(db:DatabaseSync) {
  const meta=db.prepare("SELECT mode,policy_revision,deletion_epoch FROM memory_meta WHERE id=1").get()!;
  return {mode:String(meta.mode),policyRevision:Number(meta.policy_revision),deletionEpoch:learningDeletionEpoch(db),learningRevision:readMemoryLearning(db).revision};
}
function read(db:DatabaseSync,id:string):Intent|undefined {
  const row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=? AND subject_type='system'").get(id);
  return row?JSON.parse(String(row.intent)) as Intent:undefined;
}
function save(db:DatabaseSync,intent:Intent) {
  db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system',?,?,'granted',?) ON CONFLICT(id) DO UPDATE SET subject_id=excluded.subject_id,intent=excluded.intent")
    .run(intent.id,intent.scopeId,["complete","cancelled"].includes(intent.status)?COMPLETE:PENDING,intent.policyRevision,JSON.stringify(intent));
}
function unique(evidence:ProcedureEvidence[]) {
  return [...new Map(evidence.map(item=>[`${item.kind}:${item.id}:${item.revision}`,item])).values()]
    .sort((a,b)=>a.kind.localeCompare(b.kind)||a.id.localeCompare(b.id)||a.revision-b.revision);
}
function enqueue(db:DatabaseSync,trigger:ProcedureReviewTrigger) {
  const v=versions(db);if(v.mode==="off")return;
  const id=`procedure-trigger:${hash([trigger.kind,trigger.evidence,...(trigger.ownerAuthorized?["owner-authorized"]:[])])}`;
  if(read(db,id))return;
  save(db,{schema:1,id,scopeId:trigger.scopeId,status:"pending",trigger,evidence:trigger.evidence,...v});
}
/** Caller owns the source transaction. Replayed source versions are no-ops. */
export function enqueueProcedureSourceReview(db:DatabaseSync,sourceId:string,revision:number) {
  const row=db.prepare("SELECT * FROM memory_sources WHERE id=? AND revision=? AND state='active' AND kind='turn' AND outcome!='working'").get(sourceId,revision);
  if(!row)return;
  enqueue(db,{kind:"turn-settled",scopeId:String(row.scope_id),threadId:String(row.thread_id),turnId:String(row.turn_id),outcome:String(row.outcome),evidence:[{kind:"source",id:sourceId,revision}]});
}
/** Direct owner edits carry the new record itself; old source text is not proof of the edit. */
export function enqueueProcedureCorrectionReview(db:DatabaseSync,recordId:string,version:number,options?:{ownerAuthorized?:true}) {
  const row=db.prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=? AND state='active' AND assertion='owner-statement'").get(recordId,version);
  if(row)enqueue(db,{kind:"owner-correction",...(options?.ownerAuthorized?{ownerAuthorized:true as const}:{}),scopeId:String(row.scope_id),evidence:[{kind:"record",id:recordId,revision:version}]});
}
function hydrate(db:DatabaseSync,evidence:ProcedureEvidence[],scopeId:string,host:ProcedureReviewHost):ProcedureReviewSnapshot["evidence"] {
  let bytes=0;
  // one allowance for the whole review: evidence that cannot be proven within it is stale, as withheld evidence is
  const allowance=LineageAllowance.tool();
  return unique(evidence).map(item=>{
    let text:string,speaker:string,outcome:string,evidenceScopeId:string;
    if(item.kind==="source"){
      const row=db.prepare("SELECT s.*,v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.revision=? AND s.state='active'").get(item.id,item.revision);
      if(!row||sourceDenied(db,item.id)||db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(item.id,item.revision))throw Error("PROCEDURE_EVIDENCE_STALE");
      // A reply made with something since archived, corrected, withheld or
      // forgotten stays an active source; its disclosure lineage says it is
      // withheld, and withheld evidence never reaches a review or publication.
      if(capturedSourceWithheld(allowance,row))throw Error("PROCEDURE_EVIDENCE_STALE");
      evidenceScopeId=String(row.scope_id);if(!host.canReadEvidence(scopeId,evidenceScopeId,item))throw Error("PROCEDURE_EVIDENCE_FORBIDDEN");
      const payload=JSON.parse(String(row.payload));text=String(payload.text??"");speaker=String(row.speaker);outcome=String(row.outcome);
    }else{
      const row=db.prepare("SELECT * FROM memory_records WHERE id=? AND version=? AND state='active' AND version=(SELECT max(version) FROM memory_records WHERE id=?)").get(item.id,item.revision,item.id);
      if(!row||db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?)").get(item.id,item.revision)
        ||!derivationAncestryCurrent(allowance,db,item.id,item.revision,row.supersedes_id)||recordRestsOnWithheldMessage(allowance,item.id,item.revision))throw Error("PROCEDURE_EVIDENCE_STALE");
      evidenceScopeId=String(row.scope_id);if(!host.canReadEvidence(scopeId,evidenceScopeId,item))throw Error("PROCEDURE_EVIDENCE_FORBIDDEN");
      text=String(row.text);speaker=String(row.assertion);outcome="owner-correction";
    }
    bytes+=Buffer.byteLength(text);if(bytes>65536)throw Error("PROCEDURE_EVIDENCE_LIMIT");
    return {...item,scopeId:evidenceScopeId,text,speaker,outcome};
  });
}
/** Final synchronous fence shared by automatic and owner-approved publication.
 * Rehydrate the bounded evidence with the existing denial/lineage predicates;
 * active source rows can outlive the deletion commit until cleanup runs. */
export function assertProcedurePublicationCurrent(snapshot:ProcedureReviewSnapshot,host:ProcedureReviewHost):void {
  const db=database();
  if(learningDeletionEpoch(db)!==snapshot.deletionEpoch)throw Error("MEMORY_CONSOLIDATION_REVOKED");
  try { hydrate(db,snapshot.evidence,snapshot.scopeId,host); }
  catch { throw Error("MEMORY_CONSOLIDATION_REVOKED"); }
}
function assertCurrent(db:DatabaseSync,intent:Intent,host:ProcedureReviewHost) {
  const v=versions(db),learning=readMemoryLearning(db);
  if(!["active","capture"].includes(v.mode)||!learning.automaticProcedures||learning.reviewMode)throw Error("PROCEDURE_REVIEW_PAUSED");
  if(v.policyRevision!==intent.policyRevision||v.deletionEpoch!==intent.deletionEpoch||v.learningRevision!==intent.learningRevision)throw Error("PROCEDURE_REVIEW_REVOKED");
  hydrate(db,intent.evidence,intent.scopeId,host);
  if(intent.target&&!host.isTargetCurrent(intent.target))throw Error("PROCEDURE_TARGET_STALE");
}
let scanCursor=0;
/** Bounded indexed polling; expired leases reuse persisted snapshots and receipts. */
export function pendingProcedureReviews(limit=1,host?:ProcedureReviewHost):string[] {
  return inEligibilityPass(database(),()=>pendingScan(limit,host));
}
function pendingScan(limit:number,host?:ProcedureReviewHost):string[] {
  const db=database(),now=Date.now(),v=versions(db),learning=readMemoryLearning(db);
  if(!["active","capture"].includes(v.mode)||!learning.automaticProcedures||learning.reviewMode)return [];
  const query=db.prepare("SELECT rowid,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state='granted' AND rowid>? ORDER BY rowid LIMIT 64");
  const start=scanCursor;
  let rows=query.all(PENDING,scanCursor),wrapped=false;if(!rows.length){scanCursor=0;wrapped=true;rows=query.all(PENDING,0);}
  const result:string[]=[];
  const visit=(page:typeof rows)=>{for(const row of page){scanCursor=Number(row.rowid);const intent=JSON.parse(String(row.intent)) as Intent;
    let published=false;
    if(intent.status==="deferred"&&intent.snapshot&&intent.receipt&&host?.wasPublished){try{published=host.wasPublished(intent.snapshot,intent.receipt);}catch{/* No proven publication: leave explicit retry unchanged. */}}
    if(published||intent.status==="pending"||intent.status==="running"&&(intent.expiresAt??0)<=now||intent.status==="deferred"&&typeof intent.retryAfter==="number"&&intent.retryAfter<=now)result.push(intent.id);
    if(result.length>=Math.min(4,Math.max(1,limit)))break;
  }};
  visit(rows);
  // Nothing due after the cursor: wrap once to the rows before it in this same visit, so a review made due
  // there (an owner retry, an expired lease) is found now rather than on a later pass. Still two bounded pages.
  // Cursor rule: the cursor is the FORWARD position reached before wrapping, whether or not the prefix pass finds
  // anything. A found prefix row is returned and handled by the caller, and the forward sweep keeps advancing past
  // page two on later scans, reaching the end and only then restarting from 0; so no later page is starved.
  const forward=scanCursor;
  if(!result.length&&!wrapped&&start>0){visit(query.all(PENDING,0).filter(row=>Number(row.rowid)<=start));scanCursor=forward;}
  return result;
}
function prepareExpansion(db:DatabaseSync,intent:Intent,host:ProcedureReviewHost):(db:DatabaseSync)=>void {
  const trigger=intent.trigger!,evidence=[...intent.evidence];
  if(trigger.threadId&&trigger.turnId){
    const rows=db.prepare("SELECT id,revision FROM memory_sources WHERE thread_id=? AND turn_id=? AND state='active' AND kind!='turn' ORDER BY id LIMIT 65").all(trigger.threadId,trigger.turnId);
    if(rows.length>MAX_EVIDENCE-1)throw Error("PROCEDURE_EVIDENCE_LIMIT");
    evidence.push(...rows.map(row=>({kind:"source" as const,id:String(row.id),revision:Number(row.revision)})));
  }
  for(const item of intent.evidence.filter(item=>item.kind==="record")){
    const rows=db.prepare("SELECT source_id,source_revision FROM memory_evidence WHERE record_id=? AND record_version=? ORDER BY source_id LIMIT 65").all(item.id,item.revision);
    evidence.push(...rows.map(row=>({kind:"source" as const,id:String(row.source_id),revision:Number(row.source_revision)})));
  }
  // Canonical original handles survive fan-out and are never replaced by summaries.
  const canonical=unique(evidence);if(canonical.length>MAX_EVIDENCE)throw Error("PROCEDURE_EVIDENCE_LIMIT");hydrate(db,canonical,intent.scopeId,host);
  const targets=[...new Map(host.resolveTargets({...trigger,evidence:canonical}).map(target=>[procedureTargetDigest(target),target])).entries()]
    .sort(([a],[b])=>a.localeCompare(b)).map(([,target])=>target);
  if(!targets.length)return db=>save(db,{...intent,status:"complete",reason:"no-applicable-procedure"});
  const targetSetDigest=hash(targets),cursor=intent.targetCursor??0;
  if(intent.targetSetDigest&&intent.targetSetDigest!==targetSetDigest)throw Error("PROCEDURE_TARGET_SET_CHANGED");
  if(!Number.isSafeInteger(cursor)||cursor<0||cursor>targets.length)throw Error("PROCEDURE_TARGET_CURSOR_INVALID");
  const batch=targets.slice(cursor,cursor+16);
  for(const target of batch){
    if(!target.scopeId||!target.ownerId||!target.artifactId||!target.baseRevision||!target.bundleId||!target.threadId||!host.isTargetCurrent(target))throw Error("PROCEDURE_TARGET_STALE");
    // Normalize the work audience without changing the original trigger scope.
    // Every original handle needs fresh authorization for this target audience.
    hydrate(db,canonical,target.scopeId,host);
  }
  return db=>{
    for(const target of batch){
      // Coalesce only unclaimed work. A claimed evaluation snapshot never changes.
      // Explicit owner edits cannot coalesce with automatic learning evidence.
      const artifact=hash([target.scopeId,target.kind,target.ownerId,target.artifactId,target.baseRevision,...(trigger.ownerAuthorized?["owner-authorized"]:[])]);
      const id=`procedure-review:${artifact}:${hash(canonical)}`;if(read(db,id))continue;
      const pending=db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND id LIKE ? ORDER BY rowid LIMIT 16").all(PENDING,`procedure-review:${artifact}:%`)
        .map(row=>JSON.parse(String(row.intent)) as Intent).find(row=>!row.ownerAuthorized&&!row.snapshot&&["pending","deferred"].includes(row.status)&&row.policyRevision===intent.policyRevision&&row.deletionEpoch===intent.deletionEpoch&&row.learningRevision===intent.learningRevision&&unique([...row.evidence,...canonical]).length<=MAX_EVIDENCE);
      if(pending){save(db,{...pending,evidence:unique([...pending.evidence,...canonical]),status:"pending",retryAfter:undefined});continue;}
      save(db,{schema:1,id,scopeId:target.scopeId,target:structuredClone(target),...(trigger.ownerAuthorized?{ownerAuthorized:true as const}:{}),evidence:canonical,status:"pending",policyRevision:intent.policyRevision,deletionEpoch:intent.deletionEpoch,learningRevision:intent.learningRevision});
    }
    const targetCursor=cursor+batch.length;
    save(db,{...intent,evidence:canonical,targetCursor,targetSetDigest,status:targetCursor===targets.length?"complete":"pending"});
  };
}
async function evaluateBounded(host:ProcedureReviewHost,snapshot:ProcedureReviewSnapshot,signal:AbortSignal) {
  const controller=new AbortController();
  const abort=()=>controller.abort(Error("PROCEDURE_REVIEW_CANCELLED"));
  signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();
  const timer=setTimeout(()=>controller.abort(Error("PROCEDURE_REVIEW_TIMEOUT")),60000);timer.unref();
  let rejectAbort:()=>void=()=>{};
  const stopped=new Promise<never>((_resolve,reject)=>{rejectAbort=()=>reject(controller.signal.reason);controller.signal.addEventListener("abort",rejectAbort,{once:true});if(controller.signal.aborted)rejectAbort();});
  try{return await Promise.race([host.evaluate!(structuredClone(snapshot),controller.signal),stopped]);}
  finally{clearTimeout(timer);signal.removeEventListener("abort",abort);controller.signal.removeEventListener("abort",rejectAbort);}
}
function procedureLearningDecision(db:DatabaseSync,snapshot:ProcedureReviewSnapshot,ownerAuthorized?:true){
 if(ownerAuthorized||snapshot.target.kind==="memory-policy")return;
 const sources=snapshot.evidence.flatMap(evidence=>evidence.kind==="source"?[{id:evidence.id,revision:evidence.revision}]:db.prepare("SELECT source_id id,source_revision revision FROM memory_evidence WHERE record_id=? AND record_version=?").all(evidence.id,evidence.revision).map(row=>({id:String(row.id),revision:Number(row.revision)})));
 if(!sources.length)throw Error("needs-owner-approval");
 const evidenceScopeIds=snapshot.evidence.flatMap(evidence=>evidence.kind==="record"?learningEvidenceScopes(db,evidence.id,evidence.revision):[evidence.scopeId]);
 for(const source of sources){
  const row=db.prepare("SELECT thread_id FROM memory_sources WHERE id=?").get(source.id);
  const threadId=row?.thread_id?String(row.thread_id):undefined,bot=learningSourceBot(threadId??null);
  const decision=learningWriteDecision(db,{writer:"procedure-review",sourceId:String(source.id),sourceRevision:Number(source.revision),targetScopeId:snapshot.scopeId,evidenceScopeIds,botId:bot?.id,threadId,target:snapshot.target.kind==="skill"?"skill":"routine-instructions"});
  if(decision.decision!=="auto")throw Error(decision.reason);
 }
}
function claimProcedureReview(id:string,host:ProcedureReviewHost,signal:AbortSignal) {
  const db=database(),version=dataVersion(db);
  // Authorize synchronously before taking the writer lock so committed audience answers can be reused.
  // If another handle committed while we read, leave the queue untouched for the next poll.
  const write = <T>(apply: (db: DatabaseSync) => T) => transaction(locked => {
    if (locked === db && version !== undefined && dataVersion(locked) === version) return apply(locked);
  });
  const persist=<T extends Intent>(intent:T)=>write(db=>{save(db,intent);return intent;});
  const initial=read(db,id);
  if(!initial||["complete","cancelled"].includes(initial.status))return undefined;
  let intent=initial;
  if(intent.status==="running"&&(intent.expiresAt??0)>Date.now())return undefined;
  if(initial.snapshot&&initial.receipt&&host.wasPublished){
    const {snapshot,receipt}=initial;
    const recovered=write(db=>{
      if(!host.wasPublished!(snapshot,receipt))return false;
      save(db,{...initial,status:"complete",reason:"accepted"});return true;
    });
    if(recovered!==false)return undefined;
  }
  // Before hydration, not after it. Two exemptions, both load-bearing:
  // an evaluated review still holds its receipt and must be allowed through
  // to PUBLISH, and a TRIGGER is discovery rather than evaluation — it is
  // what expands into the review rows in the first place, and gating it
  // left the queue empty instead of parked (B34 Q14 caught exactly that).
  // The rows a trigger creates carry no trigger of their own, so they meet
  // this gate on their next visit and come to rest here.
  if(!intent.receipt&&!intent.trigger){
    const open=host.evaluatorAvailable?.();
    if(open&&!open.ready){persist({...intent,status:"deferred",reason:open.reason,retryAfter:Date.now()+60000});return undefined;}
  }
  // Unstarted work can be reauthorized against current grants. Evaluated
  // snapshots keep their original fences and can never inherit a new grant.
  if(!intent.snapshot&&!intent.receipt){
    try{hydrate(db,intent.evidence,intent.scopeId,host);if(intent.target&&!host.isTargetCurrent(intent.target))throw Error("PROCEDURE_TARGET_STALE");}
    catch(error){persist({...intent,status:"cancelled",reason:error instanceof Error?error.message:"PROCEDURE_REVIEW_REVOKED"});return undefined;}
    intent={...intent,...versions(db)};
  }
  try{assertCurrent(db,intent,host);}catch(error){const reason=error instanceof Error?error.message:"PROCEDURE_REVIEW_REVOKED";persist({...intent,status:reason==="PROCEDURE_REVIEW_PAUSED"?"deferred":"cancelled",reason,retryAfter:Date.now()+60000});return undefined;}
  if(signal.aborted){if(intent!==initial)persist(intent);return undefined;}
  if(intent.trigger){
    const deferred=(error:unknown):Intent=>{
      const reason=error instanceof Error?error.message:"PROCEDURE_TARGET_UNAVAILABLE",attempts=(intent.attempts??0)+1;
      return {...intent,status:"deferred",attempts,reason,retryAfter:attempts>=3||reason.endsWith("_LIMIT")?null:Date.now()+60000};
    };
    let apply:ReturnType<typeof prepareExpansion>;
    try{apply=prepareExpansion(db,intent,host);}catch(error){persist(deferred(error));return undefined;}
    write(db=>{try{transaction(apply);}catch(error){save(db,deferred(error));}});
    return undefined;
  }
  if(!host.evaluate&&!intent.receipt||!host.publish){persist({...intent,status:"deferred",reason:"procedure-evaluator-unavailable",retryAfter:Date.now()+60000});return undefined;}
  const evidence=hydrate(db,intent.evidence,intent.scopeId,host);
  const snapshot=intent.snapshot??{requestId:id,scopeId:intent.scopeId,target:intent.target!,evidenceDigest:hash(evidence),policyRevision:intent.policyRevision,deletionEpoch:intent.deletionEpoch,learningRevision:intent.learningRevision,evidence,outcomeBasis:"source-reported" as const};
  try{procedureLearningDecision(db,snapshot,intent.ownerAuthorized);}catch(error){persist({...intent,status:"deferred",reason:error instanceof Error?error.message:"needs-owner-approval",retryAfter:null});return undefined;}
  if(!host.canPublish(snapshot)){persist({...intent,status:"deferred",reason:"scope-widening-unavailable",retryAfter:Date.now()+60000});return undefined;}
  const readiness=host.evaluationReadiness?.(snapshot);
  if(readiness&&!readiness.ready){persist({...intent,status:"deferred",reason:readiness.reason,retryAfter:Date.now()+60000});return undefined;}
  const next={...intent,status:"running" as const,generation:randomUUID(),expiresAt:Date.now()+LEASE_MS,snapshot};
  return persist(next);
}
export async function processProcedureReview(id:string,host:ProcedureReviewHost,signal:AbortSignal) {
  const claim=claimProcedureReview(id,host,signal);
  if(!claim)return {status:"settled" as const};
  try{
    const snapshot=claim.snapshot!;
    const receipt=validateProcedureEvaluationReceipt(snapshot,claim.receipt??await evaluateBounded(host,snapshot,signal));
    const current=()=>{const saved=read(database(),id);if(!saved||saved.generation!==claim.generation||saved.status!=="running"||(saved.expiresAt??0)<Date.now())throw Error("PROCEDURE_LEASE_STALE");assertCurrent(database(),saved,host);if(signal.aborted)throw Error("PROCEDURE_REVIEW_CANCELLED");if(!host.canPublish(snapshot))throw Error("PROCEDURE_AUDIENCE_REVOKED");return saved;};
    // Receipt survives a crash between publication and queue acknowledgement.
    transaction(db=>save(db,{...current(),receipt}));
    // Phase 1 (one commit): decide, and for an automatic change write the intent ahead of the publication (the ledger row in state "publishing").
    const publication=transaction(db=>{
      const saved=current();
      // The one memory gate, before anything can be published: a hold (or a pass still going over earlier memory) puts this off without spending an attempt.
      if(receipt.decision==="accepted"&&memoryGate(db,"automatic-publish")!=="ok"){save(db,{...saved,status:"deferred",reason:"memory-held",retryAfter:Date.now()+60000});return undefined;}
      procedureLearningDecision(db,snapshot,saved.ownerAuthorized);
      if(receipt.decision==="accepted"){
        const landing=host.landing?.(structuredClone(snapshot),structuredClone(receipt))??{mode:"auto" as const,beforeSha256:"",label:""};
        if(landing.mode==="refuse"){save(db,{...saved,status:"complete",receipt,reason:`hard-check:${landing.reason}`});return undefined;}
        if(landing.mode==="suggest"){recordProcedureSuggestion(db,{snapshot,receipt,landing});save(db,{...saved,status:"complete",receipt,reason:"suggested"});return undefined;}
        const change=host.appliedChange?.(snapshot,receipt,landing);
        if(!change){
          // nothing to record (no ledger row): the publication is still the LAST statement, so a throw rolls the rows back
          save(db,{...saved,status:"complete",receipt,reason:receipt.decision});
          if(memoryGate(db,"automatic-publish")!=="ok")throw Object.assign(Error("MEMORY_HELD"),{memoryHeld:true});
          recordProcedureLineage(db,snapshot);
          host.publish!(structuredClone(snapshot),structuredClone(receipt));
          return undefined;
        }
        return {ledgerId:recordAppliedChange(db,{...change,via:"automatic"},Date.now(),{publishing:true}),landing};
      }
      save(db,{...saved,status:"complete",receipt,reason:receipt.decision});
      return undefined;
    });
    if(publication){
      // Phase 2: the external publication, outside any transaction. Phase 3 (second commit) marks it applied. A refusal, a throw or a failed second commit
      // is settled from what the text is now before the error leaves; a crash is settled by the boot and idle sweeps.
      let thrown:unknown;
      try{
        if(memoryGate(database(),"automatic-publish")!=="ok")throw Object.assign(Error("MEMORY_HELD"),{memoryHeld:true});
        host.publish!(structuredClone(snapshot),structuredClone(receipt));
        const landed=host.appliedChange?.(snapshot,receipt,publication.landing);
        transaction(db=>{
          recordProcedureLineage(db,snapshot);
          settleAppliedChange(db,publication.ledgerId,landed?.afterRevision??"");
          const saved=read(db,id);if(saved?.generation===claim.generation&&saved.status==="running")save(db,{...saved,status:"complete",receipt,reason:receipt.decision});
        });
      }catch(error){thrown=error;}
      if(thrown!==undefined){
        const settled=reconcilePublishing(database(),publication.ledgerId);
        if(settled!=="applied")throw thrown;
        try{transaction(db=>{const saved=read(db,id);if(saved?.generation===claim.generation&&saved.status==="running")save(db,{...saved,status:"complete",receipt,reason:receipt.decision});});}catch{/* the lease runs out and the target is seen to have moved on */}
      }
    }
    return {status:"complete" as const,decision:receipt.decision};
  }catch(error){
    const reason=(error as {memoryHeld?:boolean}|undefined)?.memoryHeld===true?"memory-held":error instanceof Error?error.message:"PROCEDURE_REVIEW_FAILED";
    transaction(db=>{const saved=read(db,id);if(saved?.generation===claim.generation&&saved.status==="running"){const held=(error as {memoryHeld?:boolean}|undefined)?.memoryHeld===true,notStarted=isGepaCallNotStarted(error)||held,attempts=(saved.attempts??0)+(notStarted?0:1);save(db,{...saved,status:"deferred",attempts,reason,retryAfter:held?Date.now()+60000:notStarted||host.automaticFailureRetry===false||attempts>=3?null:Date.now()+60000});}});
    return {status:"deferred" as const,reason};
  }
}

/** Host-only preview uses the same original handles and fences as execution. */
export function readProcedureReviewSnapshot(id:string,host:ProcedureReviewHost):ProcedureReviewSnapshot {
  const db=database(),intent=read(db,id);if(!intent?.target||["complete","cancelled"].includes(intent.status))throw Error("PROCEDURE_REVIEW_UNAVAILABLE");
  const current=intent.snapshot?intent:{...intent,...versions(db)};assertCurrent(db,current,host);
  if(intent.snapshot)return structuredClone(intent.snapshot);
  const evidence=hydrate(db,intent.evidence,intent.scopeId,host);
  return {requestId:id,scopeId:intent.scopeId,target:intent.target,evidenceDigest:hash(evidence),policyRevision:current.policyRevision,deletionEpoch:current.deletionEpoch,learningRevision:current.learningRevision,evidence,outcomeBasis:"source-reported"};
}
export function wakeProcedureReview(id:string,options?:{ownerAuthorized?:true}):void {
  transaction(db=>{const intent=read(db,id);if(!intent?.target||["complete","cancelled","running"].includes(intent.status))throw Error("PROCEDURE_REVIEW_UNAVAILABLE");save(db,{...intent,...(options?.ownerAuthorized?{ownerAuthorized:true as const}:{}),status:"pending",reason:undefined,retryAfter:undefined});});
}

// ── write-time lineage (DESIGN-WRITETIME 2.2 and 2.5) ──────────────────────
/** What a procedure review's text rests on: every piece of evidence its snapshot showed the evaluator. The evaluator's prompt is built from
 * these (a prompt part of the host carries them), and a revision the review publishes is written in the evaluator's words over them. */
export function procedureEvidenceRefs(snapshot:Pick<ProcedureReviewSnapshot,"evidence">):LineageRef[] {
  return memoryRefs(snapshot.evidence.map(item=>({kind:item.kind,id:item.id,version:item.revision,scopeId:item.scopeId})));
}
/** A published skill revision rests on the review's evidence (a learned skill is text a model wrote: DESIGN-WRITETIME 2.2, "skill text
 * written by a bot"). The review is not a turn of any thread: writeObjectLineage carries each piece of evidence onto the skill (no prefix).
 * Written in the publication's own commit. */
function recordProcedureLineage(db:DatabaseSync,snapshot:ProcedureReviewSnapshot):void {
  if(snapshot.target.kind!=="skill")return;
  writeObjectLineage(db,murageObjectRef("skill",`${snapshot.target.ownerId}:${snapshot.target.artifactId}`),procedureEvidenceRefs(snapshot));
}
