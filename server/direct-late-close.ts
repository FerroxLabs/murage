// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A direct run after its terminal event (A2):
//   SETTLING --close confirmed--> RELEASED
//   SETTLING --deadline---------> RETAINED   (reportUnconfirmedDirectStop)
//   RETAINED --confirmed close--> RELEASED_LATE
// A turn that ended on its own is RETAINED silently at the deadline (the thread
// stays busy, sends queue): a slow stop route (Cloud systemd polling) outlasts
// the close deadline on a clean exit. Only the stuck timer (directEngineStuckMs)
// or an owner Stop while it is held shows the card; the late note follows only a card.
// The last edge is driven only by the engine's own confirmed close
// (ChildTeardown.onClosed through the adapter's awaitTurnClose), never by a
// timer: a child that never closes keeps the run retained.

export {
  ENGINE_CLOSED_LATE_NOTE,
  ENGINE_STOP_UNCONFIRMED_SENTENCE,
  PROVIDER_STOP_UNCONFIRMED_LINE,
  engineNotClosedSentence,
  sendRefusedNotClosedSentence,
} from "../shared/engine-close-copy.ts";

/** How long a turn that ended on its own may stay retained before the card shows. */
export const DIRECT_ENGINE_STUCK_MS = 45_000;
/** Longer than any stop route (3 s grace, SIGKILL +1 s, up to 8 s of Cloud systemd polling). */
export const DIRECT_ENGINE_STUCK_FLOOR_MS = 12_000;
/** Read at call time so an isolated fixture can shorten it, never below the floor. */
export function directEngineStuckMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.MURAGE_ENGINE_STUCK_MS);
  return Number.isFinite(value) && value > 0 ? Math.max(DIRECT_ENGINE_STUCK_FLOOR_MS, value) : DIRECT_ENGINE_STUCK_MS;
}

export interface LateCloseRelease {
  /** The exact turn's close, captured before the bounded wait began. */
  closed: Promise<void>;
  /** The retained run still owns its thread (directRuns.current). */
  owns: () => boolean;
  /** The conversation still exists. */
  threadExists: () => boolean;
  /** Writes the one activity line. */
  note: () => void;
  /** The same release a confirmed close at the deadline would have run. */
  release: () => void;
  /** FENCE-RACE-1018 r2 (E12): called once when the watch ends WITHOUT calling release (ownership lost, thread gone, a rejected
   *  close, a throwing note), so whatever waited on the release can still be decided. */
  abandon?: () => void;
}

/** RETAINED -> RELEASED_LATE. A no-op when a replacement run or a Stop already
 * took the thread, when the conversation is gone, or on a repeated callback. */
export function releaseOnLateClose(input: LateCloseRelease): void {
  let settled = false;
  let abandoned = false;
  const abandon = () => {
    if (abandoned) return;
    abandoned = true;
    try { input.abandon?.(); } catch (abandonError) { console.error("[direct-late-close] abandon", String(abandonError).slice(0, 200)); }
  };
  void input.closed.then(() => {
    if (settled) return;
    settled = true;
    if (!input.owns() || !input.threadExists()) { abandon(); return; }
    input.note();
    input.release();
  }).catch((error: unknown) => {
    console.error("[direct-late-close]", String(error instanceof Error ? error.message : error).slice(0, 200));
    settled = true;
    abandon();
  });
}
