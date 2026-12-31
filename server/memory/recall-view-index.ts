// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Consumer owner: recall-scope. Every page driver answers from the handle's computed scope set (ONEINDEX); 1.0.25 deleted the per-thread
// view (q1025-del-recallview), so a handle that is not a scope set is refused.
import type { DatabaseSync } from "node:sqlite";
import { noteViewCandidates, noteViewText, type RecallViewHandle } from './recall-view.ts';
import { wordTerms } from './postings.ts';
import { coldTextPage, eligibleScopePage, frameScopePage, pendingScopePage, recentScopePage, scopeSetOf, type RecentCut } from './oneindex.ts';

export const RECALL_RAW_LIMIT=16_384, RECALL_TEXT_LIMIT=8*1024*1024;
export class RecallWorkBudget {
  raw=0; bytes=0;
  private maxRaw: number;
  private parent?:RecallWorkBudget;
  private byteCap?:number;
  constructor(maxRaw=RECALL_RAW_LIMIT,parent?:RecallWorkBudget) { this.maxRaw=maxRaw;this.parent=parent; }
  get remaining():number { return Math.min(Math.max(0,this.maxRaw-this.raw),this.parent?.remaining??Infinity); }
  get byteRemaining():number {
    const base=this.parent?.byteRemaining??Math.max(0,RECALL_TEXT_LIMIT-this.bytes);
    return this.byteCap===undefined?base:Math.min(base,Math.max(0,this.byteCap-this.bytes));
  }
  /** A budget that charges this one, and may read at most half of what is left after `keep` bytes (search.ts: add-on reads leave the final read its room). */
  forkAfterReserve(keep:number):RecallWorkBudget {
    const fork=new RecallWorkBudget(this.maxRaw,this);
    fork.byteCap=Math.max(0,Math.floor((this.byteRemaining-keep)/2));
    return fork;
  }
  /** Scans share this request's counters and byte ceiling, leaving raw work for authorization. */
  reserveCandidates(n:number):RecallWorkBudget { return new RecallWorkBudget(Math.max(0,this.remaining-n),this); }
  candidates(n: number) { if(n>this.remaining)throw new Error('MEMORY_RECALL_WORK_LIMIT');if(this.parent)this.parent.candidates(n);else noteViewCandidates(n);this.raw+=n; }
  text(n: number) { if(n>this.byteRemaining)return false;if(this.parent){if(!this.parent.text(n))return false;}else noteViewText(n);this.bytes+=n;return true; }
}
export interface ViewRef { id: string; version: number; rowid: number }
/** Deleted data never returns in recall: a view row is a snapshot, but a record deleted since, or one resting on a source that was deleted
 * (memory-revocation.ts endSource ends the source first; its records are ended by a later, budgeted step of the job), leaves every view page
 * at once, read against the live rows, the same source-state join the view-less eligibility makes (eligibility.ts CURRENT_MEMORY). */
export const LIVE_VIEW_ROW=(v: string)=>`NOT EXISTS (SELECT 1 FROM memory_records lr WHERE lr.id=${v}.record_id AND lr.version=${v}.version AND lr.state='deleted')
  AND NOT EXISTS (SELECT 1 FROM memory_evidence le JOIN memory_sources ls ON ls.id=le.source_id WHERE le.record_id=${v}.record_id AND le.record_version=${v}.version AND ls.state='deleted')`;
/** The pending statuses a recall page reads (oneindex.ts pendingScopePage). */
export const VIEW_PENDING_STATUSES=['pending','pending-archive','delete-pending'] as const;
/** A handle that is not a computed scope set: no per-thread view exists since 1.0.25, so the read is refused (fail closed). */
function refused(): never { throw new Error('MEMORY_CONTEXT_REVOKED'); }
/** `cut` (scope-set handles): set to the continuation cursor when the page stopped at the raw budget, not at the end of the set (oneindex.ts). */
export function eligibleViewPage(db: DatabaseSync,view: RecallViewHandle,cursor: string,limit: number,budget=new RecallWorkBudget(),cut?: {next?:string},activeOnly=false): ViewRef[] {
  { const held=scopeSetOf(view);if(held)return eligibleScopePage(db,held.set,cursor,limit,budget,cut,activeOnly); }
  return refused();
}
/** `cut` (scope-set handles): a page the raw budget ended sets `cut.before`; a short page is the end of the set only when it stays unset.
 * The same `cut` object passed to the next page of one walk continues it from the rows already read and charged (oneindex.ts RecentCut). */
export function recentViewPage(db: DatabaseSync,view: RecallViewHandle,before: number,limit: number,budget=new RecallWorkBudget(),cut?: RecentCut): ViewRef[] {
  { const held=scopeSetOf(view);if(held)return recentScopePage(db,held.set,before,limit,budget,cut); }
  return refused();
}
/** The LIMIT of each statement is applied to RAW receipts (before the view-membership and pip filters), and every raw receipt read is charged to the
 * budget, so a backlog of pending receipts that belong to other views costs the request its allowance, never unbounded time. A window that holds no
 * member of this view is followed by the next one; a statement's rows count as settled only up to the least key every unfinished statement has reached. */
export function pendingViewPage(db: DatabaseSync,view: RecallViewHandle,cursor: string,limit: number,budget=new RecallWorkBudget()): ViewRef[] {
  { const held=scopeSetOf(view);if(held)return pendingScopePage(db,held.set,cursor,limit,budget); }
  return refused();
}
/** The bounded walk both pending pages share (the view's and the scope set's, oneindex.ts pendingScopePage): one keyed read per status, raw rows
 * LIMITed and charged, a row counts when its `hit` is 1, and a statement's rows count as settled only up to the least key every unfinished read reached. */
export function pendingWindows(reads0: Array<(from:{id:string;version:number},n:number)=>Array<Record<string,unknown>>>,start:{id:string;version:number},limit: number,budget: RecallWorkBudget): ViewRef[] {
  const {id,version}=start;
  const binary=(a:string,b:string)=>a<b?-1:a>b?1:0,order=(a:{id:string;version:number},b:{id:string;version:number})=>binary(a.id,b.id)||a.version-b.version;
  const reads=reads0.map(run=>({run,from:{id,version},done:false}));
  const found=new Map<string,ViewRef>();
  const unfinished=()=>reads.filter(read=>!read.done).sort((a,b)=>order(a.from,b.from))[0];
  const settled=()=>{ const open=unfinished();return [...found.values()].filter(ref=>!open||order(ref,open.from)<=0).sort(order).slice(0,limit); };
  for(let open=unfinished();open;open=unfinished()) {
    if(Math.min(limit,budget.remaining)<=0)break;
    for(const read of reads) {
      // n per read: the reads of one pass never take more together than the budget holds (a shared n read 3 x n and threw WORK_LIMIT).
      const n=Math.min(limit,budget.remaining);
      if(n<=0||read.done||order(read.from,open.from)!==0)continue;
      const rows=read.run(read.from,n);budget.candidates(rows.length);
      for(const row of rows) { const ref={id:String(row.id),version:Number(row.version),rowid:Number(row.rowid)},key=JSON.stringify([ref.id,ref.version]),seen=found.get(key);
        if(Number(row.hit)===1&&(!seen||ref.rowid<seen.rowid))found.set(key,ref); }
      if(rows.length<n)read.done=true;
      if(rows.length)read.from={id:String(rows[rows.length-1].id),version:Number(rows[rows.length-1].version)};
    }
    const page=settled();if(page.length)return page;
  }
  return settled();
}
/** The payload is fetched only after its stored byte length fits the shared request allowance. */
export function viewTextReader(db: DatabaseSync,budget: RecallWorkBudget) {
  const size=db.prepare('SELECT octet_length(text) AS n FROM memory_records WHERE id=? AND version=?');
  const text=db.prepare('SELECT text FROM memory_records WHERE id=? AND version=?');
  return (ref: {id:string;version:number}): string | null => {
    const bytes=size.get(ref.id,ref.version);
    if(!bytes || !budget.text(Number(bytes.n)))return null;
    const row=text.get(ref.id,ref.version);
    return row?String(row.text):null;
  };
}
export function lexicalViewPage(db: DatabaseSync,query: string,view: RecallViewHandle,limit: number,offset=0,budget=new RecallWorkBudget(),_liveOnly=false,_historical=false) {
  { const held=scopeSetOf(view);if(held)return coldTextPage(db,held.set,query,limit,offset,budget,wordTerms); }
  return refused();
}

/** Frame pins and identity have their own aggregate drivers; unrelated history cannot hide a mandatory pin behind a global window. */
/** `cut` (scope-set handles): a frame walk the raw budget ended sets `cut.next`; the frame is whole only when it stays unset (`after` walks on;
 * `within` narrows the walk to those scopes of the set). */
export function frameViewPage(db: DatabaseSync,view: RecallViewHandle,kinds: readonly string[] | null,limit: number,budget: RecallWorkBudget,cut?: {next?:string},after='',within?: readonly string[]): Array<{id:string;version:number}> {
  { const held=scopeSetOf(view);if(held)return frameScopePage(db,held.set,kinds,limit,budget,cut,after,within); }
  return refused();
}
