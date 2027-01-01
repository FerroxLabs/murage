import type { DatabaseSync } from "node:sqlite";
import { database, transaction } from "../database.ts";
import { isDatabaseBusy, isLockBusy, isLowDisk } from "../db-busy.ts";
import { onRollback } from "../tx-scope.ts";
import { readIndexState, writeIndexState } from "../transcript-backfill.ts";
import { captureSource } from "./capture.ts";
import { bumpOpenTurnsBoot, openTurnsStep } from "./open-turns.ts";

/** The turns still working in one thread (bound: the thread). Served by the open-turns table's thread index; it never reads the sources. */
export const OPEN_TURNS_OF_THREAD_SQL = "SELECT source_id AS id,turn_id FROM memory_open_turns WHERE thread_id=?";
export type MemoryTurnOutcome = "working" | "completed" | "failed" | "cancelled" | "interrupted" | "setup-failed";
export function recordMemorySettlement(threadId: string, turnId: string, outcome: MemoryTurnOutcome, options: { onlyTurn?: boolean; deferOnFull?: boolean } = {}) {
  const own: Settlement = { threadId, turnId, outcome, onlyTurn: options.onlyTurn === true };
  unsettled.push(own);
  settleQueued(own, options.deferOnFull);
}
/** Settlements not yet written, oldest first. Most callers are catch, timer and stop paths: a write lock another connection holds (a routine runner,
 * a second process) must never throw out of them (an unhandled rejection ends the server, q1025-settlecrash) and must never lose the settlement. A
 * locked write keeps its place and is tried again; a newer settlement joins behind it, so a late "working" never overwrites a later outcome. */
type Settlement = { threadId: string; turnId: string; outcome: MemoryTurnOutcome; onlyTurn: boolean };
const unsettled: Settlement[] = [];
const SETTLE_RETRY_MS = 1_000;
let settleRetry: ReturnType<typeof setTimeout> | null = null;
const retrySoon = () => { settleRetry ??= setTimeout(() => { settleRetry = null; settleQueued(null); }, SETTLE_RETRY_MS); settleRetry.unref?.(); };
/** Writes the queue in order, each settlement in its own transaction. A lock, or for a queued settlement any refusal that passes (the disk floor,
 * a deferred background write), stops the drain with that settlement and every newer one kept for the retry; except for watchdogs that must finish the interrupt, the caller's own is thrown for the
 * disk floor, as before. Any other error belongs to
 * the one settlement that met it: it is dropped (thrown when it is the caller's own, as before; logged for a queued one), the rest go on. */
function settleQueued(own: Settlement | null, deferOnFull = false): void {
  while (unsettled.length) {
    const settlement = unsettled[0];
    try {
      transaction(db => {
        // a queued settlement an enclosing transaction rolls back goes back to the front for the retry; the caller's own rolls back with it
        // (its own failed write rolls back too, while it is still at the front: nothing to put back)
        if (settlement !== own) onRollback(() => { if (!unsettled.includes(settlement)) unsettled.unshift(settlement); retrySoon(); });
        writeSettlement(db, settlement);
      });
      unsettled.shift();
    } catch (error) {
      if (isLockBusy(error) || (deferOnFull && isLowDisk(error)) || (settlement !== own && (isDatabaseBusy(error) || isLowDisk(error)))) { retrySoon(); return; }
      unsettled.shift();
      if (settlement === own) throw error;
      console.error("[memory] settlement failed", error);
    }
  }
}
function writeSettlement(db: DatabaseSync, { threadId, turnId, outcome, onlyTurn }: Settlement): void {
  if (outcome !== "working" && !onlyTurn) {
    // The turns still working in this thread are read from the open-turns table (memory schema v9), which holds only the turns in
    // flight: a settlement never reads the thread's history of sources (memory_open_turns is kept by triggers on memory_sources).
    for (const row of db.prepare(OPEN_TURNS_OF_THREAD_SQL).all(threadId)) {
      captureSource(db,{id:String(row.id),threadId,turnId:String(row.turn_id),kind:"turn",speaker:"harness",outcome,text:`Turn ${outcome}.`});
    }
  }
  captureSource(db,{id:`turn:${threadId}:${turnId}`,threadId,turnId,kind:"turn",speaker:"harness",outcome,text:`Turn ${outcome}.`});
}
/** Settles one turn a stopped process left working (open-turns.ts calls this inside its slice's transaction). */
export function interruptOpenTurn(db: DatabaseSync, turn: { id: string; threadId: string; turnId: string }): void {
  captureSource(db,{id:turn.id,threadId:turn.threadId,turnId:turn.turnId,kind:"turn",speaker:"harness",outcome:"interrupted",text:"Turn interrupted by process restart."});
}
/** Counts a start and settles every turn the previous starts left working, to the end, in one call (tests, and a tool that has no server to
 * listen: the server itself does the same work in short slices after it listens, startOpenTurnsReconcile). */
export function reconcileInterruptedMemoryTurns() {
  const db = database();
  bumpOpenTurnsBoot(db);
  while (!openTurnsStep(db, interruptOpenTurn).ready);
}

/** The highest rowid of memory_sources now. A turn that was working when the process ended has a row at or below it; a turn of this process has a
 * row above it. Taken before the server listens (a seek), so the sweep below can run after it without ever touching a live turn. */
export function interruptedTurnsHighWater(): number {
  return transaction(db => Number(db.prepare("SELECT COALESCE(MAX(rowid),0) AS n FROM memory_sources").get()?.n ?? 0));
}
/** One slice of reconcileInterruptedMemoryTurns: the "working" turn rows between two rowids. Returns the rowid reached. */
export function reconcileInterruptedMemoryTurnsSlice(after: number, high: number, rows = 20_000): number {
  const upper = Math.min(high, after + rows);
  if (upper <= after) return high;
  transaction(db => {
    for (const row of db.prepare("SELECT id,thread_id,turn_id FROM memory_sources WHERE rowid>? AND rowid<=? AND kind='turn' AND outcome='working'").all(after, upper)) {
      captureSource(db,{id:String(row.id),threadId:String(row.thread_id),turnId:String(row.turn_id),kind:"turn",speaker:"harness",outcome:"interrupted",text:"Turn interrupted by process restart."});
    }
  });
  return upper;
}
/** reconcileInterruptedMemoryTurns in slices with the loop handed back between them: a heavy history has millions of source rows and no index on
 * turn rows, so the one statement held the start 20 s. Resumes nothing (it is idempotent): a stopped process simply does it again next start. */
export async function reconcileInterruptedMemoryTurnsInBackground(high: number, options: { rows?: number; pause?: () => Promise<void>; stillOpen?: () => boolean; from?: number } = {}): Promise<void> {
  const pause = options.pause ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  // Only the rows written since the last start finished this sweep: the place it reached is kept, and an ordinary start reads the few turn rows
  // of the last session, never the history. (A file whose rowids moved below the kept place, a rewrite of the file, starts again from the first row.)
  const from = options.from ?? interruptedTurnsThrough(high);
  for (let at = from; at < high && (options.stillOpen?.() ?? true);) {
    at = reconcileInterruptedMemoryTurnsSlice(at, high, options.rows);
    keepInterruptedTurnsThrough(at);
    await pause();
  }
  if (options.stillOpen?.() ?? true) keepInterruptedTurnsThrough(high);
}
const INTERRUPTED_TURNS_MARK = "interrupted_turns_through";
/** The rowid of memory_sources the last sweep reached (0 when none); a mark above the newest row means the rows were renumbered, so it is ignored. */
export function interruptedTurnsThrough(high: number): number {
  try {
    const state = readIndexState(database(), INTERRUPTED_TURNS_MARK);
    return state.done === 1 && state.cursor <= high ? state.cursor : 0;
  } catch { return 0; }
}
function keepInterruptedTurnsThrough(rowid: number): void {
  try { transaction(db => writeIndexState(db, INTERRUPTED_TURNS_MARK, { done: 1, cursor: rowid, skipped: 0 })); } catch { /* the sweep is idempotent: a mark that was not kept just repeats it */ }
}
