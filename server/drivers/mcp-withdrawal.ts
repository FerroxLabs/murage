// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MCP notifications/cancelled for a stdio tool proxy (LEDGER-1026 H22 class, LF03): the engine withdrew a tools/call. Every upstream request
// that call makes runs under its withdrawal, so the request ends (the far end sees the connection close). The call's late reply
// is consumed by the release door (consuming-turn-ingress.ts), so, as MCP asks, the engine gets none. Users: dweb-proxy.ts and
// unified-browser-proxy.ts, each in its own process (agents-proxy.ts keeps its own callCancel, 29c2ac3410).
import { AsyncLocalStorage } from "node:async_hooks";

const withdrawable = new Map<string, AbortController>();
const callWithdrawn = new AsyncLocalStorage<AbortSignal>();
const requestKey = (id: unknown) => JSON.stringify(id);

/** Runs one tools/call so that a cancel naming its id can withdraw it. */
export async function runWithdrawable<T>(id: unknown, call: () => Promise<T>): Promise<T> {
  const withdrawn = new AbortController();
  withdrawable.set(requestKey(id), withdrawn);
  try { return await callWithdrawn.run(withdrawn.signal, call); }
  finally { if (withdrawable.get(requestKey(id)) === withdrawn) withdrawable.delete(requestKey(id)); }
}

/** notifications/cancelled: withdraws the running call it names; a call already answered is left alone. */
export function withdrawCall(requestId: unknown): void {
  withdrawable.get(requestKey(requestId))?.abort();
}

/** The signal for one upstream request of the running call: it ends with `signal`, or with the call's withdrawal until `answered()`.
 * An answer already arriving is read whole, since a body cut mid-read is taken for a lost connection and seals the mount.
 * `stopped` is true only when the withdrawal ended the request, which is no lost connection. */
export function untilAnswered(signal: AbortSignal): { signal: AbortSignal; answered(): void; readonly stopped: boolean } {
  const withdrawn = callWithdrawn.getStore();
  if (!withdrawn) return { signal, answered: () => {}, stopped: false };
  const stop = new AbortController();
  let answered = false;
  if (withdrawn.aborted) stop.abort();
  else withdrawn.addEventListener("abort", () => { if (!answered) stop.abort(); }, { once: true });
  return { signal: AbortSignal.any([signal, stop.signal]), answered: () => { answered = true; }, get stopped() { return stop.signal.aborted; } };
}
