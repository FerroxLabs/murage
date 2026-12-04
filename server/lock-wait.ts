// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (designs: _small DESIGN-BUSYQUEUE-1025 rev2 section 3.1): an owner send the server already accepted is never bounced
// by a lock another writer holds. Its move to "queued" is itself a write that usually meets the same lock, so the move is OWED here, in
// memory, until it commits. A leaf module (db-busy.ts only): steer-queue.ts and the server both use it.
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_BUSY_MS, isLockBusy, setBusy } from "./db-busy.ts";

/** Foreground settlement bound for one owed write (SETTLE_LOCK_MS in database.ts): a pass blocks the loop for this long at most. */
const PASS_BUSY_MS = 50;
const FIRST_DELAY_MS = 200;
const MAX_DELAY_MS = 2_000;

const owed = new Map<string, () => void>();
const logged = new Set<string>();
let databaseFor: (() => DatabaseSync | undefined) | undefined;
let drains: Array<() => void> = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let delay = FIRST_DELAY_MS;

/** Set once at boot: the handle the owed writes run on (for the short settle bound) and the drains that start what the moves queued. */
export function setLockWaitDrains(list: Array<() => void>, database?: () => DatabaseSync | undefined): void {
  drains = list;
  databaseFor = database;
}

/** True while a move for this key ("send:<seq>", "room:<requestId>") has not committed yet. */
export function lockWaitOwes(key: string): boolean { return owed.has(key); }

/** True while any move whose key starts with `prefix` is owed (a cheap check before a caller reads rows to match keys). */
export function lockWaitOwesAny(prefix: string): boolean {
  for (const key of owed.keys()) if (key.startsWith(prefix)) return true;
  return false;
}

/** Owe `write` (a guarded thunk: it re-reads its row and writes nothing when the row moved on) and run one pass now. Never throws. */
export function waitOutLock(key: string, write: () => void): void {
  owed.set(key, write);
  pass();
}

/** 1.0.25 q1025-releasebusy (MAIN-RULING :14594, the ONE rule): work nobody awaits (a timer, a callback, a pump, a microtask) that meets
 * another writer's lock at the shared transaction helper (database.ts transaction(), release-transaction.ts) never throws the lock out of the
 * callback (that killed the server). The work runs now; a lock-busy error becomes a deferred retry of the SAME work, owed here until it commits
 * and then the drains (the room pump) run. With `undo`, the deferred work is the undo instead: it puts what the work had claimed back to its
 * pre-claim state (a request back to queued), and the drains start it again. A promise is handled the same way when it rejects. Any other
 * error throws as before (after the lock, it is logged: a lock-wait pass never throws). The work (or undo) re-reads its rows and does nothing when they moved on. */
export function deferOnLock(key: string, work: () => void | Promise<unknown>, undo?: () => void | Promise<unknown>): void {
  const owe = (error: unknown): void => {
    if (!isLockBusy(error)) throw error;
    waitOutLock(key, () => {
      try { settle((undo ?? work)(), owe); }
      catch (failure) { if (isLockBusy(failure)) throw failure; console.error(`[lock-wait] ${key} failed after the lock:`, (failure as Error)?.message ?? failure); }
    });
  };
  let result: void | Promise<unknown>;
  try { result = work(); } catch (error) { owe(error); return; }
  settle(result, owe);
}
function settle(result: void | Promise<unknown>, owe: (error: unknown) => void): void {
  // any other rejection stays unhandled, as before
  if (result && typeof result.then === "function") void result.then(undefined, owe);
}

/** A drain met the lock before it changed anything: look again later, with nothing owed. */
export function lookAgainAfterLock(): void {
  arm();
}

function arm(): void {
  if (timer) return;
  timer = setTimeout(() => { timer = undefined; pass(); }, delay);
  timer.unref?.();
  delay = Math.min(delay * 2, MAX_DELAY_MS);
}

function pass(): void {
  const db = (() => { try { return databaseFor?.(); } catch { return undefined; } })();
  let held = false;
  if (db) { try { setBusy(db, PASS_BUSY_MS); } catch { /* handle closed */ } }
  try {
    // oldest first; the first write that throws ends the pass (the lock is held, the rest would wait too)
    for (const [key, write] of owed) {
      try { write(); owed.delete(key); logged.delete(key); }
      catch (error) {
        held = true;
        // never dropped while the process lives; logged once per key
        if (!logged.has(key)) { logged.add(key); console.warn(`[lock-wait] ${key} waits for the database lock:`, (error as Error)?.message ?? error); }
        break;
      }
    }
  } finally {
    if (db) { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* handle closed */ } }
  }
  if (held || owed.size) { arm(); return; }
  if (timer) { clearTimeout(timer); timer = undefined; }
  delay = FIRST_DELAY_MS;
  // on the next turn of the loop, never inside the caller (a drain or an admission that owed the move): a drain never re-enters itself
  setImmediate(() => { for (const drain of drains) { try { drain(); } catch { /* each drain is its own; a drain that meets the lock asks to look again */ } } });
}
