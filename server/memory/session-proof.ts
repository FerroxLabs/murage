// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-s1s2g. Consumer owners: recall-s1s2g (direct/room dispatch), warm-keep (continuation).
import type { FreshReplaySessionConfirmation } from './fresh-replay-session.ts';
import { database, onDatabaseClose } from '../database.ts';
import { INSTALLATION_MESSAGE_KINDS } from '../installation-message-validation.ts';
import { rowToMessage } from '../transcript-seq.ts';
import { heldStep } from '../observe.ts';
import { hydrateDisclosedMemoryRecord, supersededThreadCheckpoint } from './bundle.ts';
import { existingCaptureScopeId } from './capture-scope.ts';
import { authorityParts } from './authority-epoch.ts';
import { continuationSessionVerdict } from './continuation-settle.ts';
import { denyGeneration, doorEpochVerdict, receiptBookkeepingVerdicts } from './deny-read.ts';
import { revokedReason, readerAudience, ownerDirectChat, type Seen } from './disclosures.ts';
import { accessIncludesRoom, assertMemoryAccess, inMemoryAccessPass, lineageReaderAudience, memoryAccessIsOwnerAudience, memoryAccessNotOwnerAudience, type MemoryAccess } from './policy.ts';
import { recallViewContains, type RecallViewHandle } from './recall-view.ts';
import { isLineageLimit, warmConfirmActive, outputRootsBad, preLineageSessionRevoked, sendReplaySessionCurrent, sessionLineageBad, sessionOutputRoots } from './replay-lineage.ts';
import { LineageAllowance, withSecondLook } from './lineage-allowance.ts';
import type { LineageReader, MemoryRef, SessionKey } from './lineage-types.ts';
import { OWNER_TURN_READER } from './lineage-types.ts';
import { SESSION_LOG_KEEP, sessionCollector, sessionHadFrame } from './session-proof-schema.ts';
import { RECEIPT_LINE_SESSION } from './schema.ts';
import { readTimeRetired } from './read-time-retired.ts';
import { sessionKeyOf } from './session-incarnation.ts';

export type SessionProof = {kind:'resume'} | {kind:'fresh';reason:string;cause:'denied'|'checking'|'overflow'|'no-proof';detail?:string};
/** ownerTurn (1.0.23 deny rule): the proof is asked by the owner's OWN direct turn (index.ts ownerMayKeepPending: the owner's words or the
 * owner's own work, never outside input such as a webhook or a hand-off). Only then, and only in the owner's direct chat, is the session
 * judged by the last settled view (lineage-types.ts OWNER_TURN_READER). */
export type SessionProofContext = {access:MemoryAccess;disclosed?:boolean;checkpoint?:boolean;ownerTurn?:boolean;roomOnly?:(session:string)=>boolean}|{access:undefined;reader:LineageReader;disclosed?:boolean;room?:boolean};
export const SESSION_PROOF=Object.freeze({NEW_RECEIPTS_MAX:64,LOG_SCAN_MAX:4096,CITE_REPROOF_MAX:1024,FOOTPRINT_MAX:32,COLD_ROWS_MAX:1024,ROOM_FLOW_MAX:4096,LOG_KEEP:SESSION_LOG_KEEP});
/** Footprint entries with this prefix are scopes of evidence behind a cited record: watched for a deny, never asserted as readable. */
const EVIDENCE_SCOPE='~';
let meter={rows:0,seeks:0,path:''};
/** Proofs that resumed over a change-log tail they re-read and left unfolded (each later proof re-reads it too, until it is folded). */
let unfoldedTails=0;
export function sessionProofUnfoldedTails():number{return unfoldedTails;}
export function sessionProofMeter(){return {...meter};}
/** Persisted checks read in a format older than v3 (no deny generation, footprints written before evidence scopes, or cites whose
 * derivation evidence was not held: recallleak1h): each is absent. */
let formatUpgrades=0;
export function sessionProofFormatUpgrades():number{return formatUpgrades;}
let commitError:unknown;
let commitFault:(()=>void)|undefined;
export function setSessionProofCommitFaultForTest(hook:(()=>void)|undefined){commitFault=hook;}
const receiptIndexPending=new Error('MEMORY_RECEIPT_INDEX_PENDING');
const fresh=(reason:string,cause:Extract<SessionProof,{kind:'fresh'}>['cause']='denied',detail?:string):SessionProof=>({kind:'fresh',reason,cause,...(detail?{detail}:{})});
const values=(key:SessionKey)=>[key.threadId,key.driverInstance,key.nativeSession] as const;
const readerKey=(a:MemoryAccess)=>JSON.stringify([a.botId,a.humanPrincipal,memoryAccessIsOwnerAudience(a),memoryAccessNotOwnerAudience(a),a.policyRevision,a.deletionEpoch]);
interface Check {
 up_to:number;log_seq:number;recall_epoch:number;view_id:string|null;view_generation:string|null;view_digest:string|null;
 policy_revision:number;deletion_epoch:number;footprint:string;cites:number;seeding:number;checked:number;
}
type ProvenCheck=Check&{scopes:Set<string>|'wide';dg:number};
// Earlier checks may have missed a line replaced without a change-log entry.
const CHECK_VERSION=4;
// DESIGN-B5-PROOF F1: only a current envelope {v:4,s,dg} is a checkpoint. A v1 array, a bare "wide", unparseable text, an unknown version
// or a v2 envelope is absent, so the session is proved again from its receipts (the cold path) or replays fresh; it never resumes on an old
// footprint. recallleak1h: a v2 checkpoint held only its cites' own evidence lines (not the lines of records they were derived from), so
// its receipt watermark and change-log silence prove nothing about those lines.
function parseCheck(row:Check|undefined):ProvenCheck|undefined {
 if(!row)return;
 let value:unknown;
 try{value=JSON.parse(String(row.footprint));}catch{value=undefined;}
 const v=value as {v?:unknown;s?:unknown;dg?:unknown}|null|undefined;
 const scopes=v&&typeof v==='object'&&!Array.isArray(v)&&v.v===CHECK_VERSION?(v.s==='wide'?'wide':Array.isArray(v.s)&&v.s.length<=SESSION_PROOF.FOOTPRINT_MAX&&v.s.every(scope=>typeof scope==='string')?new Set<string>(v.s):undefined):undefined;
 if(!scopes||!Number.isSafeInteger(v!.dg)||Number(v!.dg)<0){formatUpgrades++;return;}
 return {...row,scopes,dg:Number(v!.dg)};
}
/** The cited record and every record it was derived from, by replay-lineage.ts's chain rule (same owner-correction exclusion, LIMIT 66). */
const CITE_CHAIN=`WITH RECURSIVE chain(id,version) AS (
 SELECT ?1,?2 UNION SELECT d.parent_id,d.parent_version FROM memory_derivations d JOIN chain c ON d.child_id=c.id AND d.child_version=c.version
 LEFT JOIN memory_records child ON child.id=d.child_id AND child.version=d.child_version
 WHERE NOT (COALESCE(child.assertion,'')='owner-statement' AND COALESCE(child.supersedes_id,'')=d.parent_id) LIMIT 66)`;
// A live turn may give idle maintenance its remaining opportunity to seed. Never
// mint access for maintenance: a dead turn capability cannot authorize hydration.
const seedAccesses=new Map<string,MemoryAccess>();
let closeHooked=false,seedAfter='';
function rememberAccess(access:MemoryAccess){
 if(!closeHooked){closeHooked=true;onDatabaseClose(()=>{seedAccesses.clear();seedAfter='';});}
 const key=JSON.stringify([access.botId,access.threadId]);seedAccesses.delete(key);seedAccesses.set(key,access);
 if(seedAccesses.size>128)seedAccesses.delete(seedAccesses.keys().next().value!);
}

/** The only retained-session decision. Every miss is an authorized fresh replay. */
export function proveRetainedSession(allowance:LineageAllowance,key:SessionKey,ctx:SessionProofContext):SessionProof {
 if(ctx.access&&key.threadId!==ctx.access.threadId)throw new Error('MEMORY_SCOPE_DENIED');
 return prove(allowance,key,ctx,false);
}
export function proveRetainedSessionAtSubmission(allowance:LineageAllowance,key:SessionKey,ctx:Extract<SessionProofContext,{access:MemoryAccess}>,confirmation:FreshReplaySessionConfirmation):SessionProof {
 if(key.threadId!==ctx.access.threadId)throw new Error('MEMORY_SCOPE_DENIED');
 return prove(allowance,key,ctx,false,false,()=>confirmation.submissionSessionCurrent(key,ctx.access.generation));
}
function prove(allowance:LineageAllowance,key:SessionKey,ctx:SessionProofContext,seeding:boolean,birth=false,submissionCurrent?:()=>boolean,initialFrame=false):SessionProof {
 meter={rows:0,seeks:0,path:ctx.access?'proof':'recall-free'};
 let result:SessionProof={kind:'resume'};
 const why:{reason?:string}={};
 heldStep('memory.session-check',()=>withSecondLook(allowance,why,a=>{
  try { result=inMemoryAccessPass(()=>proofWork(a,key,ctx,seeding,birth,submissionCurrent,initialFrame)); }
  catch(error) {
   if(isLineageLimit(error)||a.hit)result=fresh('lineage-warming','checking');
   else if(error===commitError){commitError=undefined;throw error;}
   else if(error===receiptIndexPending)result=fresh('receipt-index-pending','checking');
   else if(error instanceof Error && error.message==='MEMORY_SCOPE_DENIED')result=fresh('scope-left-view');
   else result=fresh('check-failed','checking');
  }
  if(result.kind==='fresh')why.reason=result.cause==='checking'?'lineage-warming':result.reason;
  return result.kind==='fresh';
 }));
 return result;
}
// A proof needs the cited row's identity and a known visibility state.
function proofMessage(row:Record<string,unknown>,id:string) {
 const message=rowToMessage({json:String(row.json)});
 if(!message||!id||message.id!==id||message.role!==row.role||message.kind!==row.kind||message.at!==row.at
  ||!Number.isFinite(message.at)||(message.role!=='user'&&message.role!=='bot')||!INSTALLATION_MESSAGE_KINDS.includes(message.kind))return;
 const flag=message.withheldFromBots;
 return flag===undefined||typeof flag==='boolean'||flag==='checking'||flag==='forgotten' ? message : undefined;
}
function proofWork(a:LineageAllowance,key:SessionKey,ctx:SessionProofContext,seeding:boolean,birth:boolean,submissionCurrent?:()=>boolean,initialFrame=false):SessionProof {
 const db=database(),thread=key.threadId,args=values(key);
 // All local SQL reads reserve and pay their ceiling BEFORE touching SQLite.
 const one=(sql:string,...params:Array<string|number|null>)=>{a.spendRows(thread,1);meter.seeks++;return db.prepare(sql).get(...params);};
 const page=(limit:number,sql:string,...params:Array<string|number|null>)=>{a.reserveRows(thread,limit);const rows=db.prepare(sql).all(...params);a.spendRows(thread,rows.length);meter.rows+=rows.length;return rows;};
 // MAIN ruling CJ-4: keyed by its session index this is one seek. While that index is missing (its build is pending or failed) the same
 // statement would walk every receipt line, so the proof waits ('checking', a fresh session) instead of scanning.
 const receiptLineOf=():boolean=>{
  if(!one("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?",RECEIPT_LINE_SESSION.name))throw receiptIndexPending;
  return !!one('SELECT 1 FROM memory_receipt_lines WHERE session_no=(SELECT no FROM memory_session_no WHERE thread_id=? AND driver_instance=? AND native_session=?) LIMIT 1',...args);
 };
 const access=ctx.access;
 if(access && thread!==access.threadId)throw new Error('MEMORY_SCOPE_DENIED');
 a.spendNodes(thread,1);meter.seeks++;
 const room=access ? accessIncludesRoom(access) : ctx.room;
 // Room sessions have no direct replay certificate. sendReplaySessionCurrent
 // also consults install-wide direct replay epochs, so it is direct-only.
 if(!birth && !room && !sendReplaySessionCurrent(thread,key.driverInstance,key.nativeSession)) {
  // Recall-free room keys are identified from durable room scope authority,
  // never from a caller-supplied audience flag.
  const view=!access?ctx.reader.audience?.view:undefined;
  const roomView=view&&one('SELECT 1 FROM memory_recall_views WHERE view_id=? AND generation=? AND room_reader=1',view.viewId,view.generation);
  if(!roomView&&!(access&&submissionCurrent?.()))return fresh('send-replay-changed');
 }
 a.spendNodes(thread,1);meter.seeks++;
 const door=doorEpochVerdict(db,key);
 // S3 precedes the door diagnostic: no lineage must always be explicit.
 const lineage=one('SELECT first_lsn,last_lsn FROM memory_session_lineage WHERE thread_id=? AND driver_instance=? AND native_session=?',...args);
 if(!lineage)return fresh('no-session-lineage','no-proof');
 if(door.state!=='shown')return fresh('writetime-door-epoch',door.state==='checking'?'checking':'denied');
 a.spendNodes(thread,1);meter.seeks++;
 // An owner room without a recall frame judges its session by content.
 // With recall, keep concrete audience denials and prove isolation before skipping an audience window.
 const ownerRoom=room===true&&(access ? memoryAccessIsOwnerAudience(access) : ctx.reader.audience?.owner===true);
 const reader=access?(ownerDirectChat(thread,access)?(ctx.access&&ctx.ownerTurn===true?OWNER_TURN_READER:{audience:null}):{audience:lineageReaderAudience(access)}):ownerRoom?{audience:null}:ctx.reader;
 let roomPending=false, roomScope:string|undefined;
 {
  // A fresh first frame seeds its checkpoint. Resuming requires the live session's complete input history.
  const roomOnly=ownerRoom&&ctx.access ? ()=>{
   if(!birth&&!ctx.roomOnly?.(key.nativeSession))return false;
   roomScope=existingCaptureScopeId(db,thread);
   // Task threads and project desks capture into the room's own scope, so one scope in the footprint isolates this room only when no other
   // thread or scope ever flowed into it. No index of its own (1.0.25 sets aside memory holding a schema object it does not know, MAIN :23555),
   // so the read is bounded instead: past ROOM_FLOW_MAX edges isolation is unproven and the room is not isolated.
   if(roomScope!==undefined) {
    const flow=one('SELECT count(*) AS n,max(to_thread=? AND from_thread<>?) AS hit FROM (SELECT from_thread,to_thread FROM main.memory_thread_flow LIMIT ?)','scope:'+roomScope,thread,SESSION_PROOF.ROOM_FLOW_MAX+1);
    if(!flow||Number(flow.n)>SESSION_PROOF.ROOM_FLOW_MAX||flow.hit)return false;
   }
   // The line head also folds in the scopes of replies from other members.
   const head=one(`SELECT footprint FROM main.memory_line_lineage
    WHERE thread_no=(SELECT no FROM main.memory_thread_no WHERE thread_id=?) AND lsn<=? ORDER BY lsn DESC LIMIT 1`,thread,Number(lineage.last_lsn));
   if(!head)return false;
   if(head.footprint!==null) {
    const scopes=page(2,'SELECT scope_id FROM main.memory_scope_sets WHERE set_id=? LIMIT 2',Number(head.footprint));
    if(scopes.length!==1||scopes[0]!.scope_id!==roomScope)return false;
   }
   // Seek either side of this room in the session key, skipping all of its own messages.
   if(['<','>'].some(op=>one(`SELECT 1 FROM main.memory_session_check_messages
    WHERE thread_id=? AND driver_instance=? AND native_session=? AND source_thread${op}? LIMIT 1`,...args,thread)))return false;
   roomPending=true;
   return true;
  } : undefined;
  const verdict=continuationSessionVerdict(db,key,reader,a,roomOnly);
  if(verdict.state==='withheld'&&verdict.reason==='deny-session'&&access&&!memoryAccessNotOwnerAudience(access)) {
   assertMemoryAccess(access);
   // A session refusal precedes the tail proof; persist only positively denied receipt content within that same allowance.
   try {
    const receipts=page(SESSION_PROOF.NEW_RECEIPTS_MAX,'SELECT bundle_id,record_versions,source_versions,state FROM memory_disclosures WHERE thread_id=? AND driver_instance=? AND native_session=? ORDER BY rowid DESC LIMIT ?',...args,SESSION_PROOF.NEW_RECEIPTS_MAX);
    for(const receipt of receipts) {
     if(receipt.state==='revoked')continue;
     const records=JSON.parse(String(receipt.record_versions)),sources=JSON.parse(String(receipt.source_versions));
     if(!Array.isArray(records)||!Array.isArray(sources)||records.length>256||sources.length>1024)continue;
     const refs:MemoryRef[]=[...records.map(r=>({kind:'record' as const,id:r.id,version:r.version})),...sources.map(s=>({kind:'source' as const,id:s.id,version:s.revision}))];
     a.spendNodes(thread,refs.length+1);
     if([...receiptBookkeepingVerdicts(db,refs,reader).values()].some(v=>v.state==='withheld'))db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=? AND state!='revoked'").run(receipt.bundle_id);
    }
   }catch { /* incomplete bookkeeping never changes the proven session refusal */ }
  }
  if(verdict.state==='withheld'&&verdict.reason==='watermark'&&access) {
   // The O(1) watermark says only that the session's oldest receipt predates a policy or deletion-epoch move. A session with no
   // checkpoint left (expired, or never written) has that receipt name the move, as its own check does; the reset is the same.
   try {
    if(!one('SELECT 1 FROM memory_session_checks WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args)) {
     const oldest=one('SELECT * FROM memory_disclosures WHERE thread_id=? AND driver_instance=? AND native_session=? ORDER BY rowid LIMIT 1',...args);
     // only a receipt whose epoch differs is asked: revokedReason answers from the receipt's own row and reads no record
     if(oldest&&oldest.deletion_epoch!==access.deletionEpoch&&revokedReason(a,oldest as never,access)==='deletion-epoch')return fresh('memory-changed (deletion-epoch)','denied',verdict.reason);
    }
   }catch { /* an unread receipt names nothing: the watermark verdict below stands */ }
  }
  if(verdict.state!=='shown')return fresh(verdict.state==='checking'?'checking':`writetime-${verdict.reason}`,verdict.state==='checking'?'checking':'denied',verdict.reason);
 }
 const hasReceipt=!!one('SELECT 1 FROM memory_disclosures WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args);
 if(!access) {
  if(ctx.disclosed||hasReceipt
   ||receiptLineOf()
   ||(one("SELECT 1 FROM sqlite_schema WHERE name='memory_session_roots'")&&one("SELECT 1 FROM memory_session_roots WHERE thread_id=? AND driver_instance=? AND native_session=? AND set_id!='' LIMIT 1",...args)))return fresh('held-session-holds-recall','no-proof');
  a.spendRows(thread,1);meter.seeks++;const hadFrame=sessionHadFrame(db,key);
  if(hadFrame===true)return fresh('held-session-holds-recall','no-proof');
  if(hadFrame===undefined||ctx.disclosed===undefined)return fresh('no-receipts','no-proof');
  return {kind:'resume'};
 }
 assertMemoryAccess(access);
 const checkpoint = ctx.access === undefined || ctx.checkpoint !== false;
 if(checkpoint)rememberAccess(access);
 const rk=readerKey(access);
 const check=parseCheck(one('SELECT * FROM memory_session_checks WHERE thread_id=? AND driver_instance=? AND native_session=? AND reader_key=?',...args,rk) as unknown as Check|undefined);
 // An invalidated session must finish bounded reclamation before its shared dependent rows can seed a new proof.
 if(!check&&!one('SELECT 1 FROM memory_session_checks WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args)
  &&(one('SELECT 1 FROM memory_session_check_cites WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args)
   ||one('SELECT 1 FROM memory_session_check_messages WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args)))return fresh('session-proof-cleanup','checking');
 const state=one('SELECT had_frame FROM memory_session_state WHERE thread_id=? AND driver_instance=? AND native_session=?',...args);
 const hadFrame=state?Number(state.had_frame)!==0:undefined;
 // MAIN RULING 1115-RECALL-GROK-Q1Q2: an empty provider event is only a bit,
 // never a checkpoint. Prove all three absence claims even after a crash.
 const receiptLine=receiptLineOf();
 // the root-set reclaim may have handed the table back: no table, no root
 const nonemptyRoots=!!one("SELECT 1 FROM sqlite_schema WHERE name='memory_session_roots'")&&!!one("SELECT 1 FROM memory_session_roots WHERE thread_id=? AND driver_instance=? AND native_session=? AND set_id!='' LIMIT 1",...args);
 if(!check&&!birth) {
  if(!hasReceipt&&hadFrame===false&&!receiptLine&&!nonemptyRoots)return {kind:'resume'};
  if(!hasReceipt)return fresh('no-receipts','no-proof');
 }
 if(!hasReceipt&&ctx.disclosed===true&&(!check||check.up_to>0||hadFrame!==false))return fresh('no-receipts','no-proof');
 if(hasReceipt&&!check&&hadFrame===undefined)return fresh('upgrade-session-holds-recall','no-proof');
 const epoch=()=>Number(one('SELECT epoch FROM memory_recall_epoch WHERE id=1')?.epoch);
 // DESIGN-B5-PROOF F2: the log's high-water mark (main: the TEMP schema has its own sqlite_sequence). AUTOINCREMENT keeps it when the
 // newest row is deleted (a ROLLBACK restores it), so a lost row can never make the log look unchanged.
 const seq=()=>Number(one("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name='memory_session_change_log'),0) AS seq")?.seq);
 const before={deny:denyGeneration(db),epoch:epoch(),seq:seq(),parts:authorityParts()};
 // record and source changes logged since the checkpoint that none of its cites names: a receipt newer than the checkpoint may cite them
 const loggedUncited=new Set<string>();
 if(before.deny<0)return fresh('changed:deny','checking');
 let footprint:Set<string>|'wide'=check?(check.scopes==='wide'?'wide':new Set<string>(check.scopes)):new Set<string>();
 let recheckedCheckpoint=false;
 if(check) {
  if(check.policy_revision!==access.policyRevision||check.deletion_epoch!==access.deletionEpoch)return fresh('writetime-watermark');
  // A full current view cannot certify the narrower grant recorded by explicit revalidation.
  if(access.scopeDigest) {
   if(footprint==='wide' || footprint.size>SESSION_PROOF.FOOTPRINT_MAX)return fresh('footprint-wide','checking');
   for(const scope of footprint)if(!scope.startsWith(EVIDENCE_SCOPE)){a.spendRows(thread,1);meter.seeks++;assertMemoryAccess(access,scope);}
  }
  // A committed scope mark can precede the revoke generation bump.
  if(footprint!=='wide' && footprint.size>0 && one("SELECT 1 FROM json_each(?) f WHERE EXISTS(SELECT 1 FROM memory_deny WHERE kind='scope' AND id IN (f.value,CASE WHEN substr(f.value,1,1)=? THEN substr(f.value,2) END)) LIMIT 1",JSON.stringify([...footprint]),EVIDENCE_SCOPE))return fresh('changed:deny');
  if(check.dg!==before.deny) {
   if(footprint==='wide')return fresh('changed:deny','checking');
   // An evidence-only entry is watched for a deny (above, and in the change log), never asserted as a scope this reader holds.
   for(const scope of footprint)if(!scope.startsWith(EVIDENCE_SCOPE))assertMemoryAccess(access,scope);
  }
  if(check.recall_epoch!==before.epoch || check.view_digest!==access.view.digest) {
   const prior:RecallViewHandle|undefined=check.view_id&&check.view_generation&&check.view_digest?{viewId:check.view_id,generation:check.view_generation,digest:check.view_digest}:undefined;
   a.spendRows(thread,1);meter.seeks++;
   if(!prior||!recallViewContains(db,access.view,prior)) {
    if(footprint==='wide')return fresh('footprint-wide','checking');
    for(const scope of footprint)if(!scope.startsWith(EVIDENCE_SCOPE))assertMemoryAccess(access,scope);
   }
  }
  // DESIGN-B5-PROOF F2 (MAIN Q4): a log that cannot be shown continuous from the checkpoint to the high-water mark refuses.
  if(before.seq<check.log_seq)return fresh('change-log-rewound','denied');
  // the trim trigger deletes only seq=NEW.seq-LOG_KEEP
  const trimmed=check.log_seq<before.seq-SESSION_PROOF.LOG_KEEP,span=before.seq-check.log_seq;
  const denyGenerations=new Set<string>();
  if(trimmed||span>SESSION_PROOF.LOG_SCAN_MAX) {
   // MAIN RULING 1115-RECALL-DESIGN-GROK: neither trimmed history nor
   // an oversized log can prove that held cross-room lines stayed visible.
   if(check.cites>SESSION_PROOF.CITE_REPROOF_MAX)return fresh('cite-overflow','overflow');
   if(check.cites>0 || Number(lineage.last_lsn)>0)return fresh('change-log-span','overflow');
  } else if(span>0) {
   const changes=page(span,'SELECT id FROM memory_session_change_log WHERE seq>? ORDER BY seq LIMIT ?',check.log_seq,SESSION_PROOF.LOG_SCAN_MAX);
   // distinct seqs in (log_seq, high-water]: exactly span rows if and only if none is missing. Counted before any row is read.
   if(changes.length!==span)return fresh('change-log-gap','denied');
   for(const change of changes) {
    const id=String(change.id),at=id.indexOf(':'),kind=id.slice(0,at),ref=id.slice(at+1);
    let relevant=false;
    if(kind==='record'||kind==='source') {
     const held=page(2,'SELECT bundle_id,ref_version FROM memory_session_check_cites WHERE thread_id=? AND driver_instance=? AND native_session=? AND kind=? AND ref_id=? LIMIT 2',...args,kind,ref),cite=held[0];
     relevant=!!cite;
     if(!cite)loggedUncited.add(id);
     if(cite&&held.length===1&&kind==='record'&&supersededThreadCheckpoint(ref,Number(cite.ref_version),access)) {
      hydrateDisclosedMemoryRecord(ref,Number(cite.ref_version),access,{allowance:a,ownerTurn:reader===OWNER_TURN_READER});
      relevant=false;recheckedCheckpoint=true;
     }
     if(relevant&&cite&&!memoryAccessNotOwnerAudience(access))db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=? AND thread_id=? AND driver_instance=? AND native_session=? AND state!='revoked'").run(cite.bundle_id,...args);
    }
    else if(kind==='receipt')relevant=!!one('SELECT 1 FROM memory_disclosures WHERE bundle_id=? AND thread_id=? AND driver_instance=? AND native_session=?',ref,...args);
    else if(kind==='deny-thread')relevant=ref===thread || !!one('SELECT 1 FROM memory_session_check_messages WHERE thread_id=? AND driver_instance=? AND native_session=? AND source_thread=? LIMIT 1',...args,ref) || !!one('SELECT 1 FROM memory_thread_flow WHERE from_thread=? AND to_thread=? AND first_lsn<=?',ref,thread,Number(lineage.last_lsn));
    else if(kind==='deny-gen')denyGenerations.add(ref);
    else if(kind==='deny-scope')relevant=footprint==='wide'||footprint.has(ref)||footprint.has(EVIDENCE_SCOPE+ref);
    else if(kind==='line') {
     const split=ref.indexOf('\u0000'),from=ref.slice(0,split),message=ref.slice(split+1);
     if(split<0)return fresh('changed:line');
     if(from===thread){const held=one('SELECT lsn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND message_id=?',thread,message);relevant=!held||Number(held.lsn)<=Number(lineage.last_lsn);}
     else relevant=false;
     relevant=relevant || !!one('SELECT 1 FROM memory_session_check_messages WHERE thread_id=? AND driver_instance=? AND native_session=? AND source_thread=? AND message_id=?',...args,from,message) || !!one('SELECT 1 FROM memory_thread_flow WHERE from_thread=? AND to_thread=? AND first_lsn<=?',from,thread,Number(lineage.last_lsn));
     if(relevant) {
      const line=one('SELECT json,role,kind,at FROM messages WHERE thread_id=? AND id=?',from,message);
      if(line) {
       const changed=proofMessage(line,message);
       if(!changed)return fresh('cold-withhold-unproven','no-proof');
       if(changed.withheldFromBots==='checking')return fresh('checking','checking');
      }
     }
    } else return fresh('change-log-unknown','checking');
    if(relevant)return fresh(`changed:${kind}`);
   }
  }
  // MAIN Q4: a deny generation the window cannot show reached (its row missing, trimmed, never logged) reads as changed.
  const now=before.deny;
  if(now<0)return fresh('deny-generation-unproven','checking');
  if(now<check.dg||(now!==check.dg&&!denyGenerations.has(String(now))))return fresh('deny-generation-unproven','denied');
 }
 const cold=seeding||!check||check.seeding===1,limit=cold?SESSION_PROOF.COLD_ROWS_MAX:SESSION_PROOF.NEW_RECEIPTS_MAX;
 meter.path=cold?'cold':'incremental';
 const rows=page(limit+1,'SELECT rowid AS rid,bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,policy_revision,deletion_epoch,state,created_at FROM memory_disclosures WHERE thread_id=? AND driver_instance=? AND native_session=? AND rowid>? ORDER BY rowid LIMIT ?',...args,check?.up_to??0,limit+1);
 if(!cold&&rows.length>limit)return fresh('new-receipts-overflow','overflow');
 const more=rows.length>limit;
 const seen:Seen={records:new Set(),sources:new Set()},cites:Array<{kind:string;id:string;version:number;bundleId:string}>=[];
 let upTo=check?.up_to??0;
 const messages=new Map<string,{thread:string;id:string}>();
 const recordSources=new Map<string,Array<{id:string;own:boolean}>>(),scopes=new Map<string,string>();
 const checkedSources=new Set<string>();
 // L07: each cited memory_records / memory_sources row is read once per proof; its scope is reused by the cite check below
 const recordRows=new Map<string,{scope:string;kind:string}|null>(),sourceScopes=new Map<string,string>();
 for(const row of rows.slice(0,limit)) {
  const recordRefs=JSON.parse(String(row.record_versions)),sourceRefs=JSON.parse(String(row.source_versions));
  if(!Array.isArray(recordRefs)||!Array.isArray(sourceRefs)||recordRefs.length>256||sourceRefs.length>1024)return fresh('receipt-cite-overflow','overflow');
  if(check&&check.up_to>0)for(const record of recordRefs) {
   const ref=`${record.id}@${record.version}`;
   if(!seen.records.has(ref)&&one("SELECT 1 FROM memory_session_check_cites c JOIN memory_disclosures d ON d.bundle_id=c.bundle_id WHERE c.thread_id=? AND c.driver_instance=? AND c.native_session=? AND c.kind='record' AND c.ref_id=? AND c.ref_version=? AND d.rowid<=?",...args,record.id,record.version,check.up_to))seen.records.add(ref);
  }
  const reason=revokedReason(a,row,access,seen,reader===OWNER_TURN_READER);
  if(reason) {
   if(reason.includes('MEMORY_SCOPE_DENIED'))return fresh('scope-left-view');
   if(!memoryAccessNotOwnerAudience(access))db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=? AND state!='revoked'").run(row.bundle_id);
   // A logged change to a source or record this receipt itself cites is the same cause the checkpoint's cites name as changed:<kind>;
   // which receipt disclosed it does not change the reason. A receipt-level cause (state, policy, epoch) keeps its own name.
   const receiptLevel=reason==='receipt-already-revoked'||reason==='policy-revision'||reason==='deletion-epoch';
   const logged=receiptLevel?undefined:(sourceRefs.some((r:{id:string})=>loggedUncited.has(`source:${r.id}`))?'source':recordRefs.some((r:{id:string})=>loggedUncited.has(`record:${r.id}`))?'record':reason.startsWith('source ')?'source':undefined);
   return fresh(logged?`changed:${logged}`:`memory-changed (${reason})`);
  }
  // Cold receipts must prove their cited messages even when the old read-time
  // judge has retired. Warm receipts also collect these identities for P3c.
  const sourceIds=new Set<string>(sourceRefs.map((r:{id:string})=>r.id));
  for(const record of recordRefs) {
   const ref=JSON.stringify([record.id,record.version]);
   let known=recordRows.get(ref);
   if(known===undefined){const row=one('SELECT scope_id,kind FROM memory_records WHERE id=? AND version=?',record.id,record.version);known=row?{scope:String(row.scope_id),kind:String(row.kind)}:null;recordRows.set(ref,known);}
   if(known)scopes.set(JSON.stringify(['record',record.id,record.version]),known.scope);
   // recallleak1h: the words a cited record holds are the evidence of the record and of every record it was derived from (an owner
   // correction copies or drops its parent's rows), by the chain rule recall and replay read (replay-lineage.ts: an owner correction's
   // superseded words are history, not a dependency). memory_evidence has a row per source, revision and byte range, so the read is of
   // DISTINCT sources; a chain longer than 64 or more than 1024 sources is not proved, never judged on a cut list. The limit is checked
   // before any checkpoint filter below, so a checkpoint is refused on the same count as any other record.
   let evidence=recordSources.get(ref);
   if(!evidence){
    // one read: the chain's length rides on every row (a record with no evidence still returns it, its source_id NULL)
    const rows=page(1025,`${CITE_CHAIN},depth(n) AS (SELECT count(*) FROM chain) SELECT k.n AS depth,g.source_id,g.own FROM depth k LEFT JOIN (
     SELECT e.source_id,min(c.id=?1 AND c.version=?2) AS own FROM chain c CROSS JOIN memory_evidence e ON e.record_id=c.id AND e.record_version=c.version GROUP BY e.source_id) g ORDER BY g.source_id LIMIT 1025`,record.id,record.version);
    if(Number(rows[0]?.depth)>64||rows.length>1024)return fresh('receipt-cite-overflow','overflow');
    evidence=rows.filter(row=>row.source_id!==null).map(row=>({id:String(row.source_id),own:Number(row.own)===1}));recordSources.set(ref,evidence);
   }
   // 1.0.23 fencebundle: a thread checkpoint is disclosed by lines (readable.ts CheckpointLines): the receipt cites exactly the sources of
   // the lines it showed (already in sourceIds), so only those of its own evidence are this session's words; a line it left out (hidden
   // since or before) is not re-read here. Evidence of a record it was derived from is always held (own is min(own): a shared source counts
   // as derived).
   const shownOnly=known?.kind==='checkpoint';
   for(const {id,own} of evidence)if(!shownOnly||!own)sourceIds.add(id);
  }
  if(sourceIds.size>1024)return fresh('receipt-cite-overflow','overflow');
  for(const id of sourceIds) {
   if(checkedSources.has(id))continue;checkedSources.add(id);
   const source=one('SELECT thread_id,message_id,scope_id FROM memory_sources WHERE id=?',id);
   if(!source)return fresh('memory-changed');
   sourceScopes.set(id,String(source.scope_id));
   // MAIN ruling CJ-2: a cited record rests on this source, so a later deny of the source's scope must reset the session even
   // when no receipt cites that scope itself. Kept for the deny check only: the reader need not hold the evidence's scope.
   if(footprint!=='wide'&&!footprint.has(String(source.scope_id))){footprint.add(EVIDENCE_SCOPE+String(source.scope_id));if(footprint.size>SESSION_PROOF.FOOTPRINT_MAX)footprint='wide';}
   if(source.thread_id===null&&source.message_id===null)continue; // non-message source
   if(typeof source.thread_id!=='string'||typeof source.message_id!=='string')return fresh('cold-withhold-unproven','no-proof');
   messages.set(JSON.stringify([source.thread_id,source.message_id]),{thread:source.thread_id,id:source.message_id});
   const message=one('SELECT json,role,kind,at FROM messages WHERE thread_id=? AND id=?',source.thread_id,source.message_id);
   const line=one('SELECT lsn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND message_id=?',source.thread_id,source.message_id);
   if(!message||!line)return fresh('cold-withhold-unproven','no-proof');
   const cited=proofMessage(message,source.message_id);
   if(!cited)return fresh('cold-withhold-unproven','no-proof');
   const withheld=cited.withheldFromBots;
   if(withheld==='checking')return fresh('checking','checking');
   if(withheld)return fresh('changed:line');
  }
  for(const kind of ['record','source'] as const) {
   const refs=JSON.parse(String(row[kind==='record'?'record_versions':'source_versions'])) as Array<{id:string;version?:number;revision?:number}>;
   if(refs.length>(kind==='record'?256:1024))return fresh('receipt-cite-overflow','overflow');
   for(const ref of refs) {
    cites.push({kind,bundleId:String(row.bundle_id),id:ref.id,version:Number(kind==='record'?ref.version:ref.revision)});
    const citeKey=JSON.stringify([kind,ref.id,kind==='record'?ref.version:ref.revision]);
    let scope=scopes.get(citeKey)??(kind==='source'?sourceScopes.get(ref.id):undefined);
    if(scope===undefined){
     const current=one(`SELECT scope_id FROM ${kind==='record'?'memory_records':'memory_sources'} WHERE id=?${kind==='record'?' AND version=?':''}`,ref.id,...(kind==='record'?[Number(ref.version)]:[]));
     if(!current)return fresh('memory-changed');scope=String(current.scope_id);scopes.set(citeKey,scope);
    }
    assertMemoryAccess(access,scope);
    if(footprint!=='wide'){footprint.add(scope);if(footprint.size>SESSION_PROOF.FOOTPRINT_MAX)footprint='wide';}
   }
  }
  upTo=Number(row.rid);
 }
 if(cold&&hasReceipt&&readTimeRetired(db)&&!birth&&!initialFrame&&!check)return fresh('cold-withhold-unproven','no-proof');
 if(roomPending) {
  // New receipt cites are not in the checkpoint yet. Even the room's own capture scope can include other threads.
  if(footprint==='wide'||[...footprint].some(id=>!roomScope||(id!==roomScope&&id!==EVIDENCE_SCOPE+roomScope))
   ||[...messages.values()].some(message=>message.thread!==thread))
   return fresh('checking','checking','pending');
 }
 if(!more) {
  const bad=new Set<string>();
  if(sessionLineageBad(a,thread,key.driverInstance,key.nativeSession,ownerDirectChat(thread,access)?null:readerAudience(a,access,seen),bad)) {
   if(!a.hit&&!memoryAccessNotOwnerAudience(access))for(const id of bad)db.prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=?").run(id);
   return fresh(a.hit?'lineage-warming':'lineage',a.hit?'checking':'denied');
  }
  const roots=sessionOutputRoots(a,thread,key.driverInstance,key.nativeSession),why:{reason?:string}={};
  if(roots.over)return fresh(roots.unproven?'lineage-warming':'root-ceiling','checking');
  if(outputRootsBad(a,roots,why))return fresh(a.hit?'lineage-warming':'session-roots',a.hit?'checking':'denied');
  if(preLineageSessionRevoked(rows.length?rows:hasReceipt?[{}]:[],thread,key.driverInstance,key.nativeSession))return fresh('pre-lineage');
 }
 const after={deny:denyGeneration(db),epoch:epoch(),seq:seq(),parts:authorityParts()};
 if(checkpoint&&!db.isTransaction&&before.deny===after.deny&&before.epoch===after.epoch&&before.seq===after.seq&&before.parts?.stamp===after.parts?.stamp) {
  // Recheck benign log tails; coalesce their writes until 64 changes or the liveness refresh.
  // CJ-5: the idle warmer's work pass (a warm allowance) folds a tail instead of coalescing it, so the next turn's proof re-reads none; a
  // proof that leaves one unfolded counts it, and the warm confirm reads that count (lineage-warm.ts: such a thread is not warm yet).
  if(check && !recheckedCheckpoint && check.seeding===0 && check.dg===before.deny && rows.length===0 && before.seq>=check.log_seq && before.seq-check.log_seq<64 && check.recall_epoch===before.epoch
   && check.view_id===access.view.viewId && check.view_generation===access.view.generation && check.view_digest===access.view.digest
   && !warmConfirmActive() && Date.now()-check.checked<60_000 && !(a.scope==='warm'&&before.seq>check.log_seq)){if(before.seq>check.log_seq)unfoldedTails++;return {kind:'resume'};}
  // data_version by the PRAGMA statement on this connection, never the shadowable pragma_data_version table form (MAIN 11-21 DATA_VERSION
  // READS); total_changes() moves only by this connection's own statements, none of which runs between the two reads, and under the
  // writer lock below both reads see the one snapshot of that transaction
  const guard=()=>({writes:one('SELECT total_changes() AS writes')?.writes,version:Number(db.prepare('PRAGMA data_version').get()?.data_version)});
  const lockGuard=guard();
  try{commitFault?.();}catch(error){commitError=error;throw error;}
  db.exec('BEGIN IMMEDIATE');
  try {
   // Re-read under the writer lock: another connection cannot slip a change
   // between the generation comparison and this checkpoint's commit.
   const locked=guard();
   if(before.deny===denyGeneration(db)&&before.epoch===epoch()&&before.seq===seq()&&lockGuard?.writes===locked?.writes&&lockGuard?.version===locked?.version) {
    const insert=db.prepare('INSERT OR IGNORE INTO memory_session_check_cites VALUES(?,?,?,?,?,?,?)');
    let count=Number(one('SELECT cites FROM memory_session_checks WHERE thread_id=? AND driver_instance=? AND native_session=? LIMIT 1',...args)?.cites??0);
    for(const c of cites)count+=Number(insert.run(...args,c.kind,c.id,c.version,c.bundleId).changes);
    for(const message of messages.values())db.prepare('INSERT OR IGNORE INTO memory_session_check_messages VALUES(?,?,?,?,?)').run(...args,message.thread,message.id);
    db.prepare(`INSERT INTO memory_session_checks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id,driver_instance,native_session,reader_key) DO UPDATE SET
     up_to=excluded.up_to,log_seq=excluded.log_seq,recall_epoch=excluded.recall_epoch,view_id=excluded.view_id,view_generation=excluded.view_generation,view_digest=excluded.view_digest,
     policy_revision=excluded.policy_revision,deletion_epoch=excluded.deletion_epoch,footprint=excluded.footprint,cites=excluded.cites,seeding=excluded.seeding,checked=excluded.checked`)
     .run(...args,rk,upTo,before.seq,before.epoch,access.view.viewId,access.view.generation,access.view.digest,access.policyRevision,access.deletionEpoch,JSON.stringify({v:CHECK_VERSION,s:footprint==='wide'?'wide':[...footprint].sort(),dg:before.deny}),count,more?1:0,Date.now());
   }
   db.exec('COMMIT');
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
 }
 if(more)return fresh('session-seeding','checking');
 void seeding;
 return {kind:'resume'};
}
/** One bounded session slice, only while a genuine turn capability is live. */
export function seedSessionChecksSlice(access?:MemoryAccess):SessionProof|undefined {
 const live=access??seedAccesses.values().next().value;
 if(!live)return;
 // Memory V2 4.7 S4: seed on events. The same empty answer is not asked again until a receipt, a session or a checkpoint changed, and an
 // answer that is neither a resume nor more seeding waits 1 s, 2 s ... 60 s. A caller that names its own access always looks (tests, warm).
 const db=database(),now=Date.now(),gate=sessionCollector(db,now),seed=gate.seed,gateKey=`${live.threadId}\0${readerKey(live)}`;
 if(!access&&((seed.cleanKey===gateKey&&seed.cleanAt===gate.seedInputs)||(now<seed.holdUntil&&seed.holdAt===gate.seedInputs&&seed.holdKey===gateKey)))return;
 try{assertMemoryAccess(live);}catch{seedAccesses.delete(JSON.stringify([live.botId,live.threadId]));return;}
 const row=db.prepare(`SELECT s.driver_instance,s.native_session FROM memory_session_lineage s
 WHERE s.thread_id=? AND s.native_session>? AND EXISTS(SELECT 1 FROM memory_disclosures d WHERE d.thread_id=s.thread_id AND d.driver_instance=s.driver_instance AND d.native_session=s.native_session) AND NOT EXISTS(SELECT 1 FROM memory_session_checks c WHERE c.thread_id=s.thread_id AND c.driver_instance=s.driver_instance AND c.native_session=s.native_session AND c.reader_key=? AND c.seeding=0 AND CASE WHEN json_valid(c.footprint) THEN json_extract(c.footprint,'$.v') END=${CHECK_VERSION} AND NOT EXISTS(SELECT 1 FROM memory_disclosures d WHERE d.thread_id=s.thread_id AND d.driver_instance=s.driver_instance AND d.native_session=s.native_session AND d.rowid>c.up_to))
 ORDER BY s.native_session LIMIT 1`).get(live.threadId,seedAfter,readerKey(live));
 // clean only after a pass that began at the start: a pass that began after a session it just resumed has not looked at the ones before it
 if(!row){const full=seedAfter==='';seedAfter='';if(full){seed.cleanKey=gateKey;seed.cleanAt=gate.seedInputs;}return;}
 let result:SessionProof;
 try{result=prove(LineageAllowance.tool(),sessionKeyOf(live.threadId,String(row.driver_instance),String(row.native_session)),{access:live,disclosed:false},true);}
 catch(error){seed.misses++;seed.holdUntil=now+Math.min(60_000,1000*2**(seed.misses-1));seed.holdAt=gate.seedInputs;seed.holdKey=gateKey;throw error;}
 if(result.kind==='resume'){seedAfter=String(row.native_session);seed.misses=0;}
 else if(result.reason==='session-seeding')seed.misses=0;
 else{seed.misses++;seed.holdUntil=now+Math.min(60_000,1000*2**(seed.misses-1));seed.holdAt=gate.seedInputs;seed.holdKey=gateKey;}
 return result;
}

/** Establish the real reader checkpoint for a known empty session or its
 * first live frame. Retained sessions keep ordinary S1 (or the submission-only
 * certificate); durable frame/receipt/root evidence can never acquire this privilege. */
export function initializeFreshSessionProof(key:SessionKey,access:MemoryAccess,bindFrame?:()=>void,options:{fresh?:boolean;confirmation?:FreshReplaySessionConfirmation}={}):void {
 const db=database(),args=values(key);
 const birth=options.fresh===true&&options.confirmation?.firstFrameSessionCurrent(key,access.generation)===true;
 // A positively fresh S6 incarnation can already carry the conservative
 // frame bit written before binding. Only its live event (never a restored
 // bit or a retained cursor) may initialize that first real frame via P6.
 if(sessionHadFrame(db,key)!==false&&!(birth&&bindFrame)){bindFrame?.();return;}
 // The live fresh event may bind its own first frame and immediately prove it.
 // A durable false bit alone can never bless pre-existing carried recall.
 const carried=db.prepare(`SELECT 1 FROM memory_disclosures WHERE thread_id=? AND driver_instance=? AND native_session=?
  UNION ALL SELECT 1 FROM memory_receipt_lines WHERE session_no=(SELECT no FROM memory_session_no WHERE thread_id=? AND driver_instance=? AND native_session=?) LIMIT 1`).get(...args,...args)
  // the root-set reclaim may have handed memory_session_roots back: no table, no root
  ||(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_session_roots'").get()&&db.prepare(`SELECT 1 FROM memory_session_roots WHERE thread_id=? AND driver_instance=? AND native_session=? AND set_id!='' LIMIT 1`).get(...args));
 bindFrame?.();
 if(carried)return;
 prove(LineageAllowance.tool(),key,{access,disclosed:false},false,birth,options.confirmation?()=>options.confirmation!.submissionSessionCurrent(key,access.generation):undefined,true);
}
