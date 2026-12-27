// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A direct turn failed on a full disk: neither its end nor its failure line can be stored now. The line is kept here and shown at the end of
// the chat (the newest page and the live event), so the chat is not silent; the same line is stored under the same id as soon as there is room
// (server/index.ts giveBackAdmittedTurn). Memory only: after a restart the start recovery writes its own line.
import type { Message } from "./store.ts";

const lines = new Map<string, { line: Message; store: () => void }>();
/** `store` writes the row and drops the line from here; it throws while the row cannot be written. */
export function keepUnstoredLine(threadId: string, line: Message, store: () => void): void { lines.set(threadId, { line, store }); }
/** The line this chat shows from memory now, if any. */
export const unstoredLineOf = (threadId: string): Message | undefined => lines.get(threadId)?.line;
/** Only that line: a later turn of the same chat may show its own by then. */
export function dropUnstoredLine(threadId: string, line: Message): void { if (lines.get(threadId)?.line === line) lines.delete(threadId); }
/** Before a new message of the chat is written: the shown line goes in first, so the new one follows it in the chat as the owner sees it. */
export function storeUnstoredLine(threadId: string): void { try { lines.get(threadId)?.store(); } catch { /* still owed: the timer or the room sweep writes it */ } }

/** The newest page of a chat with its unstored line, if it has one: as the newest row, or behind its own message once a newer one is stored. `wire`
 * makes the line this reader is shown; undefined: this reader is not shown it. */
export function withUnstoredLine<P extends { messages?: unknown }>(threadId: string, page: P, leafOf: () => string | null, wire: (line: Message) => Message | undefined): P {
  const kept = lines.get(threadId)?.line;
  if (!kept || !Array.isArray(page.messages)) return page;
  const rows = page.messages as Array<{ id?: unknown; parentId?: unknown }>, line = rows.some(row => row.id === kept.id) ? undefined : wire(kept);
  if (!line) return page;
  if (leafOf() === (kept.parentId ?? null)) {
    const leaf = (page as { activeLeafId?: unknown }).activeLeafId;
    return { ...page, messages: [...rows, line], ...(leaf !== undefined && leaf === line.parentId ? { activeLeafId: line.id } : {}) };
  }
  const at = rows.findIndex(row => row.id === line.parentId);
  if (at < 0) return page;
  return { ...page, messages: [...rows.slice(0, at + 1), line, ...rows.slice(at + 1).map(row => row.parentId === line.parentId ? { ...row, parentId: line.id } : row)] };
}

export const OWED_ON_FULL_DISK_MS = 5_000;
let owed: ReturnType<typeof setTimeout> | undefined;
/** Runs `settle` once, 5 s from now; asked again meanwhile, still once. */
export function settleSoon(settle: () => void): void {
  if (owed) return;
  owed = setTimeout(() => { owed = undefined; settle(); }, OWED_ON_FULL_DISK_MS);
  owed.unref?.();
}
