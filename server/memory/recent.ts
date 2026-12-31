import { pendingViewPage, recentViewPage, viewTextReader, RecallWorkBudget } from './recall-view-index.ts';
import { scopeSetOf, type RecentCut } from './oneindex.ts';
import { randomUUID } from "node:crypto";
import { BACKGROUND_BUSY_MS, database, DatabaseBusyError, isDatabaseBusy, withBusyBudget } from "../database.ts";
import { assertMemoryAccess, type MemoryAccess } from "./policy.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { CURRENT_MEMORY, REACHABLE_RECORD } from "./eligibility.ts";
import { isPipKind, PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import type { IndexHit } from "./index.ts";
import { byScore } from "./ref-order.ts";

type RecentTurn = { messageIds?: readonly string[]; replyId?: string };

/** A small authorized catch-up uses the same durable leases as the worker.
 * At most two 64KiB source chunks; no synthesis/model work on this path.
 *
 * This WRITES (a claim, the records and a checkpoint), so it is not part of recall: searchMemory and bundle
 * assembly perform no writes at all (PROPOSAL-v2 10.1, AUDIT B1). The turn calls catchUpRecentMemory once,
 * before recall starts, so a message written a moment ago is still found while the worker is behind. */
export function materializeRecentMemory(access: MemoryAccess, signal?: AbortSignal, onCompleted?: (jobId:string)=>void, turn?: RecentTurn & { withinMs?: number }) {
  const owner=`recall-${randomUUID()}`,start=performance.now();let completed=0;
  for(let n=0;n<2&&performance.now()-start<25;n++){
    signal?.throwIfAborted();assertMemoryAccess(access);
    // The last reply can still be in the helper. Finish it within this turn's two slices, before other recent work.
    const reply = turn?.replyId ? {threadId: access.threadId, messageId: turn.replyId} : undefined;
    const job = reply && database().prepare(`SELECT j.id FROM memory_sources s JOIN memory_jobs j
      ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.stage_version='1'
      WHERE s.id=? AND s.state='active' AND j.status IN ('pending','partial','leased')`)
      .get(`message:${reply.threadId}:${reply.messageId}`);
    // A room only needs the reply. Direct turns also catch up the reader's scopes, excluding the current prompt.
    if (!job && reply && !turn?.messageIds) break;
    const exclude = turn?.messageIds?.length ? {threadId: access.threadId, messageIds: turn.messageIds} : undefined;
    const work = claimMemoryJob(owner, Date.now(), access.view, {
      recentWithinMs: turn?.withinMs, ...(job ? { jobId: String(job.id), reply, busyMs: 0 } : { exclude }),
    });
    if(!work)break;
    const result=captureWork(work);
    signal?.throwIfAborted();assertMemoryAccess(access,work.scopeId);
    publishMemoryWork(work,owner,result);completed++;
    if(result.status==="complete"){
      const id=work.id;
      const checkpoint=refreshMemoryCheckpoint(id);
      const published=checkpoint.status==="deferred"?checkpoint.covered??[]:[id,...checkpoint.covered??[]];
      if(onCompleted)for(const done of published)setImmediate(()=>onCompleted(done));
    }
  }
  return completed;
}

const recentCheck=(db:ReturnType<typeof database>)=>db.prepare(`SELECT r.kind,r.state,EXISTS(SELECT 1 FROM memory_projection_receipts p WHERE p.record_id=r.id AND p.record_version=r.version AND p.lexical_status='indexed') AS indexed FROM memory_records r WHERE r.id=? AND r.version=? AND ${CURRENT_MEMORY} AND ${REACHABLE_RECORD}`);

/** Bounded fallback, not an alternate full archive search. Reads at most the
 * newest RECENT_VISIT_ROWS rows of the table, keeps the newest 256 that are not
 * PIP rows, and returns only current authorized lexical hits. Filtering PIP rows
 * before the row limit walked every one of them first (msearch review P1). */
export const RECENT_VISIT_ROWS=2048;
/** Rows of text the fallback reads in all, shared out across every scope the reader reaches. */
export const RECENT_TEXT_ROWS=512;
/** The fallback hands back EVERY match it read, best first, with no global cut: they are candidates only, and searchMemory
 * authorizes them in the order given, as many as it needs, inside its time limit. A cut made here would be made before
 * authorization, so refused matches in one scope could push another scope's readable match out of the answer (msearch review
 * round 6). The number of matches is bounded where they are read: RECENT_TEXT_ROWS text rows shared across the scopes (at least
 * 8 each), so this never grows with the table. */
export function recentMemoryHits(query:string,access:MemoryAccess,budget=new RecallWorkBudget()):IndexHit[]{
  assertMemoryAccess(access);
  const terms=keywordTerms(query);if(!terms.length)return [];
  const db=database(),rows=recentViewPage(db,access.view,Number.MAX_SAFE_INTEGER,RECENT_VISIT_ROWS,budget),matches:IndexHit[]=[];
  const check=recentCheck(db),readText=viewTextReader(db,budget);
  let texts=0;
  for(const ref of rows) {
    if(texts>=RECENT_TEXT_ROWS)break;
    const row=check.get(ref.id,ref.version);
    if(!row || row.state!=='active' || Number(row.indexed) || isPipKind(String(row.kind)))continue;
    const text=readText(ref);if(text===null)break;texts++;
    matches.push(...keywordScore([{...ref,text}],terms));
  }
  return matches.sort(byScore);
}

// Keep the page order and check the cumulative byte cost before loading any payload past the allowance.
// A pending page already selected its receipts. Only the recent window excludes indexed versions.
function keywordPage(db:ReturnType<typeof database>,recent:boolean) {
  return db.prepare(`WITH sizes AS (
    SELECT j.key AS pos,r.rowid AS rid,octet_length(r.text) AS n
    FROM json_each(?1) j CROSS JOIN memory_records r
    WHERE r.id=json_extract(j.value,'$.id') AND r.version=json_extract(j.value,'$.version')
      ${recent?"AND NOT EXISTS(SELECT 1 FROM memory_projection_receipts p WHERE p.record_id=r.id AND p.record_version=r.version AND p.lexical_status='indexed')":""}
      AND ${CURRENT_MEMORY} AND ${REACHABLE_RECORD}
    ORDER BY j.key LIMIT ?2
  )
  SELECT pos,n,CASE WHEN sum(n) OVER (ORDER BY pos)<=?3 THEN (SELECT text FROM memory_records WHERE rowid=rid) END AS text
  FROM sizes ORDER BY pos`);
}

/** Producer owner: recall-scope (admitted references and authority).
 * Consumer owner: salv-tri-b (deadline slicing). The shared request allowance
 * bounds both reference visits and payload bytes; no scope list is enumerated. */
export const RECENT_VIEW_SLICE=64;
export async function recentMemoryHitsSliced(query:string,access:MemoryAccess,options:{deadlineAt:number;signal?:AbortSignal;workBudget?:RecallWorkBudget}):Promise<{hits:IndexHit[];complete:boolean}>{
  options.signal?.throwIfAborted();assertMemoryAccess(access);
  const terms=keywordTerms(query);if(!terms.length)return {hits:[],complete:true};
  const db=database(),budget=options.workBudget??new RecallWorkBudget(),hits:IndexHit[]=[];
  const current=keywordPage(db,true);
  let before=Number.MAX_SAFE_INTEGER,visited=0,texts=0;
  // one cut object for the whole walk: each page continues from the rows the last one read and charged (oneindex.ts RecentCut)
  const cut:RecentCut={};
  const finish=(complete:boolean)=>{
    options.signal?.throwIfAborted();assertMemoryAccess(access);
    return {hits:hits.sort(byScore),complete:complete&&performance.now()<options.deadlineAt};
  };
  while(visited<RECENT_VISIT_ROWS && texts<RECENT_TEXT_ROWS){
    options.signal?.throwIfAborted();assertMemoryAccess(access);
    if(performance.now()>=options.deadlineAt || budget.remaining===0)return finish(false);
    const limit=Math.min(RECENT_VIEW_SLICE,RECENT_VISIT_ROWS-visited,budget.remaining);
    const rows=recentViewPage(db,access.view,before,limit,budget,cut);visited+=rows.length;
    let cutShort=false;
    for(const row of current.iterate(JSON.stringify(rows),RECENT_TEXT_ROWS-texts,budget.byteRemaining)){
      const charged=budget.text(Number(row.n));
      options.signal?.throwIfAborted();
      if(!charged || performance.now()>=options.deadlineAt){cutShort=true;break;}
      const ref=rows[Number(row.pos)];
      hits.push(...keywordScore([{...ref,text:row.text}],terms));
      if(++texts>=RECENT_TEXT_ROWS){cutShort=true;break;}
    }
    if(cutShort)return finish(false);
    // MAIN-RULING 2026-11-26T22:06Z (a): a page the raw budget ended (cut) is short without being the end of the reader's records
    if(cut.before!==undefined)return finish(false);
    if(rows.length<limit)return finish(true);
    before=rows.at(-1)!.rowid;
    await yieldTurn();
  }
  return finish(false);
}

/** MAIN-RULING memint-3 (4): the records the word index has not indexed yet are the reader's pending projections (a fresh save, the capture
 * backlog). Read to their END, in key order, and scored by their words like the recent fallback, they cover what that fallback is for: with the
 * word index answering for every indexed record, a complete walk means the whole store was searched. Bounded by the backlog, never by the size of
 * the store (the newest-first walk reads at most RECENT_VISIT_ROWS rows and cannot finish on a large one). complete=false: the work budget, the
 * byte ceiling or the deadline ended the walk first. */
export const PENDING_KEYWORD_PAGE=256;
export async function pendingMemoryHitsSliced(query:string,access:MemoryAccess,options:{deadlineAt:number;signal?:AbortSignal;workBudget?:RecallWorkBudget}):Promise<{hits:IndexHit[];complete:boolean}>{
  options.signal?.throwIfAborted();assertMemoryAccess(access);
  const terms=keywordTerms(query);if(!terms.length)return {hits:[],complete:true};
  const db=database(),budget=options.workBudget??new RecallWorkBudget(),hits:IndexHit[]=[];
  const finish=(complete:boolean)=>{
    options.signal?.throwIfAborted();assertMemoryAccess(access);
    return {hits:hits.sort(byScore),complete:complete&&performance.now()<options.deadlineAt};
  };
  const current=keywordPage(db,false);
  for(let after='';;){
    if(performance.now()>=options.deadlineAt || budget.remaining===0)return finish(false);
    const refs=pendingViewPage(db,access.view,after,PENDING_KEYWORD_PAGE,budget);
    if(!refs.length)return finish(budget.remaining>0);
    let cutShort=false;
    for(const row of current.iterate(JSON.stringify(refs),PENDING_KEYWORD_PAGE,budget.byteRemaining)){
      const charged=budget.text(Number(row.n));
      options.signal?.throwIfAborted();
      if(!charged || performance.now()>=options.deadlineAt){cutShort=true;break;}
      const ref=refs[Number(row.pos)];
      hits.push(...keywordScore([{...ref,text:row.text}],terms));
    }
    if(cutShort)return finish(false);
    after=JSON.stringify([refs[refs.length-1].id,refs[refs.length-1].version]);
    await yieldTurn();
  }
}

/** MAIN-RULING 2026-11-28T17:46:44Z (s-memrows row 1, option Z): the owner's own explicit saves the word index has not taken yet are
 * answered IN ADDITION to the ranked list (search.ts), newest first, at most OWNER_SAVE_EXTRA of them, whatever the words of the question:
 * a fresh save has no place in a BM25 list that the store's older records already fill, so a natural question never reached it until the
 * background run indexed it. No storage, no second index writer and no BM25 copy: the receipts are read, and the text comes from the
 * record when search.ts reads it (readableMemoryRecord), so forget, pause, deny and the reader's place apply as for every hit.
 *
 * An explicit save = an active fact, procedure or canon line in the reader's own scopes whose receipt is still pending and that automatic
 * learning did not make current itself. Automatic learning writes a line in the learning ledger for every record version it makes current
 * ('activated', automatic-learning.ts activateGroundedMemory, or 'superseded' when it replaces an older fact, consolidate.ts and
 * routes.ts): an extracted fact, and a bot's save that the learning policy activated, carry one and stay with the background run, as
 * before. What the owner made current carries none: memory_save in the owner's own turn, Remember, Copy to, an approval or Keep on the
 * Memory screen (of an extracted fact too) and an owner edit (a new version). MAIN-RULING 2026-11-28T21:45:21Z (option A): anything the
 * learning policy activated is not the owner's explicit save here, even a memory_save in the owner's own turn that also read outside
 * content (it goes through the policy and carries an 'activated' line); it stays fully findable by BM25. A No-limits auto-approval
 * (authority.ts applyMemoryApproval) is the owner's standing approval and counts. Capture windows are kind 'source'; checkpoints, imports,
 * episodes and Continuity rows have their own kinds.
 *
 * The walk is bounded by the receipts it visits and by its own clock, never by the size of the store or of the pending backlog: receipts
 * are read newest first (a save writes its receipt last; a receipt set back to pending keeps its old place), OWNER_SAVE_SLICE at a time
 * with the loop released between slices, until OWNER_SAVE_CANDIDATES are found, OWNER_SAVE_VISIT receipts were read, OWNER_SAVE_WALK_MS
 * have passed or the caller's deadline does. Whatever ends it, what was found is the newest (an add-on only fails to add). The reader's
 * scopes are part of the statement, so another bot's or place's saves never take a candidate's place; up to OWNER_SAVE_CANDIDATES are
 * handed back so that a record this reader is refused does not use up one of the OWNER_SAVE_EXTRA places. */
export const OWNER_SAVE_EXTRA=5;
export const OWNER_SAVE_CANDIDATES=32;
export const OWNER_SAVE_SLICE=512;
export const OWNER_SAVE_VISIT=4096;
export const OWNER_SAVE_WALK_MS=20;
const OWNER_SAVE_KINDS="('fact','procedure','character-canon')";
export async function pendingOwnerSaves(access:MemoryAccess,options:{deadlineAt:number;signal?:AbortSignal}):Promise<Array<{id:string;version:number;at:number}>>{
  options.signal?.throwIfAborted();assertMemoryAccess(access);
  const held=scopeSetOf(access.view);
  // (a reader with no scope set, an older view handle, gets the ranked list alone)
  if(!held)return [];
  const db=database(),scopes=JSON.stringify(held.set.scopes),endAt=Math.min(options.deadlineAt,performance.now()+OWNER_SAVE_WALK_MS);
  const page=db.prepare(`SELECT p.rowid AS rowid,p.record_id AS id,p.record_version AS version,CASE WHEN p.lexical_status='pending' THEN (SELECT r.created_at FROM memory_records r
      WHERE r.id=p.record_id AND r.version=p.record_version AND r.scope_id IN (SELECT value FROM json_each(?1)) AND r.kind IN ${OWNER_SAVE_KINDS}
      AND NOT EXISTS (SELECT 1 FROM memory_learning_events e WHERE e.record_id=r.id AND e.record_version=r.version AND e.kind IN ('activated','superseded'))
      AND ${CURRENT_MEMORY} AND ${REACHABLE_RECORD}) END AS at
    FROM memory_projection_receipts p WHERE p.rowid<?2 ORDER BY p.rowid DESC LIMIT ?3`);
  const found=new Map<string,{id:string;version:number;at:number}>();
  for(let before=Number.MAX_SAFE_INTEGER,visited=0;visited<OWNER_SAVE_VISIT&&found.size<OWNER_SAVE_CANDIDATES;){
    const rows=page.all(scopes,before,OWNER_SAVE_SLICE);visited+=rows.length;
    for(const row of rows)if(row.at!==null)found.set(`${row.id}:${row.version}`,{id:String(row.id),version:Number(row.version),at:Number(row.at)});
    if(rows.length<OWNER_SAVE_SLICE||performance.now()>=endAt)break;
    before=Number(rows[rows.length-1].rowid);
    await yieldTurn();
    options.signal?.throwIfAborted();assertMemoryAccess(access);
  }
  return [...found.values()].sort((a,b)=>b.at-a.at||(a.id<b.id?-1:a.id>b.id?1:b.version-a.version)).slice(0,OWNER_SAVE_CANDIDATES);
}

function keywordTerms(query:string):string[]{
  return [...new Set(query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)??[])].slice(0,20);
}
function keywordScore(rows:ReadonlyArray<Record<string,unknown>>,terms:readonly string[]):IndexHit[]{
  return rows.flatMap(row=>{
    const text=String(row.text).normalize("NFKC").toLowerCase();
    const matches=terms.filter(term=>text.includes(term)).length;
    return matches?[{id:String(row.id),version:Number(row.version),score:matches/terms.length,lexical:true as const}]:[];
  });
}

/** How many of the reader's newest current records the keyword fallback reads, at most. */
export const KEYWORD_FALLBACK_WINDOW=4000;
/** Rows one slice visits in one scope, PIP and all: the unit of synchronous work between yields. */
export const KEYWORD_FALLBACK_SLICE=512;
/** Rows visited in all, whatever they turn out to be. Four million PIP rows newer than the reader's notes cost the
 * old scan 585 ms in one synchronous step (msearch review P1); this caps the walk instead. */
export const KEYWORD_FALLBACK_MAX_ROWS=16384;
/** Text bytes read in all. */
export const KEYWORD_FALLBACK_MAX_BYTES=8*1024*1024;
/** Wall time the fallback may take, at most; the caller may give it less. */
export const KEYWORD_FALLBACK_BUDGET_MS=250;
export interface KeywordScan {hits:IndexHit[];visited:number;bytes:number;slices:number;complete:boolean}
const yieldTurn=()=>new Promise<void>(resolve=>setImmediate(resolve));

/** The keyword search recall falls back to when neither the word index nor the helper can answer (index missing or
 * being rebuilt, helper busy or down). Walks each scope's active rows newest first through the (scope_id,state) index,
 * one slice of KEYWORD_FALLBACK_SLICE rows at a time, yielding between slices, and stops at whichever comes first: the
 * window of current records, the row cap, the byte cap, the time budget or the signal. Writes nothing and returns
 * candidates only: searchMemory checks every hit against current state, access, identity, audience and withheld
 * sources exactly as it does any other hit. Best matches first, ties by (record id, version). */
export async function keywordMemoryHits(query:string,access:MemoryAccess,options:{limit?:number;budgetMs?:number;signal?:AbortSignal;workBudget?:RecallWorkBudget}={}):Promise<KeywordScan>{
  assertMemoryAccess(access);
  const started=performance.now(),deadline=started+Math.min(KEYWORD_FALLBACK_BUDGET_MS,options.budgetMs??KEYWORD_FALLBACK_BUDGET_MS);
  const budget=options.workBudget??new RecallWorkBudget(),db=database(),terms=keywordTerms(query);
  const check=db.prepare('SELECT kind,state FROM memory_records WHERE id=? AND version=?'),readText=viewTextReader(db,budget);
  const scan:KeywordScan={hits:[],visited:0,bytes:0,slices:0,complete:false};let before=Number.MAX_SAFE_INTEGER,window=0;
  const cut:RecentCut={};
  while(budget.remaining>0 && window<KEYWORD_FALLBACK_WINDOW) {
    assertMemoryAccess(access);
    if(options.signal?.aborted || performance.now()>=deadline)break;
    const rows=recentViewPage(db,access.view,before,Math.min(KEYWORD_FALLBACK_SLICE,KEYWORD_FALLBACK_MAX_ROWS-scan.visited),budget,cut);
    scan.slices++;scan.visited+=rows.length;
    // MAIN-RULING 2026-11-26T22:06Z (a): a cut page (the raw budget ended it) is never the end of the walk, so the scan is not complete
    if(!rows.length){scan.complete=cut.before===undefined;break;}
    for(const ref of rows) {
      const row=check.get(ref.id,ref.version);
      if(!row || row.state!=='active' || isPipKind(String(row.kind)))continue;
      if(window++>=KEYWORD_FALLBACK_WINDOW)break;
      const bytesBefore=budget.bytes,text=readText(ref);if(text===null)return scan;
      scan.bytes+=budget.bytes-bytesBefore;scan.hits.push(...keywordScore([{...ref,text}],terms));
    }
    before=rows.at(-1)!.rowid;
    if(cut.before!==undefined)break;
    if(rows.length<KEYWORD_FALLBACK_SLICE){scan.complete=true;break;}
    await yieldTurn();
  }
  scan.hits.sort(byScore);scan.hits=scan.hits.slice(0,options.limit??50);return scan;
}
export async function keywordScan(db:ReturnType<typeof database>,query:string,scopeIds:readonly string[],options:{limit?:number;budgetMs?:number;signal?:AbortSignal}={}):Promise<KeywordScan>{
  const started=performance.now(),deadline=started+Math.max(0,Math.min(KEYWORD_FALLBACK_BUDGET_MS,options.budgetMs??KEYWORD_FALLBACK_BUDGET_MS));
  const terms=keywordTerms(query),limit=options.limit??50;
  const scan:KeywordScan={hits:[],visited:0,bytes:0,slices:0,complete:false};
  if(!terms.length){scan.complete=true;return scan;}
  // A slice reads keys and sizes only; a row's text is read on its own, after the byte cap has been checked against its
  // size (octet_length reads the stored length, not the text). The cap holds per row as it is read, not between
  // slices: 512 rows of 4 KiB once read 12.6 MB past an 8 MiB cap (msearch review round 2).
  const slice=db.prepare(`SELECT r.rowid AS rid,r.id,r.version,r.kind IN ${PIP_ALL_KINDS_SQL} AS pip,octet_length(r.text) AS bytes
    FROM memory_records r INDEXED BY memory_records_scope WHERE r.scope_id=? AND r.state='active' AND r.rowid<? ORDER BY r.rowid DESC LIMIT ?`);
  const textOf=db.prepare("SELECT text FROM memory_records WHERE rowid=?");
  const current=db.prepare(`SELECT 1 FROM memory_records r WHERE r.id=? AND r.version=? AND ${CURRENT_MEMORY}`);
  const cursors=new Map([...new Set(scopeIds)].map(scope=>[scope,Number.MAX_SAFE_INTEGER]));
  const found:Array<IndexHit&{rid:number}>=[];
  let window=0;
  while(cursors.size){
    for(const [scope,before] of cursors){
      if(options.signal?.aborted||performance.now()>=deadline||scan.visited>=KEYWORD_FALLBACK_MAX_ROWS||scan.bytes>=KEYWORD_FALLBACK_MAX_BYTES||window>=KEYWORD_FALLBACK_WINDOW)return finish();
      const rows=slice.all(scope,before,Math.min(KEYWORD_FALLBACK_SLICE,KEYWORD_FALLBACK_MAX_ROWS-scan.visited));
      scan.slices++;scan.visited+=rows.length;
      if(rows.length<KEYWORD_FALLBACK_SLICE)cursors.delete(scope);else cursors.set(scope,Number(rows.at(-1)!.rid));
      for(const row of rows){
        if(Number(row.pip))continue;
        if(window>=KEYWORD_FALLBACK_WINDOW)break;
        const bytes=Number(row.bytes);
        // The next row's text would pass the byte cap: the scan ends here, before reading it.
        if(scan.bytes+bytes>KEYWORD_FALLBACK_MAX_BYTES)return finish();
        window++;
        const text=textOf.get(row.rid)?.text;scan.bytes+=bytes;
        const [hit]=keywordScore([{id:row.id,version:row.version,text}],terms);
        if(hit&&current.get(hit.id,hit.version))found.push({...hit,rid:Number(row.rid)});
      }
      // One slice of synchronous work at a time: whatever is waiting on the event loop runs before the next.
      if(cursors.size)await yieldTurn();
    }
  }
  scan.complete=true;
  return finish();
  function finish(){
    scan.hits=found.sort(byScore).slice(0,limit).map(hit=>({id:hit.id,version:hit.version,score:hit.score,lexical:true as const}));
    return scan;
  }
}

/** The turn's one catch-up step, run before recall: skips the messages the turn already holds (its own prompt: recall leaves it out, so
 * capturing it now buys nothing and costs three writes), lock-tolerant (a held write lock means "the worker will
 * get to it", not an error and not a wait), and never longer than two chunks or 25 ms of work. */
export const CATCH_UP_WINDOW_MS = 15 * 60_000;
export function catchUpRecentMemory(access: MemoryAccess, signal?: AbortSignal, onCompleted?: (jobId:string)=>void, turn?: RecentTurn): number {
  // Only what was written in the last quarter hour: a standing backlog (an upgrade, a long outage) is the worker's, not one turn's.
  try { return withBusyBudget(BACKGROUND_BUSY_MS, "recall-catchup", () => materializeRecentMemory(access, signal, onCompleted, { ...turn, withinMs: CATCH_UP_WINDOW_MS })); }
  catch (error) {
    if (error instanceof DatabaseBusyError || isDatabaseBusy(error)) return 0;
    throw error;
  }
}
