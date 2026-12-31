// SPDX-License-Identifier: AGPL-3.0-or-later
// A turn whose engine has the message and has handed its id back, while another writer holds the database's write lock. What Murage records of
// it then (its acceptance) needs that lock, and an acceptance that failed used to stop the engine: its answer was lost, the owner had paid for
// it. Here the acceptance waits for the lock instead, with the event loop free, and is made once, in one write that already holds it.
// - The engine is never stopped for a record. The answer itself needs the same lock, so the wait costs it nothing: it is as long as the lock.
// - What the engine sends meanwhile keeps its order: the thread's stored events wait behind the acceptance (EventBus.holdThread).
// - A Stop does not wait. The engine is told at once and nothing is accepted after it; the Stop's own records follow the lock. So it is too for
//   a turn recorded just before another writer took the lock.
import { DatabaseBusyError, isLockBusy, OWNER_BUSY_MS } from "./db-busy.ts";

/** Tries come at most this far apart, and once a minute the log says that a turn still waits. */
const LONGEST_PAUSE_MS = 400, SAID_EVERY_MS = 60_000;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export interface HandOverDeps {
  /** One write transaction with a short lock wait; the operation runs only once it holds the lock. */
  write(run: () => void): void;
  /** Holds the thread's stored events back until the returned function is called. */
  hold(threadId: string): () => void;
  /** The server is closing: nothing is waited for any more. */
  closed(): boolean;
  /** Whether a turn still runs on this thread. */
  run(threadId: string): string | undefined;
  waitingLine?(threadId: string): (() => void) | undefined;
}
interface Waiting { run?: string; stopped: boolean; interrupt: () => Promise<boolean>; closing?: Promise<boolean>; steps?: Promise<unknown> }

export class HandOvers {
  readonly #waiting = new Map<string, Waiting>();
  /** The last recorded turn of each thread. Its engine is told by that turn's own id, which is nothing to a later turn. */
  readonly #recorded = new Map<string, Waiting>();
  readonly #deps: HandOverDeps;
  constructor(deps: HandOverDeps) { this.#deps = deps; }

  /** The threads whose engine works while its acceptance waits. */
  waiting(): string[] { return [...this.#waiting.keys()]; }
  /** True while the thread's hand-over waits and no Stop has reached it. */
  running(threadId: string): boolean { return this.#waiting.get(threadId)?.stopped === false; }

  stopped(threadId: string): boolean {
    return (this.#waiting.get(threadId) ?? this.#recorded.get(threadId))?.stopped === true;
  }
  /** The threads whose engine a Stop has to tell before its own records can be written: nothing told them yet, and the write lock is held. */
  toTell(): string[] {
    return [...[...this.#waiting.keys()].filter(threadId => this.running(threadId)), ...this.#recordedOf([...this.#recorded.keys()].filter(threadId => !this.#recorded.get(threadId)!.stopped))];
  }
  /** Those of the threads whose recorded turn still runs, while the write lock is held; none otherwise. */
  #recordedOf(threadIds: readonly string[]): string[] {
    const live = threadIds.filter(threadId => this.#recorded.has(threadId) && !this.#waiting.has(threadId) && this.#deps.run(threadId) !== undefined && this.#recorded.get(threadId)?.run === this.#deps.run(threadId));
    if (!live.length || this.#deps.closed()) return [];
    try { this.#deps.write(() => {}); return []; } catch (error) { return isLockBusy(error) ? live : []; }
  }

  /** Runs `record` once, inside a write that holds the lock. What it throws is thrown here and what it wrote before that is kept, as without a
   * wait. True when a Stop took the turn meanwhile: `record` never ran. `interrupt` tells the engine to stop and resolves true once it closed. */
  async record(threadId: string, interrupt: () => Promise<boolean>, record: () => void): Promise<boolean> {
    let entry: Waiting | undefined, release: (() => void) | undefined;
    const began = Date.now(), run = this.#deps.run(threadId);
    let clearLine: (() => void) | undefined;
    let said = began;
    try {
      for (let delay = 50; ; delay = Math.min(delay * 2, LONGEST_PAUSE_MS)) {
        if (entry?.stopped) { await entry.steps; return true; }
        const failed: Array<{ error: unknown }> = [];
        let ran = false;
        try { this.#deps.write(() => { ran = true; try { record(); } catch (error) { failed.push({ error }); } }); }
        catch (error) {
          if (ran) throw failed.length ? failed[0]!.error : error;
          // no lock to wait for (a read-only or full disk, a closing server): the records meet it themselves, as they always did
          if (!isLockBusy(error) || this.#deps.closed()) { record(); return false; }
          if (!entry) {
            release = this.#deps.hold(threadId);
            this.#waiting.set(threadId, entry = { run, stopped: false, interrupt });
          }
          if (Date.now() - began >= 5_000) clearLine ??= this.#deps.waitingLine?.(threadId);
          if (Date.now() - said >= SAID_EVERY_MS) { said = Date.now(); console.error(`[turn] the acceptance on thread ${threadId} has waited ${Math.round((said - began) / 1000)} s for the write lock; its engine works on`); }
          await pause(delay);
          continue;
        }
        if (failed.length) throw failed[0]!.error;
        this.#recorded.delete(threadId);
        this.#recorded.set(threadId, { run, stopped: false, interrupt });
        if (this.#recorded.size > 1_000) this.#recorded.delete(this.#recorded.keys().next().value!);
        return false;
      }
    } finally {
      clearLine?.();
      if (entry && this.#waiting.get(threadId) === entry) this.#waiting.delete(threadId);
      // after the caller's own steps on the accepted turn
      if (release) setImmediate(release);
    }
  }

  /** Interrupt immediately. A queue hold must survive a crash before the lock clears, and must commit
   * before success. Pass the original close receipts to the steps so a second interrupt of a gone turn
   * cannot turn a confirmed Stop into an unconfirmed one. A lock held past OWNER_BUSY_MS answers busy; the
   * press is kept and its steps still run, once, when the lock is free. */
  async stop(threadIds: readonly string[], steps: (closing?: ReadonlyMap<string, Promise<boolean>>) => Promise<unknown>, stored: boolean | (() => boolean) = false): Promise<void> {
    const recorded = this.#recordedOf(threadIds);
    const found = new Map<string, Waiting>(), began = Date.now();
    for (const id of threadIds) {
      const entry = this.#waiting.get(id) ?? (recorded.includes(id) ? this.#recorded.get(id) : undefined);
      if (entry) found.set(id, entry);
    }
    if (!found.size) { await steps(); return; }
    if (typeof stored === "function") stored = stored();
    // what these engines send at their end is stored once the steps have begun, which say that it was a Stop
    const held = recorded.map(threadId => this.#deps.hold(threadId)), letGo = () => { for (const release of held.splice(0)) release(); };
    const closing = new Map<string, Promise<boolean>>();
    for (const [id, entry] of found) {
      entry.stopped = true;
      entry.closing ??= Promise.resolve().then(entry.interrupt).catch(() => false);
      closing.set(id, entry.closing);
    }
    const done = Promise.all([...found.values()].map(entry => entry.steps)).then(() => this.#whenWritable(() => { const work = steps(closing); setImmediate(letGo); return work; })).finally(letGo);
    let told = false; // whether the caller hears of a failure itself
    const settled = done.catch(error => { if (!told) console.error(`[turn] a stop's records were not written: ${error instanceof Error ? error.message : String(error)}`); });
    for (const entry of found.values()) entry.steps = settled;
    const closed = await Promise.all(closing.values());
    if (!stored && closed.every(Boolean)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { told = false; reject(new DatabaseBusyError("stop-records", Date.now() - began)); }, Math.max(0, began + OWNER_BUSY_MS - Date.now()));
    });
    told = true;
    try { await Promise.race([done, late]); } finally { clearTimeout(timer); }
  }

  async #whenWritable(steps: () => Promise<unknown>): Promise<void> {
    for (let delay = 50; ; delay = Math.min(delay * 2, LONGEST_PAUSE_MS)) {
      try { this.#deps.write(() => {}); await steps(); return; }
      catch (error) { if (!stopMetLock(error) || this.#deps.closed()) throw error; }
      await pause(delay);
    }
  }
}
/** A Stop whose write met a held lock: the lock itself, or the speech state's own word for it (tts/reply-state.ts). */
export function stopMetLock(error: unknown): boolean {
  return isLockBusy(error) || (error as { code?: unknown } | null | undefined)?.code === "durable_stop_failed";
}
