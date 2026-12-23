// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-12 (a new Cloud home's first message met a short Flux outage and showed the busy card): one calm automatic resend of
// the kept message, before the card. MAIN ruling 2026-12-13 (binding): anything uncertain shows the card exactly as before.
// The host (index.ts) owns the side effects: the calm row, the timer, the snapshot reads and the resend through the Send again
// path. This file holds the decision, the cancellation token and the pending resends. A resend goes out only when ALL hold:
//   (a) money: the refusal reported zero usage AND zero charge (missing, partial or unknown counts as not zero)
//   (b) allow-list: HTTP 503 from Fuigo, no other status, never a match on words
//   (c) the snapshot taken at the refusal (conversation, branch, engine and model, permissions, folder) is unchanged at send time
//   (d) one token: a Stop, a new message or an edit cancels it, also during the resend's admission (checked after its last wait)
//   (e) Flux's explicit wait (retry_after, resets_in_seconds) is waited exactly; over FLUX_RETRY_AFTER_MAX_MS the card shows.
//       The classifier's synthetic 2 s (shared/flux-busyloop.ts serverError) is not a wait Flux sent.
//   once per kept message: the resent turn is marked (LimitTurn.busyResent) and never resends, nor fails over (limitOutcome).

import type { GatewayBusyReason, LimitTurn } from "./limit-continuation.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { isTerminal } from "../shared/flux-busyloop.ts";
import { randomUUID } from "node:crypto";
/** Opus M1, ruling 02:27Z: this server process. A "trying again" row is stamped with it; a row from an earlier process (a crash or
 *  restart lost its timer, nothing re-arms it) is served as the card from the first read on (transcript-page.ts), before any write. */
export const BUSY_RESEND_RUN = randomUUID();
/** What the refusal's turn.completed reported about money (contracts.ts turn.completed). */
export interface RefusalMoney { usage?: { input?: unknown; output?: unknown; cachedInput?: unknown; usageAccounting?: { inputComplete: boolean; cacheComplete: boolean } } | null; charge?: number | null; chargePartial?: boolean; cost?: number | null }

/** (a) Zero usage AND zero charge, both reported. Anything missing, partial or not a number is not zero. */
export function refusalCostNothing(money: RefusalMoney): boolean {
  const usage = money.usage;
  if (!usage || usage.input !== 0 || usage.output !== 0 || (usage.cachedInput !== undefined && usage.cachedInput !== 0)) return false;
  if (usage.usageAccounting && (!usage.usageAccounting.inputComplete || !usage.usageAccounting.cacheComplete)) return false;
  if (money.charge !== 0 || money.chargePartial === true) return false;
  return money.cost === undefined || money.cost === null || money.cost === 0;
}

/** (a), (b) and once: may this refusal be resent at all? */
export function busyResendAllowed(turn: LimitTurn, reason: GatewayBusyReason, event: Extract<RuntimeEvent, { type: "turn.completed" }>): boolean {
  if (reason !== "busy" || turn.busyResent || turn.routine || !turn.ownerDirect || turn.driverKind !== "fuigoAgent") return false;
  if (turn.activity || turn.textActivity || turn.multipleErrors || turn.contraryUsage || isTerminal(turn.fluxDecision)) return false;
  return event.ok === false && event.fuigoBusy?.status === 503 && turn.errorEventId === event.fuigoBusy.errorEventId && refusalCostNothing(event);
}

export function busyResendWaitMs(due: { dueAtMs: number; monotonicDueMs: number }, now = Date.now(), monotonicNow = performance.now()): number {
  return Math.max(0, Math.ceil(due.dueAtMs - now), Math.ceil(due.monotonicDueMs - monotonicNow));
}

/** (d) The one cancellation token of a pending resend. `sent` once the resend passed its last check: a later cancel is no cancel. */
export class BusyResendToken {
  state: "pending" | "cancelled" | "sent" = "pending";
  why?: string;
  cancel(why: string): boolean { if (this.state !== "pending") return false; this.state = "cancelled"; this.why = why; return true; }
  commit(): boolean { if (this.state !== "pending") return false; this.state = "sent"; return true; }
}

/** One pending resend per conversation, from the refusal until its admission ends (fired or not). */
export class BusyResends<T extends { token: BusyResendToken }> {
  private readonly pending = new Map<string, { timer?: ReturnType<typeof setTimeout>; item: T }>();
  schedule(threadId: string, delayMs: number, item: T, fire: (item: T) => void): void {
    const entry: { timer?: ReturnType<typeof setTimeout>; item: T } = { item };
    entry.timer = setTimeout(() => {
      if (this.pending.get(threadId) !== entry || !entry.timer || item.token.state !== "pending") return;
      entry.timer = undefined; // the entry stays: a Stop during the admission still finds the token
      fire(item);
    }, delayMs);
    entry.timer.unref?.();
    this.pending.set(threadId, entry);
  }
  peek(threadId: string): T | undefined { return this.pending.get(threadId)?.item; }
  /** Cancels the token (pending or mid-admission) and hands the item back; undefined when there was nothing left to cancel. */
  cancel(threadId: string, why: string): T | undefined {
    const entry = this.pending.get(threadId);
    if (!entry) return undefined;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(threadId);
    return entry.item.token.cancel(why) ? entry.item : undefined;
  }
  /** The admission ended (sent, refused or cancelled): the conversation has no pending resend. */
  release(threadId: string, item: T): void { if (this.pending.get(threadId)?.item === item) this.pending.delete(threadId); }
  threads(): string[] { return [...this.pending.keys()]; }
}
