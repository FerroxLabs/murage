// SPDX-License-Identifier: AGPL-3.0-or-later
// The server says "the Inbox changed" on the live-events stream
// (`inbox.changed`, server/index.ts). Whoever shows an Inbox number listens
// here instead of asking every 5 s. The frame's `pollScale` is not read: a
// busy server is no reason to learn about an approval later.
type Listener = () => void;
const listeners = new Set<Listener>();

export const FALLBACK_POLL_MS = 60_000;

export function emitInboxChanged(): void {
  for (const listener of [...listeners]) { try { listener(); } catch { /* one listener never starves another */ } }
}

/** A resolve (approve, answer, snooze, keep, dismiss) just changed what is owed: every Inbox number re-reads now, through
 *  the same listeners the server's `inbox.changed` frame reaches, without waiting for the frame, the slow poll or a focus.
 */
export function refreshInboxCounts(): void {
  for (const listener of [...listeners]) { try { listener(); } catch { /* one listener never starves another */ } }
}

export function onInboxChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** One read at a time, and none lost. A call while a read is out does not
 *  start a second one beside it; it asks for exactly one more read after it,
 *  because the read already out may have been answered before the change it
 *  was told about. */
export function serialRefresh(read: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null, again = false;
  const run = (): Promise<void> => {
    if (running) { again = true; return running; }
    running = (async () => {
      try { await read(); }
      finally {
        running = null;
        if (again) { again = false; void run(); }
      }
    })();
    return running;
  };
  return run;
}
