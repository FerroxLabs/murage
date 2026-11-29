/** The one unconfirmed steered message a late engine echo names, by the id the
 * server sent the steer under. Never the oldest, and only from the thread the
 * caller passes (the echo's own). Null when nothing matches. */
export function steerToConfirm<M extends { id: string; role: string; steerUnconfirmed?: boolean; steerId?: string }>(
  threadMessages: readonly M[],
  interjectionId: unknown,
): M | null {
  if (typeof interjectionId !== "string" || interjectionId.length === 0) return null;
  return threadMessages.find((m) => m.role === "user" && m.steerUnconfirmed === true && m.steerId === interjectionId) ?? null;
}

/** 7A-DF D2: the one steered line an unread notice names, by the id the server sent the steer under (any state: delivered or
 * unconfirmed). Never the oldest, and only from the thread the caller passes. */
export function steerLineById<M extends { id: string; role: string; steered?: boolean; steerId?: string }>(
  threadMessages: readonly M[],
  interjectionId: unknown,
): M | null {
  if (typeof interjectionId !== "string" || interjectionId.length === 0) return null;
  return threadMessages.find((m) => m.role === "user" && m.steered === true && m.steerId === interjectionId) ?? null;
}

/** 7A-DF D2: ids named unread before their line was written (a Stop between steer() and the line write). Memory only, at most
 * 32 per thread, cleared when that thread's next turn starts. A restart in that gap loses them (today's label). */
export class PendingUnreadSteers {
  private readonly byThread = new Map<string, Set<string>>();
  add(threadId: string, id: string): void {
    const ids = this.byThread.get(threadId) ?? new Set<string>();
    ids.add(id);
    if (ids.size > 32) ids.delete(ids.values().next().value as string);
    this.byThread.set(threadId, ids);
  }
  /** True once, when the id was pending on this thread. */
  take(threadId: string, id: string): boolean { return this.byThread.get(threadId)?.delete(id) ?? false; }
  clear(threadId: string): void { this.byThread.delete(threadId); }
}
