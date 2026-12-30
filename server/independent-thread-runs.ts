import { randomUUID } from "node:crypto";
import { overlaps, sameOwner, TurnResources, type TurnOwner } from "./turn-resources.ts";
import type { TaskResourceWait } from "./store.ts";

export const MAX_CONCURRENT_BOT_THREADS = 3;

/** The deadline a caller may still pass to `acquire`. Since 1.0.4 (SL-L L3)
 * the server's turn waits pass none: a waiter waits until it is granted,
 * stopped, replaced or the process ends, with its place in line shown. */
export const RESOURCE_WAIT_TIMEOUT_MS = 60 * 60_000;
/** SL-L L3: after this long in line a turn writes one "still waiting" line
 * (never repeated; the live chip carries the position). The same hour as the
 * inactivity watchdog that interrupts a stalled holder (60 minutes since 1.0.12); the notice is
 * one line and the wait itself is not on that clock. */
export const RESOURCE_STILL_WAITING_MS = 60 * 60_000;
/** What is left of the "still waiting" hour for a wait that began at `firstWaitAt` (at least 1 ms, so the notice still fires). */
export function stillWaitingRemainingMs(firstWaitAt: number | undefined, now: number): number {
  return firstWaitAt === undefined ? RESOURCE_STILL_WAITING_MS : Math.max(1, RESOURCE_STILL_WAITING_MS - (now - firstWaitAt));
}
/** SL-L L2: claim-to-release history per resource kind, kept in memory only. */
const ESTIMATE_ALPHA = 0.3;
const ESTIMATE_MIN_SAMPLES = 3;
/** BROWSERQ-1020: the longest hold that counts as a typical turn, and the longest wait ever put in minutes. A longer hold is a
 * stalled, slept or retained turn (the inactivity watchdog's hour), so it is never measured; a longer estimate is never shown. */
export const ESTIMATE_MAX_MS = 60 * 60_000;
/** While any turn waits, the line is looked at again this often (MAIN ruling): a holder that cannot be told gone is asked again, and
 * shown minutes count down with the holder and go away once it is past a typical hold. */
export const WAIT_RECHECK_MS = 30_000;

/** A wait that hit a caller's deadline. Distinct from a wait that resolved
 * false: nobody stopped this turn and it was never refused. No server turn
 * passes a deadline since 1.0.4 (SL-L L3); the class stays for callers that do. */
export class ResourceWaitTimeout extends Error {
  // Plain fields, assigned in the body: the server runs under Node's
  // type-stripping loader, which rejects TypeScript parameter properties.
  readonly resources: readonly string[];
  readonly waitedMs: number;
  constructor(resources: readonly string[], waitedMs: number) {
    super(`waited ${Math.round(waitedMs / 1000)}s for another thread to release this browser, computer or working folder`);
    this.name = "ResourceWaitTimeout";
    this.resources = resources;
    this.waitedMs = waitedMs;
  }
}

/** A rebuild whose refused turn no longer holds its thread (a Stop, a cancel or a release reached it first): nothing of it was started. */
export class DirectRebuildCancelled extends Error {
  constructor() { super("direct rebuild stopped before admission"); }
}

export type DirectThreadRun<T> = Readonly<TurnOwner & {
  botId: string;
  snapshot: T;
  /** "rebuilding": a turn refused over memory, proven unwritten, keeps its thread while it waits to be rebuilt (holdForRebuild): the
   * thread reads as working, a cancel stops it as any run, and the rebuilt turn takes the run over at its admission (admit takeOver). */
  phase: "setup" | "dispatching" | "running" | "stopping" | "settling" | "rebuilding";
  providerTurnId?: string;
  isolated: boolean;
  senderSubject?: string;
}>;
/** Who a waiting turn is waiting for: a holder of an overlapping claim, or an
 * earlier waiter whose overlapping set is served first. */
export type ResourceBlocker = Readonly<{ resource: string; owner: TurnOwner; queued: boolean }>;
/** Told whenever the blockers or the waiter's place in line change. `position`
 * is 1 + the distinct earlier waiters whose set overlaps this one's; the
 * estimate is present only once every blocking kind has 3 measured holds and
 * the run holding it is live and not yet past a typical hold (BROWSERQ-1020);
 * it is told again, lower or absent, as that holder's time runs. */
export type ResourceWaitListener = (blockers: readonly ResourceBlocker[], position: number, estimateMs?: number) => void;
/** One notice after `afterMs` in line, never repeated. */
export type ResourceLongWait = Readonly<{ afterMs: number; notify: () => void }>;
type ResourceWaiter = {
  owner: TurnOwner;
  resources: readonly string[];
  resolve: (granted: boolean | "yielded") => void;
  onWait?: ResourceWaitListener;
  yields?: (blockers: readonly ResourceBlocker[]) => boolean;
  shown?: string;
};

/** Optional resources a caller may elect to omit rather than queue for.
 * Ordinary browser owner waits do not use this policy: BrowserTurnExecution
 * fences and drains the waiting driver, then releases its execution claims
 * so siblings can acquire the browser instead of running without it. */
export type ResourceYield = Readonly<{ resources: ReadonlySet<string>; holderYields: (holder: TurnOwner) => boolean }>;

function yieldsTo(policy: ResourceYield, blockers: readonly ResourceBlocker[]): boolean {
  return blockers.length > 0 && blockers.every(blocker =>
    !blocker.queued && policy.resources.has(blocker.resource) && policy.holderYields(blocker.owner));
}

/** A run's detached routing snapshot survives UI selection changes. Cancelling
 * retires dispatch authority immediately; resource and capacity leases remain
 * until the caller confirms provider teardown/final screen settlement. */
export class IndependentThreadRuns<T> {
  private readonly changeListeners = new Set<() => void>();
  /** Resource releases and run retirement wake short-lived execution waits.
   * Subscribers must unsubscribe when settled; they never reserve resources. */
  subscribeChanges(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }
  private changed(): void { for (const listener of [...this.changeListeners]) listener(); }
  private readonly runs = new Map<string, DirectThreadRun<T>>();
  private readonly resources = new TurnResources();
  private readonly releaseWatches = new Map<string, Set<() => void>>();
  /** FIFO. A waiter never holds a claim, so waiting cannot deadlock. */
  private readonly waiters: ResourceWaiter[] = [];
  private pumping = false;
  private pumpAgain = false;
  /** One timer while any turn waits (WAIT_RECHECK_MS); never keeps the process alive. */
  private estimateTimer: ReturnType<typeof setTimeout> | undefined;
  /** Generations admitted past the three-thread limit that do not yet hold a
   * thread slot, and the FIFO of those waiting for one. */
  private readonly slotless = new Set<string>();
  private readonly slotWaiters: { owner: TurnOwner; botId: string; resolve: (granted: boolean) => void }[] = [];
  /** SL-L L2: when each held resource was claimed, by generation. */
  private readonly claimedAt = new Map<string, Map<string, number>>();
  /** SL-L L2: EWMA of claim-to-release durations per resource kind (the key's prefix). */
  private readonly holdHistory = new Map<string, { samples: number; ewma: number }>();
  /** The one run per bot holding the owner's reserved slot above the limit. */
  private readonly ownerReserved = new Set<string>();
  /** Owner sends waiting for a slot: served ahead of automation. */
  private readonly ownerWaiting = new Set<string>();
  /** Every run admitted as the owner's own send, until it is released (owner-first.ts counts them). */
  private readonly ownerSends = new Set<string>();

  /** `queueForSlot` (queued automation only): at the limit, admit without a
   * thread slot instead of refusing; the caller must `awaitSlot` before any
   * setup. A direct send counts every admitted run, so it never overtakes a
   * queued one. */
  admit(botId: string, threadId: string, snapshot: T, resources: readonly string[] = [], options: { queueForSlot?: boolean; ownerFirst?: boolean; senderSubject?: string; isolated?: boolean; takeOver?: string } = {}): DirectThreadRun<T> {
    // A rebuild takes over the run its refused turn kept (holdForRebuild) in this one call: the thread is never free in between, so
    // nothing is told it was released. Only that generation, still rebuilding, can be taken over.
    let takenOver: string | undefined;
    if (options.takeOver !== undefined) {
      const held = this.runs.get(threadId);
      if (!held || held.generation !== options.takeOver || held.phase !== "rebuilding") throw new DirectRebuildCancelled();
      options = { ...options, senderSubject: held.senderSubject, isolated: held.isolated };
      takenOver = held.botId;
      // Takeover can reach freed() on failure, but never wakes the replaced generation's watch.
      this.releaseWatches.delete(held.generation);
      this.drop(held);
    }
    try {
      const run = this.admitFree(botId, threadId, snapshot, resources, options);
      // what the dropped run held may admit a waiter the new run does not compete with
      if (takenOver !== undefined) this.pump();
      return run;
    } catch (error) {
      // the takeover did not happen: the thread is free now, as after any release
      if (takenOver !== undefined) this.freed(threadId, takenOver, options.takeOver!);
      throw error;
    }
  }

  private admitFree(botId: string, threadId: string, snapshot: T, resources: readonly string[], options: { queueForSlot?: boolean; ownerFirst?: boolean; senderSubject?: string; isolated?: boolean }): DirectThreadRun<T> {
    if (this.runs.has(threadId)) throw conflict("thread_busy", "This thread is already running or stopping.");
    const running = this.forBot(botId);
    let needsSlot = running.length >= MAX_CONCURRENT_BOT_THREADS;
    // Owner first (SPEC-P 7.2 step 8 [AMB-6]): the owner's own send is never
    // refused at the limit. It takes one reserved slot above it; with that
    // taken it waits for a slot ahead of every queued automation run.
    let reserved = false;
    if (needsSlot && options.ownerFirst && !running.some(run => this.ownerReserved.has(run.generation))) {
      needsSlot = false;
      reserved = true;
    }
    if (needsSlot && !options.queueForSlot && !options.ownerFirst) {
      throw conflict("thread_limit", "This bot is already running three threads. Wait for one to finish.");
    }
    const copied = structuredClone(snapshot);
    const owner = { threadId, generation: randomUUID() };
    if (!this.resources.claimAll(resources, owner)) throw conflict("resource_busy", "Another thread is using this browser, computer or working folder.");
    const run: DirectThreadRun<T> = Object.freeze({ ...owner, botId, snapshot: copied, senderSubject: options.senderSubject, isolated: options.isolated === true, phase: "setup" });
    this.runs.set(threadId, run);
    this.stamp(owner);
    if (needsSlot) this.slotless.add(owner.generation);
    if (reserved) this.ownerReserved.add(owner.generation);
    if (needsSlot && options.ownerFirst) this.ownerWaiting.add(owner.generation);
    if (options.ownerFirst) this.ownerSends.add(owner.generation);
    return run;
  }

  /** Resolves true once this run holds a thread slot (at once when it was
   * admitted with one), false when it is stopped, released or replaced first.
   * `onWait` fires once, synchronously, only when the run has to wait. */
  awaitSlot(owner: TurnOwner, onWait?: () => void): Promise<boolean> {
    if (!this.claimable(owner)) return Promise.resolve(false);
    if (!this.slotless.has(owner.generation)) return Promise.resolve(true);
    const botId = this.runs.get(owner.threadId)!.botId;
    return new Promise<boolean>((resolve) => {
      const waiter = { owner, botId, resolve };
      if (this.ownerWaiting.has(owner.generation)) {
        // ahead of every automation run, behind earlier owner sends
        const firstAutomation = this.slotWaiters.findIndex(entry => !this.ownerWaiting.has(entry.owner.generation));
        if (firstAutomation < 0) this.slotWaiters.push(waiter); else this.slotWaiters.splice(firstAutomation, 0, waiter);
      } else this.slotWaiters.push(waiter);
      onWait?.();
      this.pump();
    });
  }

  get(threadId: string): DirectThreadRun<T> | undefined { return this.runs.get(threadId); }
  /** Any run at all, in any phase (setup through settling). */
  any(): boolean { return this.runs.size > 0; }
  forBot(botId: string): readonly DirectThreadRun<T>[] { return [...this.runs.values()].filter(run => run.botId === botId); }
  current(owner: TurnOwner): boolean { return this.runs.get(owner.threadId)?.generation === owner.generation; }

  claim(owner: TurnOwner, resources: readonly string[]): boolean {
    // A run that already holds claims (and so is past admission) may extend
    // them with free resources: queued waiters never displace a holder. A run
    // holding nothing stays behind earlier waiters for overlapping resources.
    const holding = this.resources.heldBy(owner).length > 0;
    const claimed = this.claimable(owner) && (holding || !this.queuedAhead(resources, owner).length) && this.resources.claimAll(resources, owner);
    if (claimed) this.stamp(owner);
    return claimed;
  }

  /** Claim `resources` together with everything this generation already
   * holds, waiting for other threads instead of refusing. Before waiting the
   * turn releases every claim it holds (never wait while holding), then
   * re-claims the whole union atomically when a release lets it in. Resolves
   * false when the run is cancelled, released or replaced while waiting. */
  acquire(
    owner: TurnOwner,
    resources: readonly string[],
    onWait?: ResourceWaitListener,
    timeoutMs?: number,
    yieldPolicy?: ResourceYield,
    longWait?: ResourceLongWait,
  ): Promise<boolean | "yielded"> {
    if (!this.claimable(owner)) return Promise.resolve(false);
    const wanted = [...new Set([...this.resources.heldBy(owner), ...resources])];
    if (this.claim(owner, wanted)) return Promise.resolve(true);
    // "yielded": go on without the yieldable resources. Decided before any
    // release, so a turn that does not wait keeps everything it held.
    if (yieldPolicy && yieldsTo(yieldPolicy, this.blockersFor(wanted, owner, this.waiters.length))) return Promise.resolve("yielded");
    this.resources.release(owner);
    // Handed back to wait, not released: no hold is measured for the estimate.
    this.claimedAt.delete(owner.generation);
    return new Promise<boolean | "yielded">((resolve, reject) => {
      const waiter: ResourceWaiter = { owner, resources: wanted, resolve, onWait,
        ...(yieldPolicy ? { yields: (blockers: readonly ResourceBlocker[]) => yieldsTo(yieldPolicy, blockers) } : {}) };
      if (longWait && longWait.afterMs > 0) {
        const timer = setTimeout(() => {
          if (this.waiters.includes(waiter)) longWait.notify();
        }, longWait.afterMs);
        timer.unref?.();
        const settle = waiter.resolve;
        waiter.resolve = (granted) => { clearTimeout(timer); settle(granted); };
      }
      if (timeoutMs !== undefined && timeoutMs > 0) {
        const timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index === -1) return;
          // Leave the QUEUE, not just the promise. A bare Promise.race would
          // abandon the caller while this waiter stayed queued: the next
          // release would hand it the resources, and it would then hold a
          // browser, computer or working folder on behalf of a turn that has
          // already failed, with nobody left to release it.
          this.waiters.splice(index, 1);
          // This waiter may have been the one holding later waiters back.
          this.pump();
          reject(new ResourceWaitTimeout(wanted, timeoutMs));
        }, timeoutMs);
        // A pending wait must never keep the process alive on its own.
        timer.unref?.();
        const settle = waiter.resolve;
        waiter.resolve = (granted) => { clearTimeout(timer); settle(granted); };
      }
      this.waiters.push(waiter);
      // Our own release may already admit an earlier waiter, and with it this one.
      this.pump();
    });
  }

  /** Hand back part of this generation's claims mid-turn, and let whoever was
   * queued behind them in. Silently ignored once the generation is gone: a
   * late release must never disturb the run that replaced it. */
  releaseResources(owner: TurnOwner, resources: readonly string[]): string[] {
    if (!this.current(owner)) return [];
    const released = this.resources.releaseSome(owner, resources);
    const stamps = this.claimedAt.get(owner.generation);
    for (const resource of released) stamps?.delete(resource);
    if (released.length) this.pump();
    return released;
  }

  /** What this generation holds right now. A turn that yields while queued
   * has already released these (it never waits holding), so its caller
   * re-acquires them without the yielded resources. */
  heldBy(owner: TurnOwner): string[] { return this.current(owner) ? this.resources.heldBy(owner) : []; }

  /** Re-examine every waiter: a holder may have become one worth not waiting
   * behind (it started waiting for the person) without releasing anything. */
  recheck(routineBotId?: string): void {
    // An approval changes the owner's wait message even when the same routine still holds the screen.
    if (routineBotId) for (const waiter of this.waiters) {
      if (this.ownerSends.has(waiter.owner.generation) && this.get(waiter.owner.threadId)?.botId === routineBotId) waiter.shown = undefined;
    }
    if (this.waiters.length) this.pump();
  }

  /** Whether this generation is waiting for a shared resource. */
  waiting(owner: TurnOwner): boolean { return this.waiters.some(waiter => sameOwner(waiter.owner, owner)); }
  owns(owner: TurnOwner, resource: string): boolean { return this.current(owner) && this.resources.owns(resource, owner); }
  /** Monotonic count of the times `resource` passed to a new holder (any thread, any generation). */
  takenCount(resource: string): number { return this.resources.takenCount(resource); }

  dispatch(owner: TurnOwner): boolean {
    const run = this.runs.get(owner.threadId);
    if (!run || !this.current(owner) || run.phase !== "setup") return false;
    this.runs.set(owner.threadId, Object.freeze({ ...run, phase: "dispatching" }));
    return true;
  }

  accepted(owner: TurnOwner, providerTurnId: string): boolean {
    const run = this.runs.get(owner.threadId);
    // A synchronous completion may already have moved to settling or removed
    // this generation before sendTurn returns. Never reactivate it here.
    if (!run || !this.current(owner) || run.phase !== "dispatching") return false;
    this.runs.set(owner.threadId, Object.freeze({ ...run, phase: "running", providerTurnId }));
    return true;
  }

  /** The refused turn keeps its thread while it waits to be rebuilt: false once a Stop reached it (stopping) or it is not the thread's run.
   * Its provider turn id is cleared: that turn is over, and its redelivered terminal event must never settle the held run. */
  holdForRebuild(owner: TurnOwner): boolean {
    const run = this.runs.get(owner.threadId);
    if (!run || !this.current(owner) || run.phase === "stopping" || run.phase === "rebuilding") return false;
    const { providerTurnId: _ended, ...held } = run;
    this.runs.set(owner.threadId, Object.freeze({ ...held, phase: "rebuilding" }));
    // not claimable now: a wait of its own ends
    this.pump();
    return true;
  }

  /** The generation still holds its thread for its rebuild (no Stop, cancel or release reached it). */
  rebuilding(owner: TurnOwner): boolean {
    return this.current(owner) && this.runs.get(owner.threadId)?.phase === "rebuilding";
  }

  /** End setup waits even if the Stop's writes fail. Leave the phase for normal cancellation and its close receipt. */
  stopWaiting(owner: TurnOwner): void {
    if (this.runs.get(owner.threadId)?.phase !== "setup") return;
    for (const queue of [this.slotWaiters, this.waiters]) {
      const index = queue.findIndex(waiter => sameOwner(waiter.owner, owner));
      if (index < 0) continue;
      queue.splice(index, 1)[0].resolve(false);
      this.pump();
      return;
    }
  }

  cancel(owner: TurnOwner): boolean {
    const run = this.runs.get(owner.threadId);
    if (!run || !this.current(owner)) return false;
    this.runs.set(owner.threadId, Object.freeze({ ...run, phase: "stopping" }));
    this.fireReleaseWatches(owner.generation);
    this.pump();
    return true;
  }

  settling(owner: TurnOwner): boolean {
    const run = this.runs.get(owner.threadId);
    if (!run || !this.current(owner)) return false;
    // A stopped run's terminal event does not revive it: it stays "stopping"
    // (dispatch authority retired) until its provider teardown is confirmed. A held rebuild has no provider turn to settle.
    if (run.phase === "rebuilding") return false;
    if (run.phase !== "stopping") this.runs.set(owner.threadId, Object.freeze({ ...run, phase: "settling" }));
    this.changed();
    return true;
  }

  /** Told the conversation whose run was just released, and its bot (the shared queue wakes the teams waiting on that conversation, and on the bot's slot). */
  onReleased?: (threadId: string, botId: string | undefined, generation: string) => void;

  /** Watch this generation's first release or cancellation, independently of onReleased.
   * A stopped or retired generation cannot register again; takeover only removes its watches. */
  watch(owner: TurnOwner, cb: () => void): () => void {
    if (!this.current(owner) || this.runs.get(owner.threadId)?.phase === "stopping") return () => {};
    let watches = this.releaseWatches.get(owner.generation);
    if (!watches) { watches = new Set(); this.releaseWatches.set(owner.generation, watches); }
    const listener = () => cb();
    watches.add(listener);
    return () => {
      watches.delete(listener);
      if (!watches.size && this.releaseWatches.get(owner.generation) === watches) this.releaseWatches.delete(owner.generation);
    };
  }

  private fireReleaseWatches(generation: string): void {
    const watches = this.releaseWatches.get(generation);
    this.releaseWatches.delete(generation);
    if (!watches) return;
    // Delete before invoking: a callback can synchronously cancel or release again.
    for (const listener of watches) {
      watches.delete(listener);
      try { listener(); } catch { /* a listener never keeps a run from being released */ }
    }
  }

  /** Only after teardown/final capture is confirmed. Late cleanup is harmless. */
  release(owner: TurnOwner): boolean {
    if (!this.current(owner)) return false;
    const botId = this.runs.get(owner.threadId)?.botId;
    this.drop(owner);
    this.freed(owner.threadId, botId, owner.generation);
    return true;
  }

  /** Removes the generation and everything it holds, telling nobody (release and a rebuild's takeover). */
  private drop(owner: TurnOwner): void {
    this.resources.release(owner);
    this.measureHolds(owner);
    this.runs.delete(owner.threadId);
    this.slotless.delete(owner.generation);
    this.ownerReserved.delete(owner.generation);
    this.ownerWaiting.delete(owner.generation);
    this.ownerSends.delete(owner.generation);
  }

  private freed(threadId: string, botId: string | undefined, generation: string): void {
    try { this.onReleased?.(threadId, botId, generation); } catch { /* a listener never keeps a run from being released */ }
    this.fireReleaseWatches(generation);
    this.pump();
  }

  /** Owner sends still preparing, sending or streaming (not stopping or settling). */
  ownerRunCount(): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (this.ownerSends.has(run.generation) && run.phase !== "stopping" && run.phase !== "settling") count++;
    }
    return count;
  }

  /** Record when each resource this generation now holds was first claimed. */
  private stamp(owner: TurnOwner): void {
    const held = this.resources.heldBy(owner);
    if (!held.length) return;
    let stamps = this.claimedAt.get(owner.generation);
    if (!stamps) { stamps = new Map(); this.claimedAt.set(owner.generation, stamps); }
    const now = Date.now();
    for (const resource of held) if (!stamps.has(resource)) stamps.set(resource, now);
  }

  /** On release: one claim-to-release sample per held resource, by kind. */
  private measureHolds(owner: TurnOwner): void {
    const stamps = this.claimedAt.get(owner.generation);
    this.claimedAt.delete(owner.generation);
    if (!stamps) return;
    const now = Date.now();
    for (const [resource, at] of stamps) {
      const kind = resourceKindKey(resource);
      const held = Math.max(0, now - at);
      // Not a typical turn (a stall, a slept machine, a run retained after an unconfirmed stop): one such hold must never set the figure.
      if (held > ESTIMATE_MAX_MS) continue;
      const history = this.holdHistory.get(kind);
      this.holdHistory.set(kind, history
        ? { samples: history.samples + 1, ewma: ESTIMATE_ALPHA * held + (1 - ESTIMATE_ALPHA) * history.ewma }
        : { samples: 1, ewma: held });
    }
  }

  /** For the slowest blocking kind: what is left of a typical hold for the run holding it now, plus one typical hold per earlier
   * waiter. Absent (an honest blank, never a guess) until each blocking kind has enough measured holds, when a holder's progress
   * says nothing (holderRemaining), and when the total is over ESTIMATE_MAX_MS. */
  private estimate(blockers: readonly ResourceBlocker[], position: number): number | undefined {
    if (!blockers.length) return undefined;
    const now = Date.now();
    const typical = new Map<string, number>();
    const holderLeft = new Map<string, number>();
    for (const blocker of blockers) {
      const kind = resourceKindKey(blocker.resource);
      const history = this.holdHistory.get(kind);
      if (!history || history.samples < ESTIMATE_MIN_SAMPLES) return undefined;
      typical.set(kind, history.ewma);
      if (blocker.queued) continue;
      const left = this.holderRemaining(blocker, history.ewma, now);
      if (left === undefined) return undefined;
      holderLeft.set(kind, Math.max(holderLeft.get(kind) ?? 0, left));
    }
    let slowest = 0;
    // nobody holds a kind only an earlier waiter wants: that waiter's whole hold is still to come
    for (const [kind, ewma] of typical) slowest = Math.max(slowest, (position - 1) * ewma + (holderLeft.get(kind) ?? ewma));
    return slowest > ESTIMATE_MAX_MS ? undefined : Math.round(slowest);
  }

  /** What is left of a typical hold for the run holding `blocker.resource`. Undefined when that run can no longer work (stopping,
   * settling, rebuilding), when its claim was never stamped, or when it is already past a typical hold: none of those is progress. */
  private holderRemaining(blocker: ResourceBlocker, typical: number, now: number): number | undefined {
    if (!this.claimable(blocker.owner)) return undefined;
    let since: number | undefined;
    for (const [held, at] of this.claimedAt.get(blocker.owner.generation) ?? []) {
      if (overlaps(held, blocker.resource)) since = since === undefined ? at : Math.min(since, at);
    }
    if (since === undefined) return undefined;
    const left = typical - (now - since);
    return left > 0 ? left : undefined;
  }

  /** Keeps one timer while any turn waits, and none otherwise. */
  private armEstimateRefresh(): void {
    if (!this.waiters.length) {
      if (this.estimateTimer !== undefined) { clearTimeout(this.estimateTimer); this.estimateTimer = undefined; }
      return;
    }
    if (this.estimateTimer !== undefined) return;
    this.estimateTimer = setTimeout(() => { this.estimateTimer = undefined; this.pump(); }, WAIT_RECHECK_MS);
    this.estimateTimer.unref?.();
  }

  /** 1 + the DISTINCT earlier waiters (by owner) whose set overlaps this one's. */
  private placeInLine(index: number): number {
    const waiter = this.waiters[index];
    const ahead = new Set<string>();
    for (let earlier = 0; earlier < index; earlier++) {
      const candidate = this.waiters[earlier];
      if (sameOwner(candidate.owner, waiter.owner)) continue;
      if (candidate.resources.some(key => waiter.resources.some(resource => overlaps(key, resource)))) {
        ahead.add(`${candidate.owner.threadId}\0${candidate.owner.generation}`);
      }
    }
    return 1 + ahead.size;
  }

  private claimable(owner: TurnOwner): boolean {
    const run = this.runs.get(owner.threadId);
    return Boolean(run && this.current(owner) && run.phase !== "stopping" && run.phase !== "settling" && run.phase !== "rebuilding");
  }

  blockersFor(resources: readonly string[], owner: TurnOwner, before = this.waiters.length): ResourceBlocker[] {
    return [
      ...this.resources.conflicts(resources, owner).map(blocker => ({ ...blocker, queued: false })),
      ...this.queuedAhead(resources, owner, before),
    ];
  }

  private queuedAhead(resources: readonly string[], owner: TurnOwner, before = this.waiters.length): ResourceBlocker[] {
    const blocked: ResourceBlocker[] = [];
    for (const resource of resources) {
      const waiter = this.waiters.slice(0, before).find(candidate => !sameOwner(candidate.owner, owner) && candidate.resources.some(key => overlaps(key, resource)));
      if (waiter) blocked.push({ resource, owner: waiter.owner, queued: true });
    }
    return blocked;
  }

  /** Runs on every release/cancel: event-driven, never polled. Serves waiters
   * in arrival order; a later waiter is skipped while an earlier waiter with
   * an overlapping set is still blocked, so nobody starves. */
  private pump(): void {
    // A wait callback may synchronously cancel or release another run; that
    // nested pump is folded into another pass instead of re-entering the loop.
    if (this.pumping) { this.pumpAgain = true; return; }
    this.pumping = true;
    try {
      do { this.pumpAgain = false; this.pumpOnce(); } while (this.pumpAgain);
    } finally { this.pumping = false; }
    this.armEstimateRefresh();
    this.changed();
  }

  private pumpOnce(): void {
    for (let index = 0; index < this.slotWaiters.length;) {
      const waiter = this.slotWaiters[index];
      if (!this.claimable(waiter.owner)) {
        this.slotWaiters.splice(index, 1);waiter.resolve(false);continue;
      }
      // the owner's reserved slot sits above the limit and frees none of it
      const holding = this.forBot(waiter.botId).filter(run => !this.slotless.has(run.generation) && !this.ownerReserved.has(run.generation)).length;
      if (holding < MAX_CONCURRENT_BOT_THREADS) {
        this.slotless.delete(waiter.owner.generation);
        this.ownerWaiting.delete(waiter.owner.generation);
        this.slotWaiters.splice(index, 1);waiter.resolve(true);continue;
      }
      index++;
    }
    for (let index = 0; index < this.waiters.length;) {
      const waiter = this.waiters[index];
      if (!this.claimable(waiter.owner)) {
        this.waiters.splice(index, 1);waiter.resolve(false);continue;
      }
      const ahead = this.queuedAhead(waiter.resources, waiter.owner, index);
      if (!ahead.length && this.resources.claimAll(waiter.resources, waiter.owner)) {
        this.stamp(waiter.owner);
        this.waiters.splice(index, 1);waiter.resolve(true);continue;
      }
      const blockers = this.blockersFor(waiter.resources, waiter.owner, index);
      if (waiter.yields?.(blockers)) {
        this.waiters.splice(index, 1);waiter.resolve("yielded");continue;
      }
      const position = this.placeInLine(index);
      const estimate = this.estimate(blockers, position);
      // Also when only the place in line moved (an earlier waiter left), or the minutes did (the holder's time ran).
      const shown = `${blockers.map(blocker => `${blocker.resource}\0${blocker.owner.threadId}\0${blocker.owner.generation}`).join("\n")}\n#${position}\n~${estimate === undefined ? "" : Math.round(estimate / 60_000)}`;
      if (waiter.shown !== shown) { waiter.shown = shown; waiter.onWait?.(blockers, position, estimate); }
      index++;
    }
  }
}

/** The kind a hold is measured under: the resource key's prefix ("workspace", "computer", "browser", "screen"). */
function resourceKindKey(resource: string): string {
  const colon = resource.indexOf(":");
  return colon > 0 ? resource.slice(0, colon) : resource;
}

const STILL_WAITING_USE: Record<TaskResourceWait["resource"], string> = {
  "working-folder": "the working folder",
  computer: "the computer",
  browser: "the browser profile",
  shared: "the computer, browser or working folder",
  "thread-slot": "a free thread",
};

/** SL-L L3: the one activity line a turn writes after an hour in line. */
export function stillWaitingLine(wait: TaskResourceWait): string {
  const use = STILL_WAITING_USE[wait.resource] ?? STILL_WAITING_USE.shared;
  const title = typeof wait.holderTitle === "string" ? wait.holderTitle.trim() : "";
  return title ? `Still waiting for '${title}' to finish using ${use}` : `Still waiting for another thread to finish using ${use}`;
}

function conflict(code: string, message: string) { return Object.assign(new Error(message), { status: 409, code }); }

/** Old clients may omit a target only while there is exactly one direct task.
 * Always validate supplied targets; never redirect an explicit wrong target. */
export function requireDirectThreadTarget(taskIds: readonly string[] | { length: number; sole: string | undefined; has(id: string): boolean }, requested: unknown): string {
  if (requested === undefined) {
    if (taskIds.length !== 1) throw conflict("thread_required", "Choose a thread explicitly. Update this client to use independent threads.");
    return Array.isArray(taskIds) ? taskIds[0] : (taskIds as {sole:string}).sole;
  }
  if (typeof requested !== "string" || !/^[\w-]+$/.test(requested)) throw Object.assign(new Error("threadId must be a task id"), { status: 400 });
  if (!(Array.isArray(taskIds) ? taskIds.includes(requested) : (taskIds as {has(id:string):boolean}).has(requested))) throw Object.assign(new Error("No such thread for this bot."), { status: 404 });
  return requested;
}
