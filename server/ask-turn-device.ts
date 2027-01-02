// 1.0.9 share and ask: which phone's ask started which turn, and which queued starts are still entitled to run.
//
// The asking phone is keyed by the turn's generation, never by the thread: a later batch on the same thread must not be able to
// overwrite the device a still-pending earlier turn will push its reply to. A queued start is one attempt at admission: a refusal because
// the thread is taken sends its rows back into the queue in place (steer-queue.ts), so no line is dropped and none is passed.

import { START_REQUEUE } from "./steer-queue.ts";

const MAX_TURNS = 1_000;

/** q1026-phoneprovenance (ASTRA :44634): the one send a send row's mark was made for: its thread and its queue id (a UUID minted once per
 *  send, never reused). A seq is not one: SQLite hands the seq of a deleted newest row to the next send, in any thread (send-store.ts sendHoldKey). */
export type SendOwner = { threadId: string; send: string };

export class AskTurnDevices {
  private readonly byGeneration = new Map<string, { threadId: string; deviceId?: string; app: boolean; unknown?: true; send?: string }>();

  /** Record the phone whose ask started this turn (its generation). `app`: the door named it the phone app, not a browser (q1026-askphone).
   *  `send`: a send row's mark names the send it was made for (SendOwner). */
  set(generation: string, threadId: string, deviceId: string, app = false, send?: string): void {
    if (this.byGeneration.size >= MAX_TURNS) this.forgetOldest();
    this.byGeneration.set(generation, { threadId, deviceId, app, ...(send === undefined ? {} : { send }) });
  }

  /** The entry under `key`; given an owner, only when it was made for that send: a mark left by an earlier send under a reused seq is none. */
  private entry(key: string, owner?: SendOwner) {
    const found = this.byGeneration.get(key);
    return found && (owner === undefined || (found.threadId === owner.threadId && found.send === owner.send)) ? found : undefined;
  }

  /** Taken by that turn's own end (done, failed or stopped); a second take finds nothing. */
  take(generation: string): string | undefined {
    const found = this.byGeneration.get(generation);
    this.byGeneration.delete(generation);
    return found?.deviceId;
  }

  /** Read without taking: a phone send's row (by seq) keeps its device for a start that is refused and drained again. */
  peek(key: string, owner?: SendOwner): string | undefined { return this.entry(key, owner)?.deviceId; }

  /** True when the door named the device the phone app (q1026-askphone): it is a phone even with its phone tools switched off. */
  isApp(key: string, owner?: SendOwner): boolean { return this.entry(key, owner)?.app === true; }

  /** q1026-askphone: this turn's asker cannot be known (its lines name more than one device, or one was sent before this start of the
   *  server and its device was not kept): it runs no phone tool at all. The device its done push goes to, if any, is kept. */
  unknownAsker(generation: string, threadId: string, send?: string): void {
    // a send row's mark left by another send under the same seq is replaced, never marked (q1026-phoneprovenance)
    const found = this.entry(generation, send === undefined ? undefined : { threadId, send });
    if (found) found.unknown = true;
    else {
      if (!this.byGeneration.has(generation) && this.byGeneration.size >= MAX_TURNS) this.forgetOldest();
      this.byGeneration.set(generation, { threadId, app: false, unknown: true, ...(send === undefined ? {} : { send }) });
    }
  }

  isUnknown(key: string, owner?: SendOwner): boolean { return this.entry(key, owner)?.unknown === true; }

  /** q1026-askphone (Astra r18 pass 2 High): the highest send row seq whose mark was forgotten to keep the bound. A row at or before it
   *  may have lost its device or unknown mark while this run went on, as a row from before the start of the server has. */
  private forgottenThrough = -1;
  private forgetOldest(): void {
    const key = this.byGeneration.keys().next().value!;
    this.byGeneration.delete(key);
    const seq = Number(key);
    if (Number.isSafeInteger(seq) && seq > this.forgottenThrough) this.forgottenThrough = seq;
  }
  mayHaveForgotten(key: string): boolean { const seq = Number(key); return Number.isSafeInteger(seq) && seq <= this.forgottenThrough; }

  /** A turn that never started is forgotten. */
  drop(generation: string): void { this.byGeneration.delete(generation); }

  forgetThreads(threadIds: Iterable<string>): void {
    const gone = new Set(threadIds);
    for (const [generation, entry] of this.byGeneration) if (gone.has(entry.threadId)) this.byGeneration.delete(generation);
  }
}

/** Refusals that mean the thread is taken right now: a direct run on it (thread_busy), its bot speaking in a room (room_busy), the bot at
 * its thread limit (thread_limit), or a browser, computer or folder another thread holds (resource_busy). */
export const OCCUPIED_REFUSALS: ReadonlySet<string> = new Set(["thread_busy", "room_busy", "thread_limit", "resource_busy"]);
/** Refusals that pass by themselves: engines still starting, a provider fence, a files restore, a busy database, a prepared restart, a thread fill that outlasted its deadline. */
export const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set(["memory_busy", "engine_starting", "provider_fenced", "files_restoring", "DATABASE_BUSY", "BACKUP_RESTART_PREPARED", "prepare_timeout", "spend_limit"]);

/** "wait": the line stays queued and is tried again. "fail": a refusal of its own, shown as could-not-start. A coded refusal is judged by
 * its code alone. A conflict with no code counts as busy when the thread is held at that moment, whatever its words; anything else fails. */
export function classifyStartRefusal(error: unknown, occupiedNow: boolean): "wait" | "fail" {
  const refusal = error as { code?: unknown; status?: unknown } | null | undefined;
  const code = typeof refusal?.code === "string" ? refusal.code : undefined;
  if (code !== undefined) return OCCUPIED_REFUSALS.has(code) || TRANSIENT_REFUSALS.has(code) ? "wait" : "fail";
  return refusal?.status === 409 && occupiedNow ? "wait" : "fail";
}

/** How long a queued start waits for the thread's fill (store.prepareThread) before it gives the thread back and tries again. */
export const PREPARE_DEADLINE_MS = 60_000;

/** Wait for `work`, at most `ms`. On the deadline this rejects with the coded wait refusal `prepare_timeout`; the work itself is left to
 * finish on its own (a fill is shared and idempotent) and its late result is ignored, so it can never start anything. */
function within(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("The thread is still being prepared. Trying again shortly."), { status: 409, code: "prepare_timeout" })), ms);
    work.then(() => { clearTimeout(timer); resolve(); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

export interface QueuedStartPlan {
  /** The wait startTurn would make for the thread's fill before admission, bounded here by PREPARE_DEADLINE_MS. `start` runs only after it
   * settles in time, so an attempt that timed out can never admit a turn later. */
  prepare?: () => Promise<unknown>;
  /** Builds the prompt and starts the turn; resolves once the turn is admitted. A throw while building is a failure like any other. */
  start: () => Promise<unknown>;
  /** True while a turn holds the thread (read at the refusal, to judge a conflict that carries no code). */
  occupied: () => boolean;
  /** A start that failed for a reason other than the thread being taken: the line stays, and says it could not start. */
  onFail: (error: unknown) => void;
}

/** One attempt at a drained batch. The busy check is the one startTurn makes in the same tick as admission, so there is no gap between
 * checking and taking the thread. A refusal because the thread is taken resolves START_REQUEUE (the drain puts the rows back in place and
 * tries again); any other refusal is shown once. Never rejects; the fill deadline timer is cleared when the wait ends. */
export async function runQueuedStart(plan: QueuedStartPlan): Promise<"started" | typeof START_REQUEUE | "failed"> {
  try {
    if (plan.prepare) await within(plan.prepare(), PREPARE_DEADLINE_MS);
    await plan.start();
    return "started";
  } catch (error) {
    let occupiedNow = true;
    try { occupiedNow = plan.occupied(); } catch { /* unknown: a conflict is then treated as busy */ }
    if (classifyStartRefusal(error, occupiedNow) === "wait") return START_REQUEUE;
    try { plan.onFail(error); } catch { /* the line is in the transcript either way */ }
    return "failed";
  }
}
