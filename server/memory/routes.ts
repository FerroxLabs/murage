import { openMemoryRequest, finishMemoryRequest, presentMemoryRequest, memoryApprovalQueue } from "./authority.ts";
import type { ServiceAuthority } from "./service-approval.ts";
import { learningDeletionEpoch, threadExcluded } from "./deny.ts";
import { isProjectCloseLesson, isCloseTurnRequest, isProjectCloseRequest, isGoalCloseRequest } from "../project-close.ts";
import { RecallViewLost } from "./recall-recovery.ts";
import { roomRequest } from "../room-requests.ts";
import { z } from "zod";
import { MEMORY_CURSOR_MAX_CHARS } from "./cursor-limits.ts";
import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { database,transaction } from "../database.ts";
import { announceForgetStamp, withForgetStamp } from "./forget-stamp.ts";
import { assertMemoryAccess,memoryAccessIsOwnerAudience,memoryAccessOwnThreadOnly,type MemoryAccess } from "./policy.ts";
import { isWorkspaceOwner } from "../human-principals.ts";
import { recallHydrationLimitMs,searchMemory,type MemorySearchBridge } from "./search.ts";
import { hydrateDisclosedMemoryRecord, hydrateMemoryRecord } from "./bundle.ts";
import { ownerDirectChat, readerWithheldMessage } from "./disclosures.ts";
import { frozenMemoryWriteOrigin } from "./own-write-context.ts";
import { turnReadOutsideContent } from "../email/external-marks.ts";
import { forgetMemory, memoryDeletionStatus } from "./forget.ts";
import { revocationWorkPending } from "./memory-revocation.ts";
import { keepRecordTurns, reportForget, forgetIdsWithNotebook, forgetOne, forgetPhraseStopped } from "./forget-one.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { randomUUID } from "node:crypto";
import { expectedFiles, releaseTopics, toolProgress, topicProgress } from "./kept-passes.ts";
import { forgetNotebookLines, workspacesDiskEmpty } from "../workspace.ts";
import { forgottenLineKeys } from "./line-keys.ts";
import { botLinesCleaned, heldLineKeys, holdsHeldLine, keepLineForgetRequester, onlyHeldLines, owedBotLines, requiredBotFiles } from "./restore.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { memoryState } from "./repository.ts";
import { groundMemoryClaim, type TextOnlyExtractor } from "./extract.ts";
import { learningGate, recordDigest, sampleLearningFence, sourceDigest } from "./learning-send.ts";
import { learningWriteDecision,learningEvidenceScopes,learningSourceBot } from "./learning-guard.ts";
import { recordLearningEvent } from "./learning-ledger.ts";
import { activateGroundedMemory, candidateReviewReason, holdMemoryCandidate, learningReviewReason, ownerLearningRefusal, pendingSaveNote } from "./automatic-learning.ts";
import { readMemoryLearning } from "./learning-policy.ts";
import { activateOwnerTurnProposal, markOwnerTurnSave, saveProjectCloseLesson, saveMemoryCandidate, saveGroundedMemory, assertGroundedWriteAccess, assertMemoryCaptureComplete, assertGenericMemoryTarget, savedMemoryEvidence, memoryCandidateId, memorySaveAlias } from "./authority.ts";
import { MEMORY_HANDLE_PATTERN } from "../../shared/memory.ts";
import { enqueueProcedureCorrectionReview } from "./procedure-review.ts";
import { revokeRecordDisclosures } from "./revocation.ts";
import { resolveQuotedEvidence } from "./quote-evidence.ts";
import { inheritEdge } from "./revoke-commit.ts";
import { fenceEmailDerivedRecords, evidenceEmailDerived } from "./email-derived.ts";
import { memoryReadResponse } from "./read-response.ts";
import { resolveTimeWindow } from "../time-window.ts";
import { markRecallRecords } from "./outside-derived.ts";
import { memcoreOn, MEMCORE_PATHS, memcoreAgentDoor, readerOf, memcorePinnedBlock, memcoreIfOpen, memcoreSessionStale, memcoreSessionCurrent, openMemcore, memcoreFile, type DoorCaller, type ChatPhraseForget, memcoreToolPhraseForget, memcoreToolPhraseStep0 } from "../memcore/door.ts";
import { places, type PlaceRoster } from "../memcore/places.ts";
import { chatWindowsSweepAtStart, setChatWindowHost } from "../memcore/chat-windows.ts";
import { chatWindowBotsIn, chatWindowPlaceIn } from "../memcore/chat-place.ts";
import { noteForgottenPhrases } from "./forgotten-phrases.ts";
import { recallVisible } from "./recall-visibility.ts";
import { storedRowsVerdict } from "../bot-read.ts";
import { memoryCaptureRoster, threadMemoryRoom } from "./capture-scope.ts";
import { threadHumanPrincipal } from "../human-principals.ts";
import { DATA_DIR } from "../config.ts";
import { decideStartMode, isReadOnly } from "../read-only-start.ts";
import { executionStore } from "../execution-audience.ts";
import { cleanSetAside, setAsideRowInReach } from "./set-aside.ts";
import { turnEmailDerived, turnOutsideRead, markTurnOutside } from "../email/external-marks.ts";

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

/** The door's caller, from the capability-bound access and the live roster only (never from the request body).
 * A thread of ANY room is that room's place, a pair room included (it is never "the owner alone"); a project desk is its
 * project; a task shared with a team is that team. Only a thread in none of these can be the owner alone. */
function memcoreShared(botId:string,threadId:string):DoorCaller["shared"] {
  const roster=memoryCaptureRoster();
  const room=roster.groupByThread?roster.groupByThread(threadId):roster.groups.find(group=>group.threadId===threadId||group.tasks?.some(task=>task.threadId===threadId));
  const deskId=room?null:threadMemoryRoom(threadId,roster);
  const task=room||deskId?undefined:roster.taskByThread?roster.taskByThread(botId,threadId):roster.bots.find(bot=>bot.id===botId)?.tasks?.find(entry=>entry.threadId===threadId);
  return room?{kind:room.channelProject?"project":"room",id:room.id}:deskId?{kind:"project",id:deskId}:task?.sharedWork?{kind:"team",id:task.sharedWork.teamId}:null;
}
function memcoreCaller(access:MemoryAccess):Omit<DoorCaller,"ownerTyped"> {
  return {botId:access.botId,shared:memcoreShared(access.botId,access.threadId),ownerAudience:memoryAccessIsOwnerAudience(access),threadId:access.threadId,...memoryAccessOwnThreadOnly(access)?{ownThreadOnly:true}:{},
    ...isWorkspaceOwner(access.humanPrincipal)?{}:{personId:access.humanPrincipal.personId}};
}
/** Turn render door of the 1.0.25 core (server/index.ts direct dispatch): the pinned notes block for THIS turn's prompt. Only the
 * owner's own typed line gets one (the same fact the memory tools of the turn are judged by, ownerDirectLine); a thread of a room,
 * a desk or a team task reads that place, never the owner's. Switch off, not the owner's line, or any failure: "" (never throws). */
export function memcoreTurnNotes(botId:string,threadId:string,ownerTyped:boolean):string {
  if(!memcoreOn()||!ownerTyped)return "";
  try {
    // the mode table (DESIGN-MEMRAW-1025 section 6): only "active" recalls. Paused (a memory hold reads as paused too), capture only and off
    // give the turn no saved note; the notes stay saved and are back with the mode. The tools' own door asks the same question (below).
    if(memoryState().mode!=="active")return "";
    // the dispatch never opens the file (opening checks the whole file): it is opened when the server loads this module, or by the first memory tool call
    const index=memcoreIfOpen(DATA_DIR);
    // 1.0.26 capture: no chat passages in the prompt (q1026-capture DECISIONS D7): a note forgotten by id came back in every later prompt through
    // the owner's own line that asked to save it (door suite W-FORGET-RACE*, W-PHRASE-SETTINGS). Passages are answered by memory_search only.
    return index?memcorePinnedBlock({botId,shared:memcoreShared(botId,threadId),ownerAudience:true,ownerTyped:true},memcoreRoster(),index):"";
  }catch { return ""; }
}
/** The place of a chat's rows for the 1.0.26 capture: memcore/chat-place.ts, the one resolver the membench gate also calls (MAIN-RULING :13488 (2));
 * a task bound to a channel person (human-principals.ts humanTask) is that person's chat, not the owner's: not indexed (Astra pre-push High 1). */
const chatWindowPlace=(threadId:string)=>chatWindowPlaceIn(memoryCaptureRoster(),threadId,thread=>isWorkspaceOwner(threadHumanPrincipal(thread)));
if(memcoreOn())setChatWindowHost({core:()=>memcoreIfOpen(DATA_DIR)?.database??null,messages:database,placeOf:chatWindowPlace,excluded:threadId=>threadExcluded(database(),threadId),
  // C4d: the bots whose forgotten-phrase lists the chat's rows are checked against (memory/forgotten-phrases.ts): a room's are all its members'
  botsOf:threadId=>chatWindowBotsIn(memoryCaptureRoster(),threadId),
  // a window's rows read to this bot as stored, by the read door's own verdicts (Astra design pass Critical 1: a revoked source never comes back)
  shown:(botId,threadId,ids)=>storedRowsVerdict(database(),{kind:"bot",botId},threadId,ids,{filter:recallVisible})==="shown"});
/** What the turn's memory mount is told (server/index.ts memoryIntegration -> drivers/memory-proxy.ts). Switch off: nothing, the mount is
 * as before. Switch on: the mount knows it, and memory_forget exists on it only for the owner's own typed line in the owner's direct chat
 * (design section 6 "available only when the audience is the owner alone", section 7 "do not exist on a shared audience"). The route
 * judges the caller again on every call (door.ts MEMORY_FORGET_OWNER_ONLY); this only decides what the engine is offered. */
export const memcoreMountEnv=(ownerTyped:boolean):Record<string,string>=>memcoreOn()?{MURAGE_MEMCORE:"1",...ownerTyped?{MURAGE_MEMORY_FORGET:"1"}:{}}:{};
/** A kept engine session of this bot may hold a note the owner forgot or corrected since (door.ts memcoreSessionStale). Switch off: never. */
export const memcoreSessionForgot=(botId:string,sessionKey:string):boolean=>memcoreOn()&&memcoreSessionStale(botId,sessionKey);
/** Stale input cannot be sent again, even when Forget keeps the owner's direct turn running. */
export const memcoreWriteRefused=(botId:string,sessionKey:string):boolean=>memcoreSessionForgot(botId,sessionKey);
/** Server start, before any turn (index.ts, where finishOwedForgets goes: DESIGN-FORGETONE2-1026 section 2): with the switch on, the core
 * file is opened here and nothing catches what its open throws, so a damaged file whose 1.0.24 purge state cannot be read
 * (memcore/index.ts LATE_FORGET_UNREADABLE) stops the start, as it did when the late phrase log opened it here (Astra 8ada18e947 High). */
/** DESIGN-MEMINT-SWITCHOFF-1026 R1: with the switch off, a start beside a core file is refused before any turn and changes nothing in memory
 * (the old layer would save into a 1.0.24 copy whose bring-over is done, and the next owed purge would destroy those saves). The test is the
 * file, not its bring-over: a damaged, rebuilt-empty or restored core is refused too, and is not opened. */
export const memcoreOpenAtStart=():void=>{
  if(memcoreOn()){if(!isReadOnly()){openMemcore(DATA_DIR);chatWindowsSweepAtStart();}} // a read-only start opens no core: its open writes
  else if(existsSync(memcoreFile(DATA_DIR)))throw Object.assign(new Error("MEMORY_CORE_NEEDS_SWITCH: This folder uses the new memory. Start Murage with it on. To leave it, start with it on and use Prepare to reinstall Murage 1.0.24. Your memory was not changed."),{code:"MEMORY_CORE_NEEDS_SWITCH"});
};
/** The dispatch's session is current with the bot's notes (after a stale one was ended). */
export const memcoreSessionGiven=(botId:string,sessionKey:string):void=>{if(memcoreOn())memcoreSessionCurrent(botId,sessionKey);};
// With the switch on, the core's file is opened once here, when the server loads (server/index.ts imports this module), not on a turn.
// (this load comes before the start check: with no room for a normal start it is left alone)
if(memcoreOn()&&decideStartMode(DATA_DIR).mode==="normal")try { openMemcore(DATA_DIR); }catch { /* the first memory tool call opens it and answers with the reason */ }
/** Rooms and projects with their members now. Team member lists are not on this roster yet, so a team place reads nothing (fails closed). */
/** The level THIS conversation runs at now is No limits: the same projection the dispatch routes by (store.ts projectBotForTask),
 * where a chat or task set lower wins over a No limits bot. No store, no such chat, or a draft-only bot: false (the old path). */
function memcoreThreadNoLimits(access:MemoryAccess):boolean {
  const level=executionStore()?.projectBotForTask(access.botId,access.threadId);
  return Boolean(level)&&!level!.draftOnly&&level!.autoApprove===true&&level!.fullAccess===true&&level!.noLimits===true;
}
/** The calling turn carries mail (read outside mail, or its prompt carried a marked row): the old path holds its save for the owner. */
const memcoreMailTurn=(access:MemoryAccess)=>frozenMemoryWriteOrigin()?.email ?? turnEmailDerived(access.threadId);
/** The calling turn read outside content: its note is kept as outside-derived (the old path binds the same origin to its record). */
const memcoreOutsideTurn=(access:MemoryAccess)=>frozenMemoryWriteOrigin()?.outside ?? (turnOutsideRead(access.threadId)!==null);
/** The save cites words that came from mail (the old path holds such a save whatever the turn's own mark), or cites something
 * that cannot be resolved: both keep the old path, which holds or refuses it. A save that cites nothing has no mailed evidence. */
function memcoreMailEvidence(body:unknown,access:MemoryAccess):boolean {
  const sent=body&&typeof body==="object"?body as {evidence?:unknown;ownerInvitation?:unknown}:{};
  if(sent.evidence===undefined&&sent.ownerInvitation===undefined)return false;
  try {
    const cited=[...sent.evidence===undefined?[]:evidence.parse(sent.evidence),...sent.ownerInvitation===undefined?[]:[evidenceItem.parse(sent.ownerInvitation)]];
    const db=database(),resolved=resolveQuotedEvidence(db,cited,access);
    // a handle that names no live source at that revision is the old path's to refuse
    const live=db.prepare("SELECT 1 FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.revision=? AND s.state='active'");
    return !resolved.every(handle=>live.get(String(handle.sourceId),Number(handle.revision)))||evidenceEmailDerived(db,resolved);
  }catch{return true;}
}
/** The save key already names a save the old path took in this conversation (held, approved or refused there): a retry of it
 * stays there, whatever this turn's marks and whatever the cited words resolve to now. */
function memcoreOldPathSave(body:unknown,access:MemoryAccess):boolean {
  const sentKey=body&&typeof body==="object"?(body as {idempotencyKey?:unknown}).idempotencyKey:undefined;
  if(typeof sentKey!=="string")return false;
  const db=database(),id=memoryCandidateId(access.threadId,sentKey);
  return Boolean(memorySaveAlias(db,id)||db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=1").get(id));
}
/** A save the new core takes: the owner's own typed turn, in a conversation that runs at No limits, on a turn that carries no mail,
 * citing no mailed words, under a key the old path has not already taken. */
const memcoreTakesSave=(access:MemoryAccess,ownerTurn:boolean,body:unknown)=>ownerTurn&&memcoreThreadNoLimits(access)&&!memcoreMailTurn(access)&&!memcoreOldPathSave(body,access)&&!memcoreMailEvidence(body,access);
/** The chat side of a phrase forget (D2): the live store, when one is serving. A bot's forget rewrites that bot's chats only, not a room's
 * lines, so the phrase also goes on the bot's forgotten list: a room window holding it is re-cut without it and it is not indexed again
 * (memcore/chat-windows.ts; class of Astra 2364edb1d6 High, W-CRP). An owner-wide forget rewrites every chat, rooms included. */
const memcoreChats=():ChatPhraseForget|undefined=>{const store=executionStore();return store?(phrase,botId,committed)=>{if(botId)noteForgottenPhrases(database(),botId,[phrase]);return store.forgetPhraseInChats(phrase,botId,committed);}:undefined;};
function memcoreRoster():PlaceRoster {
  const roster=memoryCaptureRoster(), groups=roster.groups.map(group=>({id:group.id,memberIds:[...group.memberIds],project:Boolean(group.channelProject)}));
  return {bots:roster.bots.map(bot=>({id:bot.id})),rooms:groups.filter(group=>!group.project),teams:[],projects:groups.filter(group=>group.project)};
}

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
// The host freezes a fresh owner-line list for each generation. Keep only digests and record ids for its lifetime.
const turnSaves=new WeakMap<readonly string[],Map<string,string>>();
export async function memoryAgentRoute(path:string,body:unknown,access:MemoryAccess,bridge:MemorySearchBridge,handles?:MemoryHandleResolver,extractor:TextOnlyExtractor|null=null,options:{authority?:ServiceAuthority;budgetGate?:(scopeId:string)=>boolean;executingRequestId?:string;
  /** MEMSWEEP-1024 (MAIN-RULING memory G/H): this call was made by the owner's own typed turn in the owner's direct chat (index.ts
   * ownerDirectLine, same generation). Its search, get and correction target are read by the settled view (readable.ts ownerTurn), and a
   * save or a correction judges the owner's own attended words by it (authority.ts assertEvidenceAllowed). Absent or false: strict. */
  ownerTurn?:boolean;
  /** The owner lines the ownerTurn dispatch was started with (index.ts, set with ownerDirectLine; never from a request body). */
  ownerLineIds?:readonly string[];
  /** The captured sources whose text a read hands the turn (every record's evidence): they join the calling turn's sources (server/steer-lineage.ts). */
  onRead?:(sourceIds:string[])=>void}={}) {
  // H211 (b2) S4: the Forget tool writes a fresh Forget stamp before its first delete (memory/forget-stamp.ts)
  if(path==="/api/internal/memory/forget")return withForgetStamp(database,()=>memoryAgentRouteInner(path,body,access,bridge,handles,extractor,options),announceForgetStamp);
  return memoryAgentRouteInner(path,body,access,bridge,handles,extractor,options);
}
async function memoryAgentRouteInner(path:string,body:unknown,access:MemoryAccess,bridge:MemorySearchBridge,handles?:MemoryHandleResolver,extractor:TextOnlyExtractor|null=null,options:{authority?:ServiceAuthority;budgetGate?:(scopeId:string)=>boolean;executingRequestId?:string;
  /** MEMSWEEP-1024 (MAIN-RULING memory G/H): this call was made by the owner's own typed turn in the owner's direct chat (index.ts
   * ownerDirectLine, same generation). Its search, get and correction target are read by the settled view (readable.ts ownerTurn), and a
   * save or a correction judges the owner's own attended words by it (authority.ts assertEvidenceAllowed). Absent or false: strict. */
  ownerTurn?:boolean;
  /** The owner lines the ownerTurn dispatch was started with (index.ts, set with ownerDirectLine; never from a request body). */
  ownerLineIds?:readonly string[];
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
  // C7 (MAIN-RULING :39468 (2)(b)): a close turn whose close a Reopen withdrew reads nothing more. An owner-audience access no longer
  // compares the authority epoch (policy.ts, n4:12371 B), so the Reopen is checked on the executing request itself, before either store.
  const reading=path==="/api/internal/memory/search"||path==="/api/internal/memory/get";
  const closeTurn=reading&&executingRequestId?roomRequest(database(),executingRequestId):null;
  if(closeTurn&&isCloseTurnRequest(database(),closeTurn)&&!isProjectCloseRequest(database(),closeTurn)&&!isGoalCloseRequest(database(),closeTurn))throw new RecallViewLost();
  if(memoryState().mode!=="active")throw Object.assign(new Error("MEMORY_NOT_ACTIVE"),{status:409});
  /** A handle names a line of this turn's frame; anything else is unknown, not
   * a guessable record. The record it names is the one the turn was shown. */
  const resolve=(handle:string)=>{
    const record=handles?.resolveHandle(handle,access);
    if(!record)throw Object.assign(new Error(`MEMORY_HANDLE_UNKNOWN: ${handle} is not a remembered line of this request`),{status:404});
    return record;
  };
  try {
    // 1.0.25 core (server/memcore/door.ts): with the switch on, save, search and forget are answered there and nothing below runs.
    // D4 (MAIN-RULING 2026-11-30T10:29Z, lane q1025-memraw-cutover): EVERY save goes there. The owner's own typed turn that runs at No limits
    // with no mail is written at once (`direct`); every other save is HELD in the new core and lands on the owner's approval. The old path
    // below writes no save and no correction proposal while the switch is on.
    if(path==="/api/internal/memory/forget"){
      // DESIGN-FORGETONE2-1026 step 0 (MAIN :13369 (5)): the owner + outside-content gate runs first, for every shape, before the core
      // dispatch: a turn that read outside content is refused MEMORY_FORGET_OUTSIDE_TURN whether it names words or note ids.
      // switch on: the core door's bare codes (memcore/door.ts refuse), and its own owner check for note ids (ownerAlone + ownerTyped)
      const refused=(code:string)=>Object.assign(new Error(memcoreOn()?code:`${code}: only the owner can have a memory forgotten, by asking in their own chat with you. Nothing was forgotten. Tell them they can choose Forget in Settings > Memory.`),{status:403});
      const named=body&&typeof body==="object"&&!Array.isArray(body)?(body as {words?:unknown}).words:undefined;
      if((!memcoreOn()||named!==undefined)&&(options.ownerTurn!==true||!ownerDirectChat(access.threadId,access)))throw refused("MEMORY_FORGET_OWNER_ONLY");
      if(frozenMemoryWriteOrigin()?.outside??turnReadOutsideContent(access.threadId))throw refused("MEMORY_FORGET_OUTSIDE_TURN");
      // words: one forget, by stopping first (memory/forget-one.ts); switch off: 409 MEMORY_FORGET_WORDS_NEEDS_CORE (Q4)
      if(named!==undefined){
        const words=z.object({words:z.array(z.string()).min(1).max(20)}).strict().parse(body).words;
        return forgetOne(words,{botId:access.botId,threadId:access.threadId});
      }
    }
    if(memcoreOn()&&MEMCORE_PATHS.has(path)){
      const direct=path==="/api/internal/memory/save"&&memcoreTakesSave(access,options.ownerTurn===true,body);
      const caller:DoorCaller={...memcoreCaller(access),ownerTyped:options.ownerTurn===true,outside:memcoreOutsideTurn(access),direct,...options.ownerTurn===true?{ownerLineIds:options.ownerLineIds??[]}:{}};
      const door=(notebook?:()=>void)=>memcoreAgentDoor(path,body,caller,memcoreRoster(),openMemcore(DATA_DIR),memcoreChats(),notebook);
      // a phrase sweeps this bot's chats: the owner's own turn has the bot's turns stopped (confirmed) first, the asking one too, as a words
      // forget does (r38, Astra :13551 door.ts phrase path); any other caller is refused by the door, and a refusal stops nothing
      if(path==="/api/internal/memory/forget"&&options.ownerTurn===true&&ownerDirectChat(access.threadId,access)&&memcoreToolPhraseForget(body))
        return forgetPhraseStopped(door,{botId:access.botId,threadId:access.threadId},(body as {phrase:string}).phrase,
          ()=>memcoreToolPhraseStep0(body,caller,memcoreRoster(),openMemcore(DATA_DIR))).then(reportForget);
      // MAIN-RULING :21381 (d-tool): a forget by id in the owner's own turn also cleans the asking bot's notebook copies and files
      // (self-review M1) a by-id body only (a malformed one goes to the door alone, which refuses it 400); the door's refusal throws in this
      // try as before, and the answer after a pass is awaited in it
      const byId=body&&typeof body==="object"&&!Array.isArray(body)&&(body as {phrase?:unknown}).phrase===undefined&&[(body as {noteIds?:unknown}).noteIds,(body as {recordIds?:unknown}).recordIds].some(list=>Array.isArray(list)&&list.length>0);
      if(path==="/api/internal/memory/forget"&&byId&&options.ownerTurn===true&&ownerDirectChat(access.threadId,access))
        return reportForget(await forgetIdsWithNotebook(door,openMemcore(DATA_DIR).database,body as {noteIds?:string[];recordIds?:string[]},{bot:access.botId,places:places(readerOf(caller),memcoreRoster())}));
      const answer=door();
      if(path!=="/api/internal/memory/search")return path==="/api/internal/memory/forget"?reportForget(answer):answer;
      // A note saved on a turn that read outside content marks the turn that reads it back, as a recalled outside-derived record does.
      if((answer as {hits:Array<{outsideDerived?:boolean}>}).hits.some(hit=>hit.outsideDerived===true))markTurnOutside(access.threadId,"memory");
      // A read crosses the response fence as a read that rests on none of the old layer's records or sources (that lineage goes with the cutover).
      return memoryReadResponse(answer,[]);
    }
    // a correction proposal writes an old-store candidate: with the switch on it is refused whole (a correction is memory_save with `replaces`)
    if(memcoreOn()&&path==="/api/internal/memory/propose-correction")throw Object.assign(new Error("MEMORY_USE_SAVE_REPLACES: correct a saved note with memory_save and its noteId in replaces"),{status:409});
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
      const lines=!closing&&options.ownerTurn&&options.authority&&ownerDirectChat(access.threadId,access)
        &&executionStore()?.projectBotForTask(access.botId,access.threadId)?.fullAccess
        ? options.ownerLineIds : undefined;
      const saves=lines ? turnSaves.get(lines)??new Map<string,string>() : undefined;
      const digest=memoryCandidateId(access.generation,JSON.stringify([input.text,validTo])),repeatId=saves?.get(digest);
      const candidateId=closing
        ? saveProjectCloseLesson(input.text,input.evidence,input.idempotencyKey,access,executing!.id,validTo)
        : await saveGroundedMemory(input.text,input.evidence,input.idempotencyKey,access,input.claimType,extractor,input.ownerInvitation,{budgetGate:options.budgetGate,authority:options.authority,validTo,repeatId});
      // both writers put the until in the same insert as the record (authority.ts saveCandidate): a crash never leaves it without its end
      const state=String(database().prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(candidateId)!.state);
      // q1024-memtruth (ASTRA-MEMCLAIMS row 2): `remembered` is true only after the active write (the tool tells the bot to say remembered
      // only then). A held save says so, and why, so the bot does not search for it and conclude it was lost.
      if(state==="active"&&lines&&saves){
        if(candidateId===repeatId)return {candidateId,state,remembered:true,pendingReview:false,note:"already saved"};
        saves.set(digest,candidateId);
        turnSaves.set(lines,saves);
      }
      if(state!=="candidate")return {candidateId,state,remembered:state==="active",pendingReview:false};
      return {candidateId,state,remembered:false,pendingReview:true,note:pendingSaveNote(candidateReviewReason(database(),candidateId,1)??learningReviewReason("needs-owner-approval"))};
    }
    if(path==="/api/internal/memory/forget"){
      // TOOLAUDIT-B H2 (q1024-forgettool, release-notes/1.0.24.md:9): the owner asks the bot to forget something and it forgets that one
      // item. Owner only: the owner's own typed line in the owner's own direct chat (index.ts ownerDirectLine, this generation; never a
      // room, a guest, a routine, a delegated or a card run), and never after this turn read outside content (a page or a mail could ask
      // for it). FORGET-SIMPLE S1 (q1024-forgetdesign-r3, MAIN-RULING 2026-12-01T05:12:02Z): forgotten now, inside this call, before it
      // answers; the asking turn carries on (1.0.20 revokekeep: a Forget inside the owner's own turn never stops it).
      // the owner + outside gate ran above, before the core dispatch; words went to forgetOne
      const parsed=reference.parse(body);
      const target="handle" in parsed?resolve(parsed.handle):{id:parsed.id,version:parsed.version};
      const db=database();
      const report=(cleanup:boolean,already=false,failed?:string,copies=false)=>{
        // As in the core door, this turn's engine session still has the words after the record is excluded.
        const pending=["engine-sessions"];
        if(cleanup)pending.push("derived-cleanup");
        if(copies)pending.push("set-aside-copy");
        const notebook=failed!==undefined||owedBotLines(db).has(access.botId);
        if(notebook)pending.push("notebook");
        const note=already?"This saved record was already removed. If an earlier forget said your notebook could not be cleaned, its words may still be in your notebook.":"This saved record was removed.";
        return reportForget({record:target,..."handle" in parsed?{handle:parsed.handle}:{},forgotten:false,finished:false,stored:!notebook,done:false,pending,
          ...notebook?{notebookCleaned:false}:{},note:`Not finished. ${note} ${failed!==undefined?notebookNotCleaned(failed)+" ":""}${copies?"An older set-aside record that also holds something else still mentions it and was kept. ":""}It is not fully forgotten yet. Do not repeat what it said. Tell the owner they can choose Forget in Settings > Memory.`});
      };
      const scope=db.prepare("SELECT r.scope_id AS scope_id,r.kind AS kind,s.kind AS scopeKind,s.owner_key AS ownerKey FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=? AND r.version=?").get(target.id,target.version);
      // one item: never a checkpoint or source record, which hold many lines in one row (the rule bring-in.ts applies to a bot's own call)
      if(scope&&["source","checkpoint"].includes(String(scope.kind)))throw Object.assign(new Error("MEMORY_FORGET_ONE_ITEM: that line holds several memories, so nothing was forgotten. Tell the owner they can choose Forget in Settings > Memory."),{status:409});
      // never a shared audience: only this bot's own memory or this owner conversation's, and its scope is granted to no audience but this bot
      // (another bot, a room or a person; the Memory page of Settings bind, memory/authority.ts bindMemoryScope). 'system' rows are Murage's own ledgers, not audiences.
      const ownKey=String(scope?.ownerKey??"");
      if(scope&&(!((scope.scopeKind==="bot"&&(ownKey===access.botId||ownKey.startsWith(`${access.botId}#`)))||(scope.scopeKind==="conversation"&&ownKey===access.threadId))
        ||db.prepare("SELECT 1 FROM memory_scope_bindings WHERE scope_id=? AND state='granted' AND subject_type<>'system' AND NOT (subject_type='bot' AND subject_id=?) LIMIT 1").get(String(scope.scope_id),access.botId)))
        throw Object.assign(new Error("MEMORY_FORGET_SHARED: that memory is shared beyond your own chat with the owner, so nothing was forgotten. Tell the owner they can choose Forget in Settings > Memory."),{status:403});
      // a repeated call (the proxy retries a lost answer) on a record the owner already forgot whole: no access check after the commit (the
      // moved deletion epoch would answer it 500). Its text is blanked, so a notebook a crash or failed write left holding it cannot be
      // cleaned from here: the answer says so plainly and names the call that cleans it (MAIN-RULING 2026-12-01T07:03:42Z, nothing hidden)
      if(scope&&db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL AND reason='owner-forget' LIMIT 1").get(target.id)){
        return report(revocationWorkPending(db)||memoryDeletionStatus().pending>0,true);
      }
      // the reader's own rule, as memory_get applies it: only a memory this turn may see is a target
      const withheld=readerWithheldMessage(access);
      hydrateMemoryRecord(target.id,target.version,access,{allowance:LineageAllowance.tool(),...withheld?{withheldMessage:withheld}:{},ownerTurn:true});
      assertGenericMemoryTarget(db,target.id,target.version);
      // OPUS-DESIGN q1024-forgetdesign H3 (GAPCHECK row 5, as Settings Forget does): its words also leave this bot's own notebook, read
      // before the Forget blanks them (the sentence as Settings Forget matches it, and the memory's whole text as words, so a short one like
      // a name goes too). MAIN-RULING 2026-12-01T07:03:42Z: the store commits FIRST, then the notebook is rewritten (each file re-read right
      // before its write, so a newer bot edit stays); no undo. A notebook that could not be cleaned is said plainly in the answer.
      // Save every version and the files we must see before this bot can acknowledge the pass.
      const said=db.prepare("SELECT text FROM memory_records WHERE id=? AND text!=''").all(target.id).map(row=>String(row.text));
      const requested=said.flatMap(text=>[...forgottenLineKeys(text),...heldLineKeys(text)]);
      const {derivedCleanup}=forgetMemory(ownerMemoryTicket(),{kind:"record",id:target.id},false,tx=>{
        if(!requested.length)return;
        const scope="tool-"+randomUUID(), files=expectedFiles(tx,access.botId);
        topicProgress(tx,access.botId,[scope],files);
        keepLineForgetRequester(tx,[...requested,"file:"+scope,...files.filter(file=>!file.startsWith("topic:")).map(file=>"file:"+file)],access.botId,true);
        keepRecordTurns(tx,[access.botId],requested,scope);
      });
      const keys=owedBotLines(db,true).get(access.botId)??new Set<string>();
      const line=forgetNotebookLines([access.botId],[],{match:holdsHeldLine(keys),...toolProgress(db,access.botId,requiredBotFiles(keys))});
      keepLineForgetRequester(db,line.lines.flatMap(forgottenLineKeys),access.botId,false,true);
      const failed=line.failed??(!line.complete||workspacesDiskEmpty()?"ENOENT":undefined);
      if(failed===undefined)transaction(tx=>{botLinesCleaned(tx,access.botId,keys);releaseTopics(tx,access.botId);});
      // A set-aside record with another fact beside the words is not this Forget's to remove: it stays, and the answer says so.
      const holds=holdsHeldLine(new Set(requested)),whole=onlyHeldLines(new Set(requested)),threads=new Set(executionStore()?.threadIdsForBot(access.botId));
      let copies=true; // not readable: said as left
      try{copies=requested.length>0&&cleanSetAside([],{keep:()=>true,words:()=>true,inReach:(table,row)=>table==="memory_records"&&typeof row.text==="string"&&
        setAsideRowInReach(db,row,access.botId,threads)&&!whole(table,row)&&row.text.split("\n").some(line=>holds(line))})>0;}catch(error){console.warn("[memory] the set-aside records could not be read after a Forget",error instanceof Error?error.message:String(error));}
      return report(derivedCleanup==="pending",false,failed,copies);
    }
    if(path==="/api/internal/memory/propose-correction"){
      const parsed=correction.parse(body),validTo=untilAt(parsed.until),input={...parsed,evidence:resolveQuotedEvidence(database(),parsed.evidence,access)};
      const target="handle" in input?resolve(input.handle):{id:input.id,version:input.version};
      // A proposal key already bound to a target version cannot be replayed
      // against another one. Judge that durable binding before spending a
      // hydration allowance on the replacement target.
      const priorId=memoryCandidateId(access.threadId,input.idempotencyKey), prior=database().prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=1").get(priorId);
      if(memorySaveAlias(database(),priorId))throw Object.assign(new Error("MEMORY_IDEMPOTENCY_CONFLICT"),{status:409});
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
        assertGroundedWriteAccess(access);assertGenericMemoryTarget(db,target.id,target.version);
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

/** MAIN-RULING 2026-12-01T07:03:42Z: a notebook write that failed after the store committed, said plainly (never hidden, never an undo). */
const notebookNotCleaned=(why:string)=>`Your notebook (memory file) could not be cleaned (${why}): the words may still be in it. Tell the owner plainly and ask them to ask again; the next forget with the same words cleans it.`;
