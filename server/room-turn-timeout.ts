import type { ProviderStopResult } from "./contracts.ts";

/** A room turn's silence limit in milliseconds. Room turns are stopped for
 * silence, never for duration (0.1.61): the stall watchdog (turn-watchdog.ts)
 * runs a room turn on this limit instead of the direct turns' TURN_STALL_MS,
 * with the same exemptions (a person deciding, a wait for a slot or folder).
 * The old absolute ceiling, RoomTurnDeadline, stopped long work while it was
 * still streaming. */
export function roomTurnSilenceMs(minutes: number): number {
  return minutes * 60_000;
}

/** The least a room reply may stay quiet while one of the engine's tools is open. */
export const ROOM_OPEN_TOOL_MINUTES = 60;
const OPEN_TOOLS_TRACKED = 256;

/** One room attempt's open engine tools. A wrong count only picks between two
 * finite limits: a missed end stays on the longer one, a missed start stays on
 * the owner's. Past the cap an untracked tool could be running, so the longer
 * limit holds until the attempt ends. */
export class RoomOpenTools {
  private open = new Set<string>();
  private overflowed = false;

  started(itemId: string | undefined): void {
    const id = itemId ?? "";
    if (this.open.has(id)) return;
    if (this.open.size >= OPEN_TOOLS_TRACKED) this.overflowed = true;
    else this.open.add(id);
  }

  completed(itemId: string | undefined): void {
    this.open.delete(itemId ?? "");
  }

  limitMinutes(roomMinutes: number): number {
    return this.open.size > 0 || this.overflowed ? Math.max(roomMinutes, ROOM_OPEN_TOOL_MINUTES) : roomMinutes;
  }
}

/** Why the watchdog stopped the turn (turn-watchdog.ts WatchedTurn.stalledBy). */
export type RoomStallCause = "silence" | "heartbeat-only" | "no-first-response";

/** WINTERRY (1.0.22): the line for a turn whose engine never gave a first response. One wording for direct, room and routine turns. */
export function noFirstResponseMessage(minutes: number, tail = "the turn was stopped"): string {
  const unit = minutes === 1 ? "minute" : "minutes";
  return `error: the engine gave no first response for ${minutes} ${unit}: ${tail}`;
}

/** Completes the active room turn when its activity watchdog stalls. */
export class RoomTurnStallRegistry {
  private handlers = new Map<string, (stalledBy?: RoomStallCause) => void>();

  register(threadId: string, handler: (stalledBy?: RoomStallCause) => void): () => void {
    this.handlers.set(threadId, handler);
    return () => {
      if (this.handlers.get(threadId) === handler) this.handlers.delete(threadId);
    };
  }

  stall(threadId: string, stalledBy?: RoomStallCause): boolean {
    const handler = this.handlers.get(threadId);
    if (!handler) return false;
    this.handlers.delete(threadId);
    handler(stalledBy);
    return true;
  }
}

/** The room's stall line: the direct turns' "no activity" wording, plus the
 * close receipt a room claim still waits for (RoomPendingStop). */
export function roomTurnStallMessage(minutes: number, tail = "stopping; waiting for the engine to confirm close"): string {
  const unit = minutes === 1 ? "minute" : "minutes";
  return `error: no activity for ${minutes} ${unit}: ${tail}`;
}
/** One stopped room claim. Re-observe a bounded close receipt, never re-kill
 * or turn an elapsed deadline into permission to release the owner. */
export class RoomPendingStop {
  turnId: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cancelled = false;
  private request: Promise<void> | undefined;
  private requestSettled = false;
  private retrying: Promise<void> | undefined;
  private deps: {
    current: () => boolean;
    /** The engine already sent this exact turn's end, maybe before this stop existed. */
    ended?: (turnId: string) => boolean;
    observe?: (turnId: string) => Promise<ProviderStopResult>;
    closed: (turnId: string) => void;
  };

  constructor(deps: RoomPendingStop["deps"]) { this.deps = deps; }

  stop(turnId: string, interrupt: () => Promise<void | ProviderStopResult>): Promise<void> {
    if (this.request || this.cancelled) return this.request ?? Promise.resolve();
    this.turnId = turnId;
    this.request = (async () => {
      let result: void | ProviderStopResult = undefined;
      // an end sent before this request existed counts as terminal() does; from here on terminal() sees it
      const ended = !this.deps.observe && this.deps.ended?.(turnId) === true;
      try { result = await (ended ? { closeConfirmed: true as const } : interrupt()); } catch { /* Still owned; observe closure. */ }
      this.requestSettled = true;
      if (!this.accept(result)) this.schedule();
    })();
    return this.request;
  }

  /** An owner's repeat Stop after the request settled unconfirmed: ask the
   * engine again and feed that receipt through the same close handling, so a
   * confirmed retry releases the claim exactly like a confirmed first
   * interrupt. Stops arriving while it is in flight share it; the scheduled
   * observer keeps watching if it is still unconfirmed. */
  retry(interrupt: () => Promise<void | ProviderStopResult>): Promise<void> {
    if (this.cancelled || !this.request || !this.requestSettled) return this.request ?? Promise.resolve();
    if (this.retrying) return this.retrying;
    const retrying = (async () => {
      let result: void | ProviderStopResult = undefined;
      try { result = await interrupt(); } catch { /* Still owned; the observer continues. */ }
      this.accept(result);
    })();
    this.retrying = retrying;
    void retrying.then(() => { if (this.retrying === retrying) this.retrying = undefined; });
    return retrying;
  }

  /** The stopped turn's own terminal event (turn.completed or
   * session.exited). For an engine with no teardown receipt (Claude, Codex,
   * Box: `observe` absent) this is the close receipt, as it is for a direct
   * turn (index.ts settleDirect); without it a stopped room stayed busy until
   * the app restarted. An engine that does give a receipt waits for it. */
  terminal(turnId: string): void {
    if (this.cancelled || this.deps.observe || !this.request || this.turnId !== turnId) return;
    this.accept({ closeConfirmed: true });
  }

  cancel(): void {
    this.cancelled = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private accept(result: void | ProviderStopResult): boolean {
    if (this.cancelled) return true;
    if (!this.deps.current()) { this.cancel(); return true; }
    if (result?.closeConfirmed === true && this.turnId) {
      this.cancel();
      this.deps.closed(this.turnId);
      return true;
    }
    return false;
  }

  private schedule(): void {
    if (this.cancelled || !this.turnId || !this.deps.observe) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.accept(undefined)) return;
      void this.deps.observe!(this.turnId!).then(
        result => { if (!this.accept(result)) this.schedule(); },
        () => { if (!this.accept(undefined)) this.schedule(); },
      );
    }, 1_000);
    this.timer.unref?.();
  }
}
