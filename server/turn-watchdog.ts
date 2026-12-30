import { isLowDisk } from "./db-busy.ts";

// Stall watchdog for admitted turns.
//
// ask_bot has a short inline wait budget. The main 1:1 path once had no
// guard at all: a wedged CLI
// (hung network call, dead MCP child,
// a provider that stops streaming without exiting) left its bot busy
// forever — composer locked, screen poller running — until an interrupt or
// an app restart. This watchdog watches ACTIVITY, not duration: a turn may
// legitimately run for an hour while events keep flowing, but a turn whose
// thread has emitted nothing at all for `stallMs` is wedged. Turns parked
// on a human approval are exempt — waiting on a person is not a stall.
//
// Room turns use the same rule (0.1.61): they used to carry an absolute
// ceiling, five minutes by default, that stopped long work while it was
// still streaming. A room turn now passes its own silence limit (the
// owner's rooms.turnTimeoutMinutes) as `stallMs` when it is dispatched.
//
// Armed at ADMISSION, not dispatch (upstream #1682, hand port): a turn can
// wedge in setup (a hung box or VM mount, a browser that never registers,
// memory that never builds) before any provider event exists. Two rules keep
// that from stopping real work:
//   - a turn WAITING for something is not stalled: a thread slot, another
//     thread's computer, browser or working folder, handoff capacity, or a
//     person (waitingOn / setWaitingOnHuman). The clock restarts when the
//     wait ends.
//   - setup is latched: until the turn is dispatched, silence is measured
//     against the longer setup ceiling, so slow provider or integration setup
//     is not mistaken for a stall, while a setup that never returns still is.
//
// Heartbeats are capped (1.0.7, after upstream #3328): Claude Code sends a
// tool_progress tick every 30 s while a tool or sub-agent runs, and those
// ticks count as activity so a long build is not taken for a stall. A tool
// that hangs (a command waiting on a lock, a sub-agent in a loop) ticks for
// as long as it hangs, so on heartbeats alone the silence limit never fires.
// `heartbeatOnlyMs` bounds that: a running turn whose only sign of life for
// that long is heartbeats is stopped as stalled. Any real engine event (text,
// reasoning, a tool starting or finishing) restarts that clock too.
//
// Sleep is not silence (1.0.10 C3): `slept` reports the sleep the server
// counted (sleep-clock.ts). Every clock read here first moves every watched
// turn's stamps later by the sleep counted since the previous read, so time
// the computer slept never counts as a quiet turn, and a stamp set after a
// wake is never shifted by that sleep again.

/** Why a turn is waiting rather than working. */
export type StallWaitReason =
  | "thread-slot"
  | "coordination-slot"
  | "capacity"
  | "computer"
  | "browser"
  | "working-folder"
  | "shared"
  | "room-turn"
  /** Murage is asking the owner about, or rendering, an image for this turn
   * (server/image-operations.ts); the render has its own ceiling. */
  | "image-render";

export interface WatchedTurn {
  threadId: string;
  botId: string;
  startedAt: number;
  lastEventAt: number;
  waitingOnHuman: boolean;
  /** The cards open on this turn right now, by request id. Two cards can be
   * open at once, so the first answer must not restart the clock under the
   * second, and a resolve for a card this turn never opened (a routine-held
   * card, stale cleanup after an interrupt) must not release a real one. */
  openRequests: Set<string>;
  /** This turn's own silence limit once running (a room turn's setting);
   * the watchdog's stallMs when absent. */
  stallMs?: number;
  /** "setup" from admission until dispatch; "running" after. */
  phase: "setup" | "running";
  /** The turn's own claim; lets a finished setup settle only its own watch. */
  generation?: string;
  /** The last sign of life that was not a heartbeat (`touch` with
   * `heartbeat: true`). Equal to lastEventAt until a heartbeat lands. */
  lastWorkAt: number;
  /** Set on the turn handed to onStall: "silence" when nothing arrived for
   * the silence limit, "heartbeat-only" when only heartbeats arrived for
   * heartbeatOnlyMs. */
  stalledBy?: "silence" | "heartbeat-only" | "no-first-response";
  /** WINTERRY (1.0.22): this turn's first-response limit, when it has one (a routine run: nobody is watching it). The longest it
   * may run after dispatch with nothing from its engine but lifecycle events (no output, no tool, no card). Never longer than
   * the turn's silence limit. An engine that takes the turn and then never answers is stopped after this long, with its own
   * named cause, instead of sitting out the whole silence limit. Setup, waits and an open card are not on this clock. */
  firstResponseMs?: number;
  /** When the first-response clock started (dispatch, or the end of a wait); undefined once the engine has shown output or work. */
  awaitingFirstSince?: number;
  /** The heartbeat-only state was logged once for this turn. */
  heartbeatNoted?: boolean;
  /** The engine's id for this turn once known (room replies and direct
   * turns bind it). A completion naming another turn on the thread then
   * leaves this watch, its open cards and its waits in place. */
  providerTurnId?: string;
}

export interface TurnWatchdogOptions {
  stallMs: number;
  /** Silence allowed before dispatch. Never shorter than stallMs. */
  setupStallMs?: number;
  /** The longest a running turn stays alive on heartbeats alone. Never
   * shorter than the turn's own silence limit; absent, heartbeats count as
   * activity without a cap. */
  heartbeatOnlyMs?: number;
  /** Total sleep the server has counted (sleep-clock.ts); absent, none. */
  slept?: () => number;
  checkMs: number;
  /** Called once per stalled turn, after the entry is removed. */
  onStall: (turn: WatchedTurn) => void;
  now?: () => number;
}

const STALLED_GENERATIONS_KEPT = 256;

export class TurnWatchdog {
  private turns = new Map<string, WatchedTurn>();
  private turnWaits = new Map<WatchedTurn, Map<symbol, StallWaitReason>>();
  private stalledGenerations = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private opts: TurnWatchdogOptions;
  /** The sleep already shifted into the stamps. */
  private sleptShifted = 0;
  /** The clock at the last read. */
  private lastRead: number | undefined;

  // a plain field assignment, not a parameter property — the server runs
  // under Node's type-stripping, which cannot transform the latter
  constructor(opts: TurnWatchdogOptions) {
    this.opts = opts;
  }

  /** Every stamp and every judgement reads the clock here, after any sleep
   * counted since was shifted into the stamps already set. */
  private now(): number {
    this.shiftForSleep();
    const at = this.opts.now?.() ?? Date.now();
    // A clock set back would leave the stamps in the future, and the silence until then uncounted: they go back with it.
    if (this.lastRead !== undefined && at < this.lastRead) this.shiftStamps(at - this.lastRead);
    this.lastRead = at;
    return at;
  }

  /** Move every watched turn's stamps later by the sleep counted since the
   * last read (C3): time the computer slept is not time the turn was quiet. */
  private shiftForSleep(): void {
    const slept = this.opts.slept?.() ?? 0;
    const delta = slept - this.sleptShifted;
    if (!(delta > 0)) return;
    this.sleptShifted = slept;
    this.shiftStamps(delta);
  }

  private shiftStamps(delta: number): void {
    for (const turn of this.turns.values()) {
      turn.lastEventAt += delta;
      turn.lastWorkAt += delta;
      if (turn.awaitingFirstSince !== undefined) turn.awaitingFirstSince += delta;
    }
  }

  private owned(threadId: string, generation?: string): WatchedTurn | undefined {
    const turn = this.turns.get(threadId);
    if (!turn) return undefined;
    if (generation !== undefined && turn.generation !== undefined && turn.generation !== generation) return undefined;
    return turn;
  }

  private forget(turn: WatchedTurn): void {
    this.turns.delete(turn.threadId);
    this.turnWaits.delete(turn);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.opts.checkMs);
    // never hold the process open just to watch for stalls
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.turns.clear();
    this.turnWaits.clear();
  }

  /** A turn was admitted (`setup: true`) or dispatched on this thread. */
  watch(threadId: string, botId: string, opts: { generation?: string; setup?: boolean; stallMs?: number; firstResponseMs?: number } = {}): void {
    const previous = this.turns.get(threadId);
    if (previous) this.turnWaits.delete(previous);
    const at = this.now();
    this.turns.set(threadId, {
      threadId,
      botId,
      startedAt: at,
      lastEventAt: at,
      lastWorkAt: at,
      waitingOnHuman: false,
      openRequests: new Set(),
      phase: opts.setup ? "setup" : "running",
      ...(opts.setup ? {} : { awaitingFirstSince: at }),
      ...(opts.firstResponseMs !== undefined ? { firstResponseMs: opts.firstResponseMs } : {}),
      ...(opts.generation !== undefined ? { generation: opts.generation } : {}),
      ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    });
  }

  /** The admitted turn reached its provider: setup is over, the clock
   * restarts at the running ceiling (`stallMs` when the turn has its own
   * silence limit). If something cleared the watch in between, it is
   * re-armed, unless this very turn already stalled. */
  dispatched(threadId: string, botId: string, generation?: string, opts: { stallMs?: number; firstResponseMs?: number } = {}): void {
    const turn = this.owned(threadId, generation);
    if (turn && (generation === undefined || turn.generation === generation || turn.generation === undefined)) {
      turn.phase = "running";
      turn.lastEventAt = turn.lastWorkAt = turn.awaitingFirstSince = this.now();
      if (opts.stallMs !== undefined) turn.stallMs = opts.stallMs;
      if (opts.firstResponseMs !== undefined) turn.firstResponseMs = opts.firstResponseMs;
      return;
    }
    if (generation !== undefined && this.stalledGenerations.has(generation)) return;
    if (this.turns.has(threadId)) return; // a newer turn owns the thread
    this.watch(threadId, botId, { generation, stallMs: opts.stallMs, firstResponseMs: opts.firstResponseMs });
  }

  /** The turn is waiting for a resource, not working. Returns the release;
   * releasing twice, or after the turn was replaced, does nothing. */
  waitingOn(threadId: string, reason: StallWaitReason, generation?: string): () => void {
    const turn = this.owned(threadId, generation);
    if (!turn) return () => {};
    const key = Symbol(reason);
    let waits = this.turnWaits.get(turn);
    if (!waits) this.turnWaits.set(turn, (waits = new Map()));
    waits.set(key, reason);
    return () => {
      const current = this.turnWaits.get(turn);
      if (!current?.delete(key)) return;
      if (this.turns.get(turn.threadId) !== turn) return;
      turn.lastEventAt = turn.lastWorkAt = this.now();
      if (turn.awaitingFirstSince !== undefined) turn.awaitingFirstSince = turn.lastEventAt; // the wait was not the engine's silence
    };
  }

  /** What the turn on this thread is waiting for right now (tests, logs). */
  waits(threadId: string): StallWaitReason[] {
    const turn = this.turns.get(threadId);
    return turn ? [...(this.turnWaits.get(turn)?.values() ?? [])] : [];
  }

  /** Any provider event for the thread proves the turn is alive. A
   * heartbeat (an engine's "a tool is still running" tick) keeps it alive for
   * at most heartbeatOnlyMs past the last real event. Alive is not answered:
   * the first-response clock ends only at `firstResponse` (WINTERRY). */
  touch(threadId: string, opts: { heartbeat?: boolean } = {}): void {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    turn.lastEventAt = this.now();
    if (!opts.heartbeat) {
      turn.lastWorkAt = turn.lastEventAt;
      turn.heartbeatNoted = false;
    }
  }

  /** WINTERRY: the engine of the running turn on this thread produced output or work (text, reasoning, a tool, a subtask): its
   * first response. The engine or its turn merely starting, a retry, usage or a diagnostic is not one. Setup is not counted. */
  firstResponse(threadId: string): void {
    const turn = this.turns.get(threadId);
    if (turn?.phase === "running") turn.awaitingFirstSince = undefined;
  }

  /** WINTERRY (MAIN-RULING WINTERRY-1022 (b)): the engine announced a retry after this many ms (a rate limit's backoff). That wait is
   * known, not the engine's silence: the first-response clock stops for it and then runs on. The silence limit still bounds the turn.
   * Only the watch's own turn is paused: the retry must name the generation that dispatched it (and its provider turn, once bound); a
   * late retry from a stopped turn, or one nobody can place, leaves the clock running (fail-closed). */
  pauseFirstResponse(threadId: string, waitMs: number, providerTurnId?: string, generation?: string): void {
    const turn = this.turns.get(threadId);
    if (!turn || generation === undefined || (turn.generation !== undefined && turn.generation !== generation)) return;
    if (turn.providerTurnId && providerTurnId && providerTurnId !== turn.providerTurnId) return;
    if (turn.phase === "running" && turn.awaitingFirstSince !== undefined && Number.isFinite(waitMs) && waitMs > 0) turn.awaitingFirstSince += waitMs;
  }

  /** WINTERRY: give this claim's dispatched turn a first-response limit (a routine run). The number alone: no clock moves. */
  setFirstResponseLimit(threadId: string, generation: string | undefined, firstResponseMs: number): void {
    const turn = this.owned(threadId, generation);
    if (turn) turn.firstResponseMs = firstResponseMs;
  }

  /** Change this turn's own silence limit while it runs (a room turn with a
   * tool open). The number alone: no clock moves, so a late event can never
   * buy a turn time through this, and another turn's watch is left alone. */
  setRunningLimit(threadId: string, generation: string, stallMs: number): void {
    const turn = this.owned(threadId, generation);
    if (turn) turn.stallMs = stallMs;
  }

  /** The silence a running turn on this thread is allowed (its own limit,
   * else the default). A tool whose work emits no engine events, such as a
   * long computer_exec, measures its own quiet against this. */
  silenceLimitMs(threadId: string): number {
    return this.turns.get(threadId)?.stallMs ?? this.opts.stallMs;
  }

  /** request.opened → true (a human is deciding; not a stall however long
   * they take); request.resolved → false (the clock restarts once no card
   * is left open). Keyed by the card's request id; a caller without one
   * shares a single anonymous key. */
  setWaitingOnHuman(threadId: string, waiting: boolean, requestId = "", generation?: string): void {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    // A generation-owned wait (approval attention) touches only its own turn's watch, and a repeated release is inert: it
    // neither removes a successor's same-id request nor restarts a successor's clock.
    if (generation !== undefined && turn.generation !== undefined && turn.generation !== generation) return;
    if (generation !== undefined && !waiting && !turn.openRequests.has(requestId)) return;
    if (waiting) { turn.openRequests.add(requestId); if (turn.phase === "running") turn.awaitingFirstSince = undefined; } // a card is the engine's response
    else turn.openRequests.delete(requestId);
    turn.waitingOnHuman = turn.openRequests.size > 0;
    turn.lastEventAt = turn.lastWorkAt = this.now();
  }

  /** The turn settled normally — stop watching it. With a generation, only
   * that turn's own watch is cleared. */
  settle(threadId: string, generation?: string): void {
    const turn = this.owned(threadId, generation);
    if (turn) this.forget(turn);
  }

  /** Names the engine turn this watch belongs to (only the claim's own). */
  bindProviderTurn(threadId: string, generation: string, providerTurnId: string): void {
    const turn = this.turns.get(threadId);
    if (turn?.generation === generation) turn.providerTurnId = providerTurnId;
  }

  /** An engine turn completed on this thread. `generation` is the claim that
   * dispatched that engine turn, when known. The watch is left in place when
   * the completion is not its own turn's:
   *   - it is still in setup (no engine turn of its own exists yet);
   *   - it is bound and the completion names another engine turn;
   *   - the completion's turn was sent by another claim (a stopped turn's
   *     late close landing after the next turn started, before that turn's
   *     engine id was known).
   * Otherwise it settles, including a completion that names no turn on a
   * running watch. */
  settleCompleted(threadId: string, providerTurnId?: string, generation?: string): void {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    if (turn.phase === "setup") return;
    if (turn.providerTurnId && providerTurnId && providerTurnId !== turn.providerTurnId) return;
    if (generation !== undefined && turn.generation !== undefined && generation !== turn.generation) return;
    this.forget(turn);
  }

  /** A turn left setup without dispatching: clear its watch, and only if it
   * is still that turn's setup watch. */
  settleSetup(threadId: string, generation: string): void {
    const turn = this.turns.get(threadId);
    if (turn?.phase === "setup" && turn.generation === generation) this.forget(turn);
  }

  watching(threadId: string): boolean {
    return this.turns.has(threadId);
  }

  /** A card is open for a person on the watched turn (false when the turn is not watched). */
  waitingOnHuman(threadId: string): boolean {
    return this.turns.get(threadId)?.waitingOnHuman === true;
  }

  /** Visible for tests; the interval calls this. */
  sweep(): void {
    const at = this.now();
    const setupStallMs = Math.max(this.opts.stallMs, this.opts.setupStallMs ?? this.opts.stallMs);
    for (const turn of [...this.turns.values()]) {
      if (turn.waitingOnHuman) continue;
      if (this.turnWaits.get(turn)?.size) continue;
      const running = turn.stallMs ?? this.opts.stallMs;
      const ceiling = turn.phase === "setup" ? Math.max(running, setupStallMs) : running;
      const heartbeatCap = turn.phase === "running" && this.opts.heartbeatOnlyMs !== undefined
        ? Math.max(running, this.opts.heartbeatOnlyMs)
        : undefined;
      const silent = at - turn.lastEventAt >= ceiling;
      const heartbeatOnly = heartbeatCap !== undefined && at - turn.lastWorkAt >= heartbeatCap;
      // WINTERRY: a dispatched turn with its own first-response limit whose engine has shown no output or work yet.
      const noFirstResponse = !silent && turn.phase === "running" && turn.awaitingFirstSince !== undefined && turn.firstResponseMs !== undefined
        && at - turn.awaitingFirstSince >= Math.min(running, turn.firstResponseMs);
      if (!silent && !heartbeatOnly && !noFirstResponse) {
        if (turn.phase === "running" && !turn.heartbeatNoted && at - turn.lastWorkAt >= running) {
          turn.heartbeatNoted = true;
          console.info(`[watchdog] thread ${turn.threadId}: alive on tool heartbeats alone for ${Math.round((at - turn.lastWorkAt) / 60_000)} min`);
        }
        continue;
      }
      turn.stalledBy = silent ? "silence" : noFirstResponse ? "no-first-response" : "heartbeat-only";
      this.forget(turn);
      if (turn.generation !== undefined) {
        this.stalledGenerations.add(turn.generation);
        if (this.stalledGenerations.size > STALLED_GENERATIONS_KEPT) {
          this.stalledGenerations.delete(this.stalledGenerations.values().next().value!);
        }
      }
      try { this.opts.onStall(turn); }
      catch (error) { stallWriteFailed(error); }
    }
  }
}

export function stallWriteFailed(error: unknown): void {
  if (!isLowDisk(error)) throw error;
  console.warn("[watchdog] the disk is full");
}
