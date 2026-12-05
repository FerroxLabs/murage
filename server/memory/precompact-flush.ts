// SPDX-License-Identifier: AGPL-3.0-or-later
// PEERS pick 4, pre-compaction memory flush (1.0.24 q1024-memflush).
// Owners: the engine side (a driver telling us its chat is about to be trimmed) = the driver that calls
// requestPreCompactFlush; the memory side (what is saved, owner-only) = the flush index.ts sets at boot.
//
// Engines with a real hook today: Claude Code (SDK PreCompact hook callback, claude.ts). Codex, Fuigo and ACP
// engines do not call this yet.
//
// The engine is answered first and the flush runs on later ticks: memory never delays, stops or refuses an owner turn (MAIN-RULING
// local-memory-budget). The compacting thread's uncaptured words go first, oldest first, all of them; its errors are swallowed.

import { randomUUID } from "node:crypto";
import { BACKGROUND_BUSY_MS, database, DatabaseBusyError, isDatabaseBusy, transaction, withBusyBudget } from "../database.ts";
import { captureWork } from "./chunks.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { claimMemoryJob, isStaleMemoryPublication, publishMemoryWork } from "./jobs.ts";
import { assertMemoryAccess, type MemoryAccess } from "./policy.ts";
import { materializeRecentMemory } from "./recent.ts";

export type PreCompactEngine = "claude";
export type PreCompactFlush = (threadId: string, engine: PreCompactEngine) => void;

let flush: PreCompactFlush | null = null;

/** index.ts sets this at boot; tests set and clear it. None set: a compaction saves nothing extra. */
export function setPreCompactFlush(next: PreCompactFlush | null): void { flush = next; }

/** A driver's engine is about to compact `threadId`'s chat. It returns at once: the owner check, the memory access and every capture
 *  run on later ticks, after the engine has its answer. */
export function requestPreCompactFlush(threadId: string, engine: PreCompactEngine): void {
  const run = flush;
  if (!run) return;
  setImmediate(() => { try { run(threadId, engine); } catch { /* memory never stops a turn */ } });
}

/** Capture time one tick of the flush may spend, lock waits included, before it yields to the server. */
export const PRECOMPACT_TICK_MS = 25;

/** The most catch-up slices one flush runs after the thread is done (each is the turn's own catch-up step: two chunks or 25 ms). */
export const PRECOMPACT_FLUSH_SLICES = 64;

/** Held write locks in a row waited out on a BACKGROUND_BUSY_MS timer (never a blocking wait); past that, one try per
 *  PRECOMPACT_REVISIT_MS while the turn lives. Any captured job resets the count. */
export const PRECOMPACT_BUSY_RETRIES = 8;

/** A thread job someone else holds a live lease on is looked at again after this (a capture lease runs 30 s, jobs.ts claimOnce). */
export const PRECOMPACT_REVISIT_MS = 1000;

/** The compacting thread's open capture jobs after a job rowid, oldest first: what a compaction drops is the oldest part of the chat.
 *  The thread's sources by memory_sources_thread, each job by its unique (source, revision, stage, version) key. */
const THREAD_OPEN_CAPTURE_SQL = `SELECT j.rowid AS rid,j.id AS id,s.scope_id AS scope FROM memory_sources s
  JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision
  WHERE s.thread_id=? AND s.state='active' AND j.stage='capture' AND j.status IN ('pending','partial','deferred','leased') AND j.attempts<3 AND j.rowid>?
  ORDER BY j.rowid LIMIT 1`;

type Flush = { access: MemoryAccess; onCompleted: (jobId: string) => void; current: () => boolean; after: bigint; held: number; threadDone: boolean; slices: number; busy: number };

/** What a flush saves: every message the capture worker has not reached yet, the compacting thread's own first and oldest first, all
 *  of it (no job cap: it ends when the thread has no open capture job or the turn is gone), then the other scopes the owner's turn
 *  reads, with no quarter-hour window (the part about to be dropped is older than that in a long chat). The same capture the worker
 *  runs (claim by id, captureWork, publish, checkpoint), so it lands as ordinary owner memory.
 *  Nothing runs before the engine is answered (MAIN-RULING local-memory-budget: memory never delays an owner turn; capture reads the
 *  stored messages, not the engine's context, so what the compaction drops is still there to capture): requestPreCompactFlush defers
 *  the owner check and this call past the answer; each tick stops starting work after PRECOMPACT_TICK_MS and yields. A held write
 *  lock is waited out on a timer, and while the turn lives the drain is never given up. */
export function flushOwnerMemory(access: MemoryAccess, onCompleted: (jobId: string) => void, current: () => boolean): void {
  const f: Flush = { access, onCompleted, current, after: -1n, held: 0, threadDone: false, slices: PRECOMPACT_FLUSH_SLICES, busy: PRECOMPACT_BUSY_RETRIES };
  // already after the engine's answer (requestPreCompactFlush defers the whole flush)
  tick(f);
}

function tick(f: Flush): void { try { step(f); } catch { /* memory never stops a turn */ } }

function step(f: Flush): void {
  const start = performance.now(), left = () => Math.floor(PRECOMPACT_TICK_MS - (performance.now() - start));
  let more: boolean | "revisit" = true;
  try {
    while (more === true && f.current() && left() > 0) more = f.threadDone ? viewSlice(f, left) : threadJob(f, left);
  } catch (error) {
    if (!(error instanceof DatabaseBusyError || isDatabaseBusy(error))) return;
    if (f.current()) setTimeout(() => tick(f), f.busy-- > 0 ? BACKGROUND_BUSY_MS : PRECOMPACT_REVISIT_MS).unref?.();
    return;
  }
  if (more === "revisit" && f.current()) setTimeout(() => tick(f), PRECOMPACT_REVISIT_MS).unref?.();
  else if (more === true && f.current()) setImmediate(() => tick(f));
}

/** One open capture job of the compacting thread, oldest first, run to its end or to the time left (then taken up on the next tick).
 *  A job that backed off is taken over (retry_at reset, as a save does for the sources it cites, authority.ts); a job under someone
 *  else's live lease is passed over and the thread walked again once the walk ends. */
function threadJob(f: Flush, left: () => number): boolean | "revisit" {
  assertMemoryAccess(f.access);
  const next = database().prepare(THREAD_OPEN_CAPTURE_SQL); next.setReadBigInts(true);
  const row = withBusyBudget(Math.max(1, left()), "precompact-flush", () => next.get(f.access.threadId, f.after));
  if (!row) {
    if (f.held > 0) { f.held = 0; f.after = -1n; return "revisit"; }
    f.threadDone = true; return true;
  }
  const jobId = String(row.id);
  // a scope this turn may not read is left to the worker
  let readable = true;
  try { assertMemoryAccess(f.access, String(row.scope)); } catch { readable = false; }
  if (readable) {
    const owner = `precompact-${randomUUID()}`;
    withBusyBudget(Math.max(1, left()), "precompact-flush", () => transaction(db => db.prepare("UPDATE memory_jobs SET retry_at=0 WHERE id=? AND stage='capture' AND status IN ('pending','partial','deferred')").run(jobId)));
    while (left() > 0) {
      const work = claimMemoryJob(owner, Date.now(), undefined, { jobId, busyMs: Math.max(1, left()) });
      if (!work) { if (heldElsewhere(jobId)) f.held++; break; }
      const result = captureWork(work);
      assertMemoryAccess(f.access, work.scopeId);
      try { publishMemoryWork(work, owner, result, Date.now(), { busyMs: Math.max(1, left()) }); }
      catch (error) { if (isStaleMemoryPublication(error)) break; throw error; }
      if (result.status === "complete") {
        const checkpoint = withBusyBudget(Math.max(1, left()), "precompact-flush", () => refreshMemoryCheckpoint(jobId));
        console.error("[b34diag] "+`flush-roll job=${jobId} st=${checkpoint.status} cov=${(checkpoint.covered ?? []).join(",")}`);
        // a chunk of a larger debt ('deferred' + covered, consolidate.ts chunkResult) published its jobs too: the same hand-off as a whole roll (q1025-b34fix)
        for (const done of checkpoint.status !== "deferred" ? [jobId, ...checkpoint.covered ?? []] : checkpoint.covered ?? []) setImmediate(() => f.onCompleted(done));
        f.busy = PRECOMPACT_BUSY_RETRIES;
        break;
      }
    }
    // a job cut by the time left is taken up again on the next tick
    if (left() <= 0 && openJob(jobId)) return true;
  }
  f.after = row.rid as bigint;
  return true;
}

function openJob(jobId: string): boolean {
  return Boolean(database().prepare("SELECT 1 FROM memory_jobs WHERE id=? AND status IN ('pending','partial')").get(jobId));
}

/** Still open after a claim that took nothing (someone else's lease, also one that ran out between the two reads): walked again. */
function heldElsewhere(jobId: string): boolean {
  return Boolean(database().prepare("SELECT 1 FROM memory_jobs WHERE id=? AND stage='capture' AND status IN ('pending','partial','deferred','leased') AND attempts<3").get(jobId));
}

/** The turn's own catch-up step over every scope it reads, newest first, after the thread. False when nothing is left. */
function viewSlice(f: Flush, left: () => number): boolean {
  if (f.slices-- <= 0) return false;
  return withBusyBudget(Math.max(1, Math.min(left(), BACKGROUND_BUSY_MS)), "precompact-flush", () => materializeRecentMemory(f.access, undefined, f.onCompleted)) > 0;
}
