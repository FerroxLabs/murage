import { z } from "zod";
import type { IndexHit } from "./index.ts";
import { SCOPE_ID_MAX, SCOPE_SET_MAX } from "./scope-set.ts";

/** The helper's durable stop, as `index-stop` carries it (the controller reads `stop`; one type on both sides). */
export type IndexStopMessage = {type:"index-stop";stop:{fileId:string;seq:number;kind:string;reason?:string}};

export const chunkSchema = z.object({text:z.string().max(65536),startByte:z.number().int().nonnegative(),endByte:z.number().int().nonnegative()});
export const workSchema = z.object({id:z.string(),sourceId:z.string(),revision:z.number().int(),leaseGeneration:z.number().int(),policyRevision:z.number().int(),deletionEpoch:z.number().int(),scopeId:z.string(),stage:z.string(),kind:z.string(),speaker:z.string(),outcome:z.string(),cursor:z.number().int().nonnegative(),totalBytes:z.number().int().nonnegative(),text:z.string().max(65536)});
export type MemoryWork = z.infer<typeof workSchema>;
export const resultSchema = z.object({id:z.string(),leaseGeneration:z.number().int(),status:z.enum(["complete","partial","deferred","failed"]),nextCursor:z.number().int().nonnegative(),chunks:z.array(chunkSchema).max(1024),reason:z.string().max(160).optional()});
export type MemoryWorkResult = z.infer<typeof resultSchema>;
/** id and scopeId bounded at 512 (1.11 BOUNDED INPUT): an over-bound record goes the index reset path, never a wedge (T2(3)). */
export const indexBatchSchema=z.array(z.object({id:z.string().max(512),version:z.number().int(),scopeId:z.string().max(512),text:z.string().max(65536),deleted:z.boolean(),archived:z.boolean().optional(),rolled:z.boolean().optional(),ageKey:z.number().int().nonnegative().nullable().optional()})).max(5000);
/** Receipts one index batch carries, written by the helper as ONE index transaction (q1025-nopace, MAIN-RULING 2026-12-09T08:48:04Z: at
 * least 5,000, so the records of a batch share the word leaves they dirty; 256 a batch in groups of 16 wrote megabytes a receipt). */
export const INDEX_BATCH_RECORDS=5000;
/** A built-view handle (two uuids) or an ONEINDEX scope-set handle (oneindex.ts scopeSetHandle: "scopes:<sha256>" at the authority epoch). */
export const recallViewHandleSchema=z.union([
  z.object({viewId:z.string().uuid(),generation:z.string().uuid(),digest:z.string().length(64)}).strict(),
  z.object({viewId:z.string().regex(/^scopes:[0-9a-f]{64}$/),generation:z.string().regex(/^(0|[1-9][0-9]{0,15})$/),digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict(),
]);
export const recallReaderSchema=z.object({botId:z.string().max(512),threadId:z.string().max(512),humanPrincipal:z.object({personId:z.string().max(512),bindingId:z.string().max(512),revision:z.number().int().nonnegative()}).strict(),notOwnerAudience:z.boolean()});
/** ONEINDEX: the computed scope set behind a scope-set `view` handle, so the helper thread answers from the same set (oneindex.ts adoptScopeSet). */
const scopeSetIds = z.array(z.string().max(SCOPE_ID_MAX)).max(SCOPE_SET_MAX);
const scopeSetWireSchema=z.object({scopes:scopeSetIds,lineage:scopeSetIds,personScopes:scopeSetIds,room:z.boolean(),epoch:z.number().int()});
export const searchInputSchema=z.object({view:recallViewHandleSchema.optional(),scopeSet:scopeSetWireSchema.optional(),reader:recallReaderSchema.optional(),query:z.string().max(4096),scopeIds:z.array(z.string().max(512)).max(256),scopeCount:z.number().int().min(1).max(200000).optional(),policyRevision:z.number().int(),deletionEpoch:z.number().int(),historical:z.boolean(),cursor:z.string(),limit:z.number().int().min(1).max(20),semantic:z.boolean(),deadlineAt:z.number().optional(),profile:z.boolean().optional()});
/** One bounded part of a scope list too long for the query message itself (scope-set.ts). */
export const scopePartSchema=z.object({part:z.number().int().nonnegative(),ids:z.array(z.string().max(512)).max(256)});
export type MemorySearchInput=z.infer<typeof searchInputSchema>;
/** Candidates the helper hands back per list. The main thread checks each against what the reader may read, in order, and
 * pages on when candidates are refused, so a refused record can never crowd a readable one out (msearch review round 3). */
export const SEARCH_LIST_DEPTH=1000;
/** q1024-memsearch-fable2 (MAIN-RULING memint-6 (1)): how many scored records the helper's MEANING list may name: the most one scan can score
 * (worker-query.ts scanLimits.chunks x the 4,096-record chunk of eligibility.ts read). A list shorter than this is the whole ranked eligible set,
 * so a reader most of whose records are withheld at read (the owner's store: about 1 in 100 of the gate reader's 9,556 active records is readable)
 * is still ranked to its last readable record; at 1,000 the list ended on refused records and every answer was called cut. */
export const VECTOR_LIST_DEPTH=32_768;
/** Eligible records without a vector the helper names per search. The main process reads them until it finds one the reader
 * may read (search.ts), so this is a bound on work spent on records it may not, not a figure anyone sees. */
export const UNVECTORED_LIMIT=1024;
/** A candidate the helper ranked: [id, version] or [id, version, similarity]. */
export type RankedRef=[string,number]|[string,number,number];
/** What the helper answers a search with. Everything but `hits` is internal to the process: the main thread authorizes the
 * ranked candidate lists first and only then ranks, counts and pages, so nothing here reaches a reader as it stands. */
export interface MemorySearchResult{
  hits:IndexHit[];vectorRows:number;degradedReason?:string;coverageComplete?:boolean;
  /** Where the helper's meaning scan stopped short of the end of the eligible set (an eligible-set cursor). The helper cannot say
   * whether anything the reader may READ is left past it; the main process reads on from here until it finds out (search.ts). */
  resumeAfter?:string;
  /** Candidates in the helper's own order, before any readability check: words (best first) and meaning (most similar first). */
  lexicalRanked?:RankedRef[];vectorRanked?:RankedRef[];
  /** Eligible records that have no vector yet (at most 256), and whether there are more. Present only when meaning search ran. */
  unvectored?:Array<[string,number]>;unvectoredMore?:boolean;
  /** The embedding model the vectors above were looked up under: with `unvectoredMore`, the main process reads on past the names it was
   * given, through the eligible records, and needs to know which of them have no vector for this model (search.ts). */
  vectorModel?:string;
  /** Worker send time in monotonic milliseconds shared with the parent, before any delay reading the channel. */
  sentAtMs?:number;
  workerPeakRssBytes?:number;profile?:unknown;timings?:unknown;
}

/** Process time origins can diverge across suspend. Keep microsecond precision on the shared clock. */
export const queryClockMs=()=>Number(process.hrtime.bigint()/1000n)/1000;
export function queryReplyMs(sent:number|undefined,requested:number){
  const received=queryClockMs();
  return typeof sent==="number"&&sent>=requested&&sent<=received?sent:received;
}
