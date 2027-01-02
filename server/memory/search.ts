import { eligibleViewPage, lexicalViewPage, RecallWorkBudget } from './recall-view-index.ts';
import { scopeSetOf } from './oneindex.ts';
import { readMemoryEvolutionPolicy, type MemoryEvolutionPolicy } from "./evolution-policy.ts";
import { database } from "../database.ts";
import { noteSemanticCapacityHit, noteTurnRecallHealth } from "./model-adoption.ts";
import { assertMemoryAccess, inMemoryAccessPass, memoryAccessIsOwnerAudience, memoryAccessNotOwnerAudience, type MemoryAccess } from "./policy.ts";
import { plausiblyReadable, readableMemoryRecord, withReaderRule, writetimeWithheldRecords } from "./readable.ts";
import { isLineageLimit } from "./replay-lineage.ts";
import { LineageAllowance, TURN_LINEAGE_NODES } from "./lineage-allowance.ts";
import type { IndexHit } from "./index.ts";
import { byScore, compareRefs } from "./ref-order.ts";
import { createHash } from "node:crypto";
import { MemoryQueryCache } from "./cache.ts";
import { keywordMemoryHits, OWNER_SAVE_EXTRA, pendingMemoryHitsSliced, pendingOwnerSaves, recentMemoryHitsSliced } from "./recent.ts";
import { lexicalPage, lexicalPageSliced, ownerIndexHandle, memoryIndexReaderDiag, memoryIndexReaderState, RECALL_FIRST_PAGE, termWeight, vectorlessAmong } from "./index-reader.ts";
import { causeOf, logSwallowed } from "./worker-log.ts";
import { rateLimited } from "../observe.ts";
import { noteRecallMode } from "./recall-budget.ts";
import { recordMemoryRetrieval } from "./health.ts";
import { noteMemorySearch } from "./turn-stats.ts";
const queryCache=new MemoryQueryCache<MemorySearchResult>();

import { queryClockMs, queryReplyMs, SEARCH_LIST_DEPTH, VECTOR_LIST_DEPTH, type MemorySearchInput, type MemorySearchResult, type RankedRef } from "./worker-protocol.ts";
import { openMemoryCursor, sealMemoryCursor } from "./cursor.ts";
import { maskFinancialIdentifiers } from "../../shared/financial-ids.ts";
import { maskStoredAttachmentTags } from "./stored-attachment-mask.ts";
import { RECALL_WAIT_MS, recallWorkClock } from "./recall-budget.ts";
export { CURRENT_MEMORY } from "./eligibility.ts";
/** Who is waiting: the recall a turn makes before it starts ("turn"), or a bot's own memory_search call ("tool"). */
export type RecallCaller="turn"|"tool";
/** memremove-b R4 (MAIN-RULING simplify, memint-5 H4): one set of deadlines for every search, a turn's recall and a bot's memory_search
 * alike (the separate 500 ms / 150 ms turn tier is deleted), so the meaning search answers inside the same reply. The helper gets 2 s,
 * enough to ride out the 0.4-0.9 s (p90) event-loop stalls measured while memory work runs (perf102). The memory proxy gives up at 5 s
 * (memory-proxy.ts); hydration stops before the turn's recall wait ends (HYDRATION_LIMIT_MS). The worker is told when it ends. */
/** FABLE d9e9c11bde H3: 2 s, so a helper that is deaf to its deadline still leaves the keyword fallback 500 ms of the one hydration limit
 * (HYDRATION_LIMIT_MS below), all inside the turn's recall wait. */
export const TOOL_SEARCH_BUDGET_MS=2000;
/** With the words in hand a tool search still gives the meaning search this long: a healthy helper answers in 0.1-0.3 s. */
export const TOOL_SEMANTIC_CUTOFF_MS=1000;
/** memremove-b (FABLE d9e9c11bde H3): hydration ends this long before the turn stops waiting for its recall, so the bundle is built in time. */
const RECALL_FRAME_RESERVE_MS=400;
/** The one hydration limit, for a turn and a tool alike: it ends before the turn's recall wait (recall-budget.ts RECALL_WAIT_MS) runs out,
 * so a long search answers what it has read, flagged partial, and the turn never drops the whole recall. A tool call keeps 2.4 s of the
 * memory proxy's 5 s for its reply. */
const HYDRATION_LIMIT_MS=RECALL_WAIT_MS-RECALL_FRAME_RESERVE_MS;
/** The hydration limit of a search for this caller: the time budget of the search's own lineage allowance (LineageAllowance.search). */
export function recallHydrationLimitMs(_caller:RecallCaller):number{return HYDRATION_LIMIT_MS;}
/** Of the hydration limit, what the keyword fallback leaves for checking the hits it found. */
const KEYWORD_HYDRATION_RESERVE_MS=100;
/** Every recall that comes back degraded says why, once a minute per caller and cause: codes and counts only, never memory text. */
const RECALL_LOG_WINDOW_MS=60_000;
export function noteRecallDegraded(caller:RecallCaller,cause:string,detail:{hits:number;ms:number;index:string;outcome:string}):void{
  rateLimited(`recall\u0000${caller}\u0000${cause}`,RECALL_LOG_WINDOW_MS,folded=>`[memory] recall caller=${caller} cause=${cause} outcome=${detail.outcome} hits=${detail.hits} ms=${Math.round(detail.ms)} index=${detail.index}${folded?` more=${folded}`:""}`);
}
/** What a bot reads alongside a partial answer (tool results only). */
const PARTIAL_NOTE="Partial results: the full memory search did not finish in time, so these come from a keyword search. Try a shorter or different query if what you need is missing.";
/** What a bot reads when the words of its query are so common that only the newest matches were read (tool results only). */
const BOUNDED_NOTE="These are the newest matches for common words, not every match. Add a more specific word to reach older notes.";
/** The most the owner's own pending saves may bring an answer to, in bytes of its hits: under the 32,768 a tool answer may be (routes.ts
 * bounded), so an added save never turns an answer that fitted into MEMORY_RESPONSE_LIMIT. A save that does not fit is left out. */
const OWNER_SAVE_ANSWER_BYTES=28_000;
/** The nodes ONE record's read may spend in the owner's own turn (searchMemory ownerRead): the whole of a turn's allowance for each record,
 * with no clock, so no read is refused for what an earlier one spent. */
const OWNER_READ_NODES=TURN_LINEAGE_NODES;
const UNAVAILABLE_NOTE="Memory search could not run just now, and nothing was found by keyword either. Say that memory could not be searched, not that nothing was recorded.";
/** What the helper measured about a search. For the process (tests, benchmarks, logs) only: it is shaped by records the reader
 * may not read, so it is never part of an answer. */
export interface SearchTelemetry { vectorRows:number; workerPeakRssBytes?:number; profile?:unknown; timings?:unknown; service?:{cacheHit:boolean;preparationMs:number;bridgeMs:number;hydrationMs:number} }
export interface MemorySearchBridge {
  search(input:MemorySearchInput,signal:AbortSignal):Promise<MemorySearchResult>;
  /** True when a search asked now would start the helper, which blocks this process's index reader until it is ready (worker-controller.ts spawn). */
  coldStart?():boolean;
  completedSource?(jobId:string):void;
}
/** Forget every cached helper answer (tests that compare two indexes must not compare one cached answer with itself). */
export function clearMemorySearchCache():void{queryCache.clear();}
/** One synchronous slice of authorization lasts about this long; the event loop runs between slices. */
let AUTHORIZE_SLICE_MS=8;
/** A run of authorization steps that read nothing in slices (every candidate settled by the batched statements) releases the event loop once it
 * has been held this long. Its own figure: the tests' slice of 0 sets how many records one slice reads, not how often steps release. */
const AUTHORIZE_STEP_MS=8;
/** Tests only: a slice of 0 reads one record per turn, so a test can move the data between two reads. */
export function setAuthorizeSliceMsForTest(ms:number):void{AUTHORIZE_SLICE_MS=ms;}
/** Records one step of a walk past a stopped scan reads in a batch. */
const ELIGIBLE_PAGE=256;
/** Readable recent matches the fallback needs before it stops reading further ones. */
const RECENT_READABLE=20;
const yieldTurn=()=>new Promise<void>(resolve=>setImmediate(resolve));
export async function searchMemory(query:string,access:MemoryAccess,bridge:MemorySearchBridge,given:{workBudget?:RecallWorkBudget;allowance:LineageAllowance;limit?:number;historical?:boolean;cursor?:string;signal?:AbortSignal;profile?:boolean;lexical?:((...args:Parameters<typeof lexicalPage>)=>ReturnType<typeof lexicalPage>|Promise<ReturnType<typeof lexicalPage>>)|null;evolutionPolicy?:MemoryEvolutionPolicy;withheldMessage?:(threadId:string,messageId:string,allowance:LineageAllowance,verdict?:{checking?:boolean})=>boolean;caller?:RecallCaller;telemetry?:(facts:SearchTelemetry)=>void;/** The caller's own cut on what may be answered (a time window): applied before the limit counts a record, so a record the cut drops never takes the slot of one ranked below it. */keep?:(hit:{id:string;version:number;recordedAt:number})=>boolean;
  /** The search is made for the owner's OWN direct turn (bundle.ts passes its own flag): candidates are read by the durable deny rows alone
   *  (readable.ts MemoryReadOptions.ownerTurn). A bot's own tool search (routes.ts) sets it only in the owner's own typed turn (MAIN-RULING memory G/H, index.ts ownerDirectLine). */
  ownerTurn?:boolean}){
  // the reader's transcript rule, defaulted for a reader whose audience is not the owner (readable.ts withReaderRule)
  const options=withReaderRule(access,given);
  const serviceStarted=performance.now();
  const caller:RecallCaller=options.caller??"turn";
  const budgetMs=TOOL_SEARCH_BUDGET_MS;
  const semanticDeadline=queryClockMs()+TOOL_SEMANTIC_CUTOFF_MS;
  const hydrationLimitMs=recallHydrationLimitMs(caller);
  // q1025-recall-owner: the owner turn's hydration limit is read on recall's own work from here (overTime below)
  const ownerClock=caller==="turn"&&options.ownerTurn===true?recallWorkClock(hydrationLimitMs):null;
  // The budget starts here, before the synchronous preparation below, and the
  // worker is handed the same deadline.
  const deadlineAt=Date.now()+budgetMs;
  const signal=AbortSignal.any([options.signal??new AbortController().signal,AbortSignal.timeout(budgetMs)]);
  assertMemoryAccess(access);
  const workBudget=options.workBudget??new RecallWorkBudget(8192);
  // All candidate drivers share a scan allowance inside the request's ceiling.
  // Even common words must leave room to authorize a bounded page of their hits.
  const scanBudget=workBudget.reserveCandidates(Math.min(1024,Math.ceil(workBudget.remaining/2)));
  const evolutionPolicy=options.evolutionPolicy??readMemoryEvolutionPolicy();
  if(!query.trim()||Buffer.byteLength(query)>4096)throw new Error("INVALID_MEMORY_QUERY");
  const limit=Math.min(20,Math.max(1,options.limit??10));
  // The cursor a reader holds is a token only this reader can use; the helper pages by the id behind it.
  const rawCursor=openMemoryCursor(options.cursor??"",access,options.historical??false);
  const meta=database().prepare("SELECT data_revision FROM memory_meta WHERE id=1").get()!;
  const cacheKey=createHash("sha256").update(JSON.stringify([query,limit,access.view,access.botId,access.threadId,access.humanPrincipal,memoryAccessNotOwnerAudience(access),access.policyRevision,access.deletionEpoch,meta.data_revision,options.historical??false,rawCursor])).digest("hex");
  const cached=queryCache.get(cacheKey);
  const bridgeStarted=performance.now();
  // The helper (embedding and vectors) is asked first so it works while this process reads the words; the words never wait for it.
  // With the words in hand the helper gets TOOL_SEMANTIC_CUTOFF_MS from the start of the search; a miss means words only. If the
  // index cannot be read the helper keeps the whole budget.
  const helperAbort=new AbortController();
  const helperSignal=AbortSignal.any([signal,helperAbort.signal]);
  let answeredAt=Infinity;
  const askHelper=()=>{const asked=cached?null:(()=>{
    try{
      scopeSetOf(access.view);
      const requestedAt=queryClockMs();
      return withinDeadline(bridge.search({query,scopeIds:[],view:access.view,reader:{botId:access.botId,threadId:access.threadId,humanPrincipal:access.humanPrincipal,notOwnerAudience:memoryAccessNotOwnerAudience(access)},policyRevision:access.policyRevision,deletionEpoch:access.deletionEpoch,historical:options.historical??false,cursor:rawCursor,limit,semantic:true,deadlineAt,...options.profile?{profile:true}:{}},helperSignal),helperSignal)
        .then(result=>{answeredAt=queryReplyMs(result.sentAtMs,requestedAt);return result;});
    }
    catch(error){return Promise.reject(error);}
  })();asked?.catch(()=>{});return asked;};
  // The word list leaves out, inside the index query and before any limit, the records no reader can read (state, forgotten,
  // evidence withdrawn, outside the reader's scopes), and stops at the search's own deadline with a page flagged partial
  // (msearch review round 6). Reader-specific refusals are still decided record by record below.
  const lexicalSource=options.lexical===null?null:((q:string,_scopes:readonly string[],limit:number,offset=0)=>
    options.lexical ? options.lexical(q,[],limit,offset) : scopeSetOf(access.view) ? sharedPage(q,access,limit,offset,options.historical??false,deadlineAt,signal)
      : lexicalViewPage(database(),q,access.view,limit,offset,scanBudget,!(options.historical??false),options.historical??false));
  // q1024-recallhydra (SEANLOGS-1024 row 9; memgate rig: every empty-by-limit turn recall logged index=blocked): asking a helper that is not
  // running starts it, and the start blocks the index reader at once, so the word read found no index and the turn fell back to the
  // bounded scan of the newest records (empty on a large store). Then the words are read first and the helper is asked right after; a cold
  // helper cannot answer inside the semantic cutoff anyway. A running helper is still asked first.
  const wordsFirst=lexicalSource!==null&&bridge.coldStart?.()===true;
  let helper=wordsFirst?null:askHelper();
  assertMemoryAccess(access);
  ownerIndexHandle();
  const direct=lexicalSource?await lexicalSource(query,[],RECALL_FIRST_PAGE):null;
  if(wordsFirst)helper=askHelper();
  const lexicalReady=direct!==null;
  // MAIN DESIGN RULING 2026-11-28 (BM25 primary): the word index's own ranked list IS the answer. When it answered (lexicalReady), only its
  // own cut (the scan stopped at its deadline, or one of its hits could not be checked) marks the answer; the meaning search and the scan of
  // what is not indexed yet are add-ons that can add hits and can never remove one or mark the answer partial, missed or incomplete.
  // The word scan reached its deadline: what it ranked is the best of what it read, and the answer says so.
  let scanCut=Boolean(direct?.partial)||Date.now()>=deadlineAt;
  // The words were common and only the newest matches were read: the answer is honest about it (coverage, and a note to tools).
  let boundedScan=Boolean(direct?.bounded);
  // The cutoff judges the helper, not this process: while the event loop is held by other work an answer already sent stands unread in the
  // channel, and timers run before it is read. So the loop reads what has arrived (one pass, no timer) before the wait is ended.
  const cutoff=lexicalReady&&helper?setTimeout(()=>setImmediate(()=>helperAbort.abort()),Math.max(0,semanticDeadline-queryClockMs())):undefined;
  let result:MemorySearchResult;
  let helperAnswered=true;
  // Why the meaning search did not answer, as a code: its own error, or SEMANTIC_CUTOFF when this search stopped waiting
  // because the words were already in hand.
  let helperCause:string|undefined;
  let keyword:IndexHit[]=[];
  try{result=cached??await helper!;
    // The extra read can also find a reply sent after the cutoff while this process was stalled.
    if(lexicalReady&&!cached&&answeredAt>=semanticDeadline)throw new Error("SEMANTIC_CUTOFF");
    // The scan stopped at its budget with records left: the owner is told (memory status semantic.capacityHitAt).
    if(result.resumeAfter!==undefined)noteSemanticCapacityHit();}
  catch(error){
    options.signal?.throwIfAborted();assertMemoryAccess(access);
    logSwallowed("recall",error);helperAnswered=false;
    helperCause=helperAbort.signal.aborted&&!signal.aborted?"SEMANTIC_CUTOFF":causeOf(error);
    // Neither the word index nor the helper answered: a bounded keyword scan of the reader's newest current records.
    // Sliced and yielding, inside what is left of the hydration limit, so the hits it finds can still be checked.
    if(!lexicalReady&&!options.historical){
      const left=hydrationLimitMs-(performance.now()-serviceStarted)-KEYWORD_HYDRATION_RESERVE_MS;
      if(left>0){
        keyword=(await keywordMemoryHits(query,access,{workBudget:scanBudget,budgetMs:left,...options.signal?{signal:options.signal}:{}})).hits;
        options.signal?.throwIfAborted();assertMemoryAccess(access);
      }
    }
    result=lexicalReady
      ?{hits:[] as IndexHit[],vectorRows:0,degradedReason:"semantic-skipped",coverageComplete:true}
      :{hits:keyword,vectorRows:0,degradedReason:"MEMORY_RECALL_UNAVAILABLE",coverageComplete:false};
  }
  finally{if(cutoff)clearTimeout(cutoff);}
  if(helperAnswered&&(!lexicalReady||result.vectorRows>0)&&["missing","unreadable"].includes(memoryIndexReaderState()))result={...result,coverageComplete:false};
  const bridgeDone=performance.now();
  assertMemoryAccess(access);
  // What the word index has not indexed yet: the newest-first window first, as before (it also reads a record no receipt names yet). On a large
  // store it never finishes; then (MAIN-RULING memint-3 (4)) the reader's pending projections are read to their end with what is left (bounded by
  // the backlog, not by the store), and a walk that finishes stands for the window. One that cannot finish leaves the answer cut, as before.
  const unindexed={workBudget:scanBudget,deadlineAt:serviceStarted+hydrationLimitMs-KEYWORD_HYDRATION_RESERVE_MS,...options.signal?{signal:options.signal}:{}};
  const scanUnindexed=async()=>{
    const windowScan=options.historical?{hits:[],complete:true}:await recentMemoryHitsSliced(query,access,unindexed);
    const pendingWalk=windowScan.complete?null:await pendingMemoryHitsSliced(query,access,unindexed);
    const recentScan=pendingWalk?.complete?{hits:[...new Map([...windowScan.hits,...pendingWalk.hits].map(hit=>[`${hit.id}:${hit.version}`,hit])).values()].sort(byScore),complete:true}:windowScan;
    return {recentScan,pendingWalk};
  };
  // q1024-recallhydra (SEANLOGS-1024 row 9): with the word index answering, this scan is an add-on, so it runs AFTER the word list's hits are
  // read (rankLists). Run here, on a store larger than its newest-first window it walked to its deadline (the hydration limit less 100 ms) one
  // page per turn of the event loop, and with the loop held by other work the word hits were reached past the limit: an empty recall. Without
  // the word index it stands in for the word list and runs first, as before.
  let unindexedScan=lexicalReady?null:await scanUnindexed();
  // Authorization comes first, and everything a reader can observe is computed from what it may read. Every candidate, on
  // every path (helper, word index, recent, keyword fallback, historical), is read through readableMemoryRecord
  // (readable.ts): the same function memory_get and bundle hydration call, so search returns a version only when memory_get
  // would. Ranks, scores, counts, coverage and cursors are worked out AFTER that, from the surviving candidates alone, so a
  // record the reader may not read leaves no trace in any of them (msearch review round 3).
  //
  // Authorization never holds the event loop (msearch review round 5): the candidates of one step are narrowed by ONE
  // batched statement that spares the certain refusals (plausiblyReadable), the rest are read in slices of AUTHORIZE_SLICE_MS
  // with the loop released between slices. What is answered is read once more, synchronously, just before the answer is built
  // (q1024-memsearch D), so whatever moved while the loop was released is judged on what stands now.
  let partial=false;
  // a record left out because its own check cannot finish now, for a reader who is not the owner: told (missed), never cut (DESIGN-L3PENDING C4)
  let leftOut=false;
  // Hydration stops at the limit for every caller and returns what it has, flagged partial. No candidate is exempt: a
  // search that starts late (a stalled event loop) answers partial or empty, inside the proxy's wait (P1, msearch review).
  const mode=options.historical?"historical" as const:"current" as const;
  const readOptions={workBudget,allowance:options.allowance,mode,agent:true,discovery:true,...options.withheldMessage?{withheldMessage:options.withheldMessage}:{},...options.ownerTurn===true?{ownerTurn:true}:{}};
  const keyOf=(ref:{id:string;version:number})=>`${ref.id}:${ref.version}`;
  const checked=new Map<string,{ref:{id:string;version:number};value:Readable|null}>();
  // While the add-ons of a ranked word list are read (rankLists), their reads draw on forks of the allowance and the byte budget that leave the
  // final read of every hit its room (ASTRA :10110): an add-on that cannot afford its read is cut like any other read the allowance refuses.
  let addOn:{allowance:LineageAllowance;workBudget:RecallWorkBudget}|null=null;
  let limitRun=0;
  // MAIN-RULING 2026-11-29T00:45:02Z (1), local-memory-budget: in the owner's own turn no request allowance and no byte budget stands between
  // a found hit and the answer. Each of its reads is paid from an allowance and a byte budget of its own, so none is refused for what the
  // reads before it spent; the hydration time limit still ends the search with what it has. Every other reader keeps the request's caps.
  const ownerRead=options.ownerTurn===true&&memoryAccessIsOwnerAudience(access);
  const hydrate=(ref:{id:string;version:number}):Readable|null=>{
    let read:ReturnType<typeof readableMemoryRecord>;
    // MAIN-RULING 2026-11-28T17:46:44Z (2): a record whose own check cannot finish now (a revoke walk still pending, or its read's allowance:
    // readable.ts MEMORY_REPLAY_LIMIT) is left out, fail closed for that record only. It never marks the answer partial or unproven: the answer
    // stays FULL, and a reader who is not the owner is told one record was left out (MAIN-RULING :22197 (2), missed and the left-out code below).
    try{read=readableMemoryRecord(ref.id,ref.version,access,ownerRead?{...readOptions,allowance:LineageAllowance.tool(OWNER_READ_NODES),workBudget:new RecallWorkBudget()}:addOn?{...readOptions,allowance:addOn.allowance,workBudget:addOn.workBudget}:readOptions);}
    catch(error){
      if(!isLineageLimit(error))throw error;
      // the owner's own turn: what is left is a record whose own check is not known now (a revoke walk in flight), never a spent request
      if(ownerRead)return null;
      leftOut=true;
      // ASTRA :10391: one record's limit stays left out (the ruling). A request whose allowance or byte budget is spent (or a second allowance refusal in a row with no read finishing
      // in between) is not one record: every later read refuses the same way, so the answer is cut (partial), never full-looking.
      const spent=options.allowance.spentOut()||workBudget.byteRemaining<4096||workBudget.remaining<=0;
      if(spent||++limitRun>=2&&options.allowance.hit)partial=true;
      return null;
    }
    limitRun=0;
    if(typeof read==="string")return null;
    const record=read.row;
    // masked at read like the bundle (bundle.ts hydrateInPass): an unscrubbed 1.0.3 row never hands a recall its digits, nor a stored attachment path
    return {text:maskStoredAttachmentTags(maskFinancialIdentifiers(String(record.text))),scopeId:String(record.scope_id),assertion:String(record.assertion),state:String(record.state),pinned:record.owner_pinned===1,...read.sourceOutcome?{sourceOutcome:read.sourceOutcome}:{},
      validFrom:Number(record.valid_from),validTo:record.valid_to===null?null:Number(record.valid_to),recordedAt:Number(record.created_at),
      evidence:read.evidence.map((handle,n)=>({...handle,occurredAt:read.occurredAt[n]}))};
  };
  // q1025-recall-owner (SIMPLIFY row 6, MAIN-RULING local-memory-budget; FABLE/OPUS 8f91efc996 H1): an owner turn's hydration limit counts
  // recall's OWN work (recall-budget.ts recallWorkClock, the same steps the turn's recall wait charges), not the wall clock, which also runs
  // while the thread is held by other work (Sean's log: 115 empty recalls at ~1 s, index=ready). A held thread no longer costs the owner a hit
  // already found; a slow read on a free thread still stops at the limit, inside the wait, and answers partial. The owner's own work is every
  // turn bundle.ts flags ownerTurn (index.ts ownerMayKeepPending: the typed line and the owner's routines, card continuations and delegation
  // runs), all waited for by withRecallBudget; its clock starts with the search (ownerClock above). A tool call (the memory proxy gives up at
  // 5 s on the wall clock), a room and a guest keep the wall-clock limit, and the store scans above keep their deadlines.
  const overTime=()=>ownerClock?ownerClock.over():performance.now()-serviceStarted>hydrationLimitMs;
  // A reader whose audience is not the owner is also judged on the lines its records rest on (disclosures.ts readerWithheldMessage):
  // the final synchronous read of what is answered applies that judgement as it stands at answer time, receipt revokes and marker
  // commits included.
  const audienceReader=!memoryAccessIsOwnerAudience(access);
  // q1024-memsearch-fable2 (OPUS 132d9ce777 High): one clock for every step of authorization. A step whose candidates are all settled by the
  // batched statements reads nothing in slices, so the steps themselves are sliced: once the loop has been held for AUTHORIZE_STEP_MS it is
  // released before the next step goes on, however many refused records the ranked list puts ahead of the readable ones.
  // The search's start and its first word page held the loop with no release of this search's own in between (the helper and the page answer
  // as promises), so the clock starts with the search, and a step finds the loop already held for AUTHORIZE_STEP_MS released before it reads.
  let loopHeldSince=serviceStarted;
  const releaseLoop=async():Promise<void>=>{await yieldTurn();options.signal?.throwIfAborted();loopHeldSince=performance.now();};
  /** Read `refs` (the ones not yet read), a slice at a time. Stops, flagged partial, at the hydration limit. */
  const authorizeAll=async(refs:ReadonlyArray<{id:string;version:number}>):Promise<void>=>{
    const todo:Array<{id:string;version:number}>=[];
    for(const ref of refs){const key=keyOf(ref);if(!checked.has(key)&&!todo.some(other=>keyOf(other)===key))todo.push(ref);}
    if(!todo.length)return;
    // released before the deadline is judged: a step that starts past it after the release says partial before it settles anything
    if(performance.now()-loopHeldSince>=AUTHORIZE_STEP_MS)await releaseLoop();
    if(overTime()){partial=true;return;}
    // q1024-memsearch-fable2 (MAIN-RULING memint-6 (1), memint-4 (d)): the certain refusals of a step are settled by batched statements (state, then
    // the record's own write-time verdict: readable.ts writetimeWithheldRecords, the refusal the full read would reach), and only the records
    // left for a full read are charged to the work budget. The cap stays the net for full reads; it no longer ends a search whose ranked list
    // is mostly records this reader is refused (on the owner's store about 99 in 100 of the gate reader's eligible records).
    const plausible=inMemoryAccessPass(()=>{
      const kept=plausiblyReadable(todo,access.view,mode,!audienceReader&&!memoryAccessNotOwnerAudience(access));
      if(mode==="current")for(const key of writetimeWithheldRecords(todo.filter(ref=>kept.has(keyOf(ref))),access,options.ownerTurn===true))kept.delete(key);
      return kept;
    });
    const survivors:Array<{id:string;version:number}>=[];
    for(const ref of todo){if(plausible.has(keyOf(ref)))survivors.push(ref);else checked.set(keyOf(ref),{ref,value:null});}
    // (the owner's own turn: the count of reads is no cut either, ruling above)
    if(!ownerRead){
      if(survivors.length>workBudget.remaining){survivors.length=workBudget.remaining;partial=true;}
      workBudget.candidates(survivors.length);
    }
    for(let at=0;at<survivors.length;){
      if(overTime()){partial=true;return;}
      const until=performance.now()+AUTHORIZE_SLICE_MS;
      inMemoryAccessPass(()=>{do{const ref=survivors[at++];checked.set(keyOf(ref),{ref,value:hydrate(ref)});}while(at<survivors.length&&performance.now()<until);});
      if(at<survivors.length)await releaseLoop();
    }
    // at the END of a step, after what it had to read was read: a step that read its survivors without a release, or had none, releases here
    if(performance.now()-loopHeldSince>=AUTHORIZE_STEP_MS)await releaseLoop();
  };
  const readableOf=(ref:{id:string;version:number}):Readable|null=>checked.get(keyOf(ref))?.value??null;
  const candidates=candidateLists(result);
  const rankLists=async()=>{
    // The word list: the main process's own read of the index, paged on while candidates are refused (a refused record never
    // crowds a readable one out and no count of them ends the paging: only the end of the list or the hydration limit does),
    // then whatever the helper ranked that the index read did not return.
    const exhausted={lexical:false,vector:false};
    async function* wordStream():AsyncGenerator<RankedRef>{
      const seen=new Set<string>();
      let listDone=false;
      if(direct){
        let batch=direct.hits,more=direct.more,wide=RECALL_FIRST_PAGE;
        for(;;){
          for(const hit of batch){seen.add(`${hit.id}:${hit.version}`);yield [hit.id,hit.version];}
          if(!more){listDone=true;break;}
          await yieldTurn();
          // From the top each time, skipping what was seen: a wider read ranks more records, so one it adds may stand before the last page's end,
          // where a read from a position on would never look (M02p).
          wide=wide<WORD_PAGE?WORD_PAGE:wide*2;
          const next=lexicalSource?await lexicalSource(query,[],wide,0):null;
          if(!next){scanCut=true;break;}
          if(next.partial)scanCut=true;
          if(next.bounded)boundedScan=true;
          batch=next.hits.filter(hit=>!seen.has(`${hit.id}:${hit.version}`));more=next.more;
        }
      }
      for(const ref of candidates.lexical)if(!seen.has(`${ref[0]}:${ref[1]}`))yield ref;
      // The helper's list is capped; a list the main process read to its end is not.
      exhausted.lexical=!listDone&&candidates.lexicalCapped;
    }
    async function* meaningStream():AsyncGenerator<RankedRef>{
      yield* candidates.vector;
      if(candidates.vectorCapped)exhausted.vector=true;
    }
    const take=async(stream:AsyncIterable<RankedRef>)=>{
      const taken:Array<{ref:RankedRef;read:Readable}>=[],seen=new Set<string>();
      let filled=false,ended=false;
      const iterator=stream[Symbol.asyncIterator]();
      while(!filled&&!ended){
        // Pull about as many candidates as the list still needs; refused ones simply make the next pull.
        const batch:RankedRef[]=[];
        while(batch.length<Math.max(8,RANK_POSITIONS-taken.length)){
          const next=await iterator.next();
          if(next.done){ended=true;break;}
          const key=keyOf({id:next.value[0],version:next.value[1]});
          if(seen.has(key))continue;seen.add(key);batch.push(next.value);
        }
        await authorizeAll(batch.map(ref=>({id:ref[0],version:ref[1]})));
        for(const ref of batch){
          if(!checked.has(keyOf({id:ref[0],version:ref[1]}))){partial=true;return {taken,filled};}
          const read=readableOf({id:ref[0],version:ref[1]});
          if(!read)continue;
          // the caller's time window cuts here, before a ranked position is counted: an out-of-window record never takes one of the RANK_POSITIONS
          if(options.keep&&!options.keep({id:ref[0],version:ref[1],recordedAt:read.recordedAt}))continue;
          taken.push({ref,read});
          if(taken.length>=RANK_POSITIONS){filled=true;break;}
        }
        if(partial)break;
      }
      return {taken,filled};
    };
    const wordsFrom={nodes:options.allowance.spent,ms:options.allowance.spentMs(),bytes:workBudget.bytes};
    const words=await take(wordStream());
    // Only a complete page has a verdict for every match. Recount before fusion without reading any record twice.
    if(direct&&"matchedTerms" in direct&&direct.matchedTerms&&!scanCut&&!partial){
      const terms=direct.matchedTerms;
      const counts:number[]=[];
      const readable=direct.hits.map((hit,i)=>({...hit,terms:terms[i]})).filter(readableOf);
      for(const hit of readable)for(const term of hit.terms)counts[term]=(counts[term]??0)+1;
      const weights=counts.map(termWeight);
      for(const hit of readable)hit.score=hit.terms.reduce((sum,term)=>sum+weights[term],0);
      const order=new Map(readable.sort(byScore).map((hit,i)=>[keyOf(hit),i]));
      const position=(ref:RankedRef)=>order.get(`${ref[0]}:${ref[1]}`)??order.size;
      words.taken.sort((a,b)=>position(a.ref)-position(b.ref));
    }
    if(lexicalReady)addOn={allowance:options.allowance.forkAfterReserve(options.allowance.spent-wordsFrom.nodes+1,options.allowance.spentMs()-wordsFrom.ms),workBudget:workBudget.forkAfterReserve(workBudget.bytes-wordsFrom.bytes)};
    // BM25 primary: what the word list settled stands. Whatever the add-ons below run into (time, the work budget, a read that cannot
    // finish) is put back before the answer is built: they only fail to add hits.
    const wordsCut=partial;
    const meaning=await take(meaningStream());
    // A list that ran out of examined candidates before it found enough readable ones may have readable ones past the
    // budget: coverage is incomplete, and says so. Only the helper's capped lists can end that way: the word index is paged
    // to its end, whatever number of refused records stand in the way.
    const incomplete=(!words.filled&&exhausted.lexical)||(!meaning.filled&&exhausted.vector);
    const fused=new Map<string,{id:string;version:number;score:number;lexical:boolean;wordRank?:number;similarity?:number;read:Readable}>();
    words.taken.forEach(({ref,read},position)=>{fused.set(`${ref[0]}:${ref[1]}`,{id:ref[0],version:ref[1],score:1/(60+position+1),lexical:true,wordRank:position,read});});
    meaning.taken.forEach(({ref,read},position)=>{
      const key=`${ref[0]}:${ref[1]}`,previous=fused.get(key),similarity=ref[2];
      fused.set(key,{id:ref[0],version:ref[1],score:(previous?.score??0)+1/(60+position+1),lexical:previous?.lexical??false,...previous?.wordRank!==undefined?{wordRank:previous.wordRank}:{},...similarity!==undefined?{similarity}:{},read});
    });
    // BM25 primary: with the word index answering, every word hit stands ahead of every hit only the meaning search found, in the word list's own
    // order (the fused score is still reported, but the meaning list never reorders a word hit or lifts a late one over an earlier one), so a
    // meaning-only hit can never push a word hit past the limit (ASTRA :10199). Meaning-only hits order by the fused score.
    const ranked=[...fused.values()].sort(lexicalReady?(a,b)=>Number(b.lexical)-Number(a.lexical)||(a.wordRank!==undefined&&b.wordRank!==undefined?a.wordRank-b.wordRank:0)||byScore(a,b):byScore);
    // The recent scan: matches in best-first order, read in batches until enough are readable. They are an add-on (records the word index has
    // not taken yet), so they go AFTER the ranked list and fill only the places it leaves under the limit: an add-on never takes the place of
    // a hit the word index ranked (MAIN DESIGN RULING 2026-11-28 (2); ASTRA/FABLE 86122dd4b3).
    let recentReadable=0;
    unindexedScan??=await scanUnindexed();
    const recentOrder=[...unindexedScan.recentScan.hits].sort(byScore);
    for(let at=0;at<recentOrder.length&&recentReadable<RECENT_READABLE;at+=32){
      const batch=recentOrder.slice(at,at+32);
      await authorizeAll(batch);
      for(const hit of batch){
        const read=readableOf(hit);
        // the caller's time window cuts the fallback too: an out-of-window record neither fills its RECENT_READABLE budget nor is answered
        const inWindow=read!==null&&(!options.keep||options.keep({id:hit.id,version:hit.version,recordedAt:read.recordedAt}));
        if(inWindow)recentReadable++;
        if(fused.has(`${hit.id}:${hit.version}`))continue;
        if(inWindow)ranked.push({id:hit.id,version:hit.version,score:hit.score,lexical:hit.lexical??false,...hit.similarity!==undefined?{similarity:hit.similarity}:{},read:read!});
      }
      if(partial)break;
    }
    // Eligible records the meaning search could not score yet (no vector): only a record the reader may read makes coverage
    // incomplete. The helper names them in its own order; the first one this reader may read settles it. When it named a
    // full list and every one of them is refused, the walk goes on past the last of them, through the reader's eligible
    // records in key order, to the first readable one (or the end): what the reader cannot read is never counted, only the
    // hydration limit ends the walk, and then coverage is called incomplete because nothing was proven.
    let unscored:boolean|undefined;
    if(!lexicalReady&&result.unvectored!==undefined){
      unscored=false;
      const named=result.unvectored.map(ref=>({id:ref[0],version:ref[1]}));
      for(let at=0;at<named.length&&!unscored;at+=64){
        const batch=named.slice(at,at+64);
        await authorizeAll(batch);
        if(batch.some(ref=>readableOf(ref)!==null))unscored=true;
        if(partial)break;
      }
      if(!unscored&&result.unvectoredMore&&named.length){
        const walk=await readableAfter(JSON.stringify([named[named.length-1].id,named[named.length-1].version]),result.vectorModel);
        unscored=walk!==false;
      }
      if(!unscored&&partial)unscored=true;
    }
    // A scan that stopped short of the end of the eligible set matters only if a record this reader may READ lies past it.
    // Meaning search and the helper's own words are what that scan was for. A cursor is issued only when one is found.
    let paged=false,unproven=false;
    if(!lexicalReady&&result.resumeAfter!==undefined){
      const walk=await readableAfter(result.resumeAfter);
      paged=walk===true;unproven=walk==="unproven";
    }
    // MAIN-RULING 2026-11-28T17:46:44Z (row 1, option Z): the owner's own saves the index has not taken yet (recent.ts pendingOwnerSaves),
    // newest first, the first OWNER_SAVE_EXTRA this reader may read. They are read like every candidate (authorizeAll: forget, pause, deny
    // and the reader's place apply) and are an add-on like the two above: whatever their reads run into only fails to add them.
    const saves:Array<{id:string;version:number;score:number;lexical:boolean;read:Readable}>=[];
    if(ownerSaves.length){
      const held={partial};partial=false;
      try{
        for(let at=0;at<ownerSaves.length&&saves.length<OWNER_SAVE_EXTRA&&!partial;at+=8){
          const batch=ownerSaves.slice(at,at+8);
          await authorizeAll(batch);
          for(const ref of batch){
            const read=readableOf(ref);
            if(read===null||saves.length>=OWNER_SAVE_EXTRA||options.keep&&!options.keep({id:ref.id,version:ref.version,recordedAt:read.recordedAt}))continue;
            saves.push({id:ref.id,version:ref.version,score:0,lexical:false,read});
          }
        }
      }catch(error){
        // a read that refuses by throwing (a record outside the scopes this access was issued for: policy.ts MEMORY_SCOPE_DENIED) ends the
        // add-on with nothing added; a search that was aborted or whose access ended still ends as it would have
        options.signal?.throwIfAborted();assertMemoryAccess(access);
        logSwallowed("recall",error);saves.length=0;
      }
      partial=held.partial;
    }
    if(addOn){options.allowance.absorb(addOn.allowance);addOn=null;}
    if(lexicalReady)partial=wordsCut;
    return {ranked:ranked.map(({read,wordRank:_wordRank,...hit})=>({...hit,...read})),saves:saves.map(({read,...hit})=>({...hit,...read})),incomplete:incomplete||unproven,unscored,recentReadable,meaningRead:meaning.taken.length>0,paged};
  };
  /** Walk the reader's eligible records after `start`, in key order, to the first one it may read (with `model`: the first one it
   * may read that has no vector under that model). true: found one; false: the end was reached with none; "unproven": the
   * hydration limit ended the walk first. Refused records are never counted. */
  async function readableAfter(start:string,model?:string):Promise<boolean|"unproven">{
    for(let cursor=start;;){
      const rows=eligibleViewPage(database(),access.view,cursor,ELIGIBLE_PAGE,scanBudget);
      if(!rows.length)return scanBudget.remaining===0?"unproven":false;
      // Without a model to look under (or an index to look in) every record counts: more cautious, never less.
      const wanted=model!==undefined?vectorlessAmong(rows,model)??rows:rows;
      await authorizeAll(wanted);
      if(wanted.some(row=>readableOf(row)!==null))return true;
      if(partial)return "unproven";
      cursor=JSON.stringify([rows[rows.length-1].id,rows[rows.length-1].version]);
    }
  }
  // Option Z (above), fail closed on who gets it: the bot's own memory_search (not the turn's recall frame, whose room the thread checkpoint
  // needs) made in the owner's own typed turn (a room, guest, channel or routine reader keeps the ranked list and its evidence rules alone),
  // over a word index that answered (so the reads below draw on the add-on forks), for what is current, on the first page. The read is
  // bounded by its own clock (recent.ts OWNER_SAVE_WALK_MS) and is an add-on: an error in it adds nothing and is logged, never the search's.
  let ownerSaves:Array<{id:string;version:number}>=[];
  if(caller==="tool"&&options.ownerTurn===true&&!audienceReader&&lexicalReady&&!options.historical&&!options.cursor){
    try{ownerSaves=await pendingOwnerSaves(access,{deadlineAt:serviceStarted+hydrationLimitMs-KEYWORD_HYDRATION_RESERVE_MS,...options.signal?{signal:options.signal}:{}});}
    catch(error){options.signal?.throwIfAborted();assertMemoryAccess(access);logSwallowed("recall",error);}
  }
  const lists=await rankLists();
  const hits=lists.ranked;
  assertMemoryAccess(access);
  // Whether every readable record was counted. The word index answered: its list is complete unless its own scan was cut or bounded (below).
  // It did not: the helper's own flag (an older helper), or no readable record is waiting for its vector.
  let coverage:boolean|undefined=lexicalReady?true:result.unvectored!==undefined?(lists.unscored===false):result.coverageComplete;
  if(!lexicalReady&&(lists.incomplete||lists.paged))coverage=false;
  // Without the word index the recent scan stands in for it, and a window it could not finish leaves the answer cut (the walk of pending
  // projections stands only for the unindexed part, FABLE :9290 High 1).
  if(!lexicalReady&&!unindexedScan!.recentScan.complete&&!(coverage===true&&result.unvectored!==undefined&&result.vectorModel!==undefined&&memoryIndexReaderState()==="ready"))scanCut=true;
  if(!lexicalReady&&unindexedScan!.pendingWalk?.complete)scanCut=true;
  if(helperAnswered&&!cached&&!result.degradedReason&&coverage&&result.vectorRows>0)queryCache.set(cacheKey,result);
  // q1024-memsearch D: what is answered is read again here, in one synchronous pass with no await between it and the answer,
  // so a record withdrawn while the loop was released is never answered. It is O(limit): capture moves data_revision with every
  // message, and reading every accepted record again whenever it moved (up to three rounds, then nothing) left turn recall
  // empty under a live session. A record that moved may still have shifted the order of the others; it cannot be answered.
  // The limit counts what this read finds readable (ASTRA :9229): a withdrawn record never takes the slot of a readable one ranked below it.
  const selected=inMemoryAccessPass(()=>{
    const answer:typeof hits=[];
    for(const hit of hits){
      if(answer.length>=limit)break;
      const fresh=hydrate(hit);if(fresh)answer.push({...hit,...fresh});
    }
    // Option Z: the owner's pending saves go AFTER the ranked answer and past its limit (by at most OWNER_SAVE_EXTRA), never in the place of
    // a hit; each is read again here like the hits above, and one that cannot be read now, or does not fit, is left out without a mark.
    let bytes=-1;
    for(const save of lists.saves){
      if(answer.some(hit=>hit.id===save.id))continue;
      const held={partial};
      const fresh=hydrate(save);
      partial=held.partial;
      if(!fresh)continue;
      if(bytes<0)bytes=Buffer.byteLength(JSON.stringify(answer));
      const size=Buffer.byteLength(JSON.stringify({...save,...fresh}))+1;
      if(bytes+size>OWNER_SAVE_ANSWER_BYTES)continue;
      bytes+=size;answer.push({...save,...fresh});
    }
    return answer;
  });
  recordMemoryRetrieval(selected.length);
  noteRecallMode(access.threadId,lists.meaningRead?"hybrid":"lexical");
  const totalMs=performance.now()-serviceStarted;
  noteMemorySearch(selected.length,totalMs,{prepMs:bridgeStarted-serviceStarted,bridgeMs:bridgeDone-bridgeStarted,hydrationMs:performance.now()-bridgeDone});
  options.telemetry?.({vectorRows:result.vectorRows,...options.profile?{service:{cacheHit:Boolean(cached),preparationMs:bridgeStarted-serviceStarted,bridgeMs:bridgeDone-bridgeStarted,hydrationMs:performance.now()-bridgeDone}}:{},...result.workerPeakRssBytes!==undefined?{workerPeakRssBytes:result.workerPeakRssBytes}:{},...result.profile!==undefined?{profile:result.profile}:{},...result.timings!==undefined?{timings:result.timings}:{}});
  // What the reader is told. Hits that came from words alone, or a hydration cut short, are partial, never "unavailable";
  // MEMORY_RECALL_UNAVAILABLE is kept for a search that found nothing at all because its sources could not answer.
  const keywordOnly=!helperAnswered&&!cached;
  // memremove-b R5 (MAIN-RULING simplify, memint-5 H1): a paged answer (a readable record lies past the helper's cursor) is partial,
  // to the bot, in the log and on the status, never labelled full; with no readable hit on this page it is still partial (reason and
  // logged outcome), never unavailable or empty (ASTRA d9e9c11bde, 6c2d1a799b).
  const cut=partial||scanCut||lists.paged||keywordOnly&&!lexicalReady;
  const degradedReason=cut?(selected.length||lists.paged?"MEMORY_RECALL_PARTIAL":"MEMORY_RECALL_UNAVAILABLE"):result.degradedReason;
  const isPartial=keywordOnly&&!lexicalReady||partial||scanCut||lists.paged;
  if(caller==="turn")noteTurnRecallHealth({at:Date.now(),smart:!keywordOnly,hits:selected.length,cut:degradedReason==="MEMORY_RECALL_UNAVAILABLE"?"unavailable":degradedReason==="MEMORY_RECALL_PARTIAL"?"partial":null});
  const cause=partial?"MEMORY_RECALL_HYDRATION_LIMIT":scanCut||lists.paged?"MEMORY_RECALL_SCAN_LIMIT":helperCause??result.degradedReason;
  if(cause)noteRecallDegraded(caller,cause,{hits:selected.length,ms:totalMs,index:lexicalReady?"ready":memoryIndexReaderDiag(),outcome:!selected.length&&!lists.paged?"empty":isPartial?"partial":result.degradedReason==="semantic-skipped"?"words":"full"});
  const note=caller==="tool"&&isPartial?(selected.length||degradedReason==="MEMORY_RECALL_PARTIAL"?PARTIAL_NOTE:degradedReason==="MEMORY_RECALL_UNAVAILABLE"?UNAVAILABLE_NOTE:undefined):caller==="tool"&&boundedScan?BOUNDED_NOTE:undefined;
  // The recent scan is a FALLBACK only when the word index did not answer; then it is reported when it found a record this reader may read.
  const recentFallback=!lexicalReady&&lists.recentReadable>0;
  if(cut||boundedScan||recentFallback)coverage=false;
  // Without the word index, a meaning search that was dropped leaves what it alone would find unread: never reported complete.
  if(!lexicalReady&&!helperAnswered&&!cached)coverage=false;
  // Only these fields are the answer. The helper's counts, memory use and timings stay in the process (telemetry above), and
  // the helper's cursor, an id that may name a record this reader cannot read, is replaced by a token only this reader can use.
  // Final admission check follows every callback and all result construction work.
  assertMemoryAccess(access);
  ownerClock?.stop();
  // after the turn health and the tool note above: a record left out for its own check marks neither, it adds the bundle's left-out code
  const told=degradedReason??(leftOut?"MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE" as const:undefined);
  return {hits:selected,...told!==undefined?{degradedReason:told}:{},...coverage!==undefined?{coverageComplete:coverage}:{},...lists.paged?{nextCursor:sealMemoryCursor(result.resumeAfter!,access,options.historical??false)}:{},
    ...isPartial?{partial:true,recallMode:"keyword" as const}:{},
    // A readable record may have been missed (hydration or scan cut short, or words only before the word index is ready); words-only recall over a ready index misses none.
    ...partial||scanCut||lists.paged||keywordOnly&&!lexicalReady||leftOut?{missed:true as const}:{},...note?{note}:{},evolutionPolicyRevision:evolutionPolicy.revision,...recentFallback?{recentFallback:true}:{},
    };
}

/** What a reader may read of a record, as search shows it. */
type Readable={text:string;scopeId:string;assertion:string;state:string;pinned:boolean;sourceOutcome?:"failed";validFrom:number;validTo:number|null;recordedAt:number;evidence:Array<Record<string,unknown>>};
/** Ranked positions that carry score, per list, counted among the records the reader may read. */
const RANK_POSITIONS=50;
const WORD_PAGE=100;

/** The helper's two ranked lists. An older helper answers with scored hits only: those are read as the same two lists. */
function candidateLists(result:MemorySearchResult):{lexical:RankedRef[];vector:RankedRef[];lexicalCapped:boolean;vectorCapped:boolean}{
  if(result.lexicalRanked||result.vectorRanked){
    const lexical=result.lexicalRanked??[],vector=result.vectorRanked??[];
    return {lexical,vector,lexicalCapped:lexical.length>=SEARCH_LIST_DEPTH,vectorCapped:vector.length>=VECTOR_LIST_DEPTH};
  }
  const vector:RankedRef[]=result.hits.filter(hit=>typeof hit.similarity==="number").sort((a,b)=>b.similarity!-a.similarity!||compareRefs(a,b)).map(hit=>[hit.id,hit.version,hit.similarity!]);
  const lexical:RankedRef[]=result.hits.filter(hit=>typeof hit.similarity!=="number"||hit.lexical===true).map(hit=>[hit.id,hit.version]);
  return {lexical,vector,lexicalCapped:false,vectorCapped:false};
}

/** A bridge that is busy with a long job (or deaf to the abort) cannot hold the turn: the
 * wait ends when the signal does, whether or not the bridge answers. */
function withinDeadline<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  work.catch(()=>{});
  return new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(new Error("MEMORY_QUERY_DEADLINE"));
    if(signal.aborted)return stop();
    signal.addEventListener("abort",stop,{once:true});
    work.then(resolve,reject).finally(()=>signal.removeEventListener("abort",stop));
  });
}

/** ONEINDEX + H4: a scope-set reader's words come from the shared index (rare-word plan + postings, eligible form, its computed scopes).
 * When the index cannot answer (missing, unreadable, blocked, writer drain) this is null and searchMemory takes its bounded keyword
 * fallback (keywordMemoryHits + recentMemoryHitsSliced over the reader's own records, recent.ts), so a cold index never gives an empty
 * recall and never waits on a view build. */
async function sharedPage(query: string, access: MemoryAccess, limit: number, offset: number, historical: boolean, deadlineAt: number, signal: AbortSignal) {
  try { return await lexicalPageSliced(query,scopeSetOf(access.view)!.set.scopes,limit,offset,undefined,{eligible:true,historical,deadlineAt,signal}); }
  catch (error) { logSwallowed("recall",error); return null; }
}
