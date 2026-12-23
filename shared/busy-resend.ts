// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-12: while a Fuigo / Flux "busy" refusal waits for its one automatic resend (server/gateway-busy-resend.ts), the turn's
// row carries busy.retryAt and reads "Flux is busy, trying again…" instead of the card.

/** How long past its resend time a row may still say "trying again" (a restart lost the timer): after that it is the card. */
export const BUSY_RESEND_GRACE_MS = 60_000;

/** The calm line is shown while the resend is due (plus the grace); past that a lost resend shows the card with Send again. */
export function busyRetryShowing(retryAt: unknown, now: number): boolean {
  return typeof retryAt === "number" && Number.isFinite(retryAt) && now < retryAt + BUSY_RESEND_GRACE_MS;
}
