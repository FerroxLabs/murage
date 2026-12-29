// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One owner action on a memory and what its answer means. A request that got no answer is never read as "nothing changed": the memory is
// read again, and what it says then is what the screen says (design memory-files-2, 2.4 and 2.5).
import { api } from "@/state/store";
import type { MemoryInspection } from "../MemoryReview";

/** An answer that takes longer than this is treated as none: the screen says it does not know and offers to check. */
export const ANSWER_WAIT_MS = 60_000;
export async function askMemory(action: Record<string, unknown> & { action: string }): Promise<any> {
  const end = new AbortController(), timer = setTimeout(() => end.abort(), ANSWER_WAIT_MS);
  try { return await api("/api/memory/action", { method: "POST", body: JSON.stringify(action), signal: end.signal }); }
  finally { clearTimeout(timer); }
}
export const errorText = (error: unknown) => error instanceof Error ? error.message : "";
export const inspectMemory = (id: string, version: number) => askMemory({ action: "inspect", id, version }) as Promise<MemoryInspection>;
/** The newest version of a memory, read forward from the one on screen. */
export async function newestMemory(id: string, version: number, changing = false): Promise<MemoryInspection> {
  let found = await inspectMemory(id, version);
  // Never carry an edit across erasure. Forget must still find any surviving lines.
  if (changing && isForgotten(found)) return found;
  for (let next = version + 1; next <= version + 20; next++) {
    try { found = await inspectMemory(id, next); }
    catch (error) { if (/MEMORY_NOT_FOUND/.test(errorText(error))) break; throw error; }
  }
  return found;
}
export const isForgotten = (inspection: MemoryInspection) => inspection.record.state === "deleted";

/** Only a read-back address survives a closed window. No words and no request that can be replayed. */
type Check = { id: string; version: number };
const checks = new Map<string, Check[]>();
const checkKey = (botId: string) => `murage.memory.check.${botId}`;
export function forgetChecks(botId: string): Check[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(checkKey(botId)) ?? "[]");
    if (Array.isArray(saved)) return saved.filter(item => typeof item?.id === "string" && item.id.length > 0 && item.id.length <= 180 && Number.isSafeInteger(item.version) && item.version > 0);
  } catch { /* storage unavailable, use this window */ }
  return checks.get(botId) ?? [];
}
export function markForget(botId: string, { id, version }: Check, pending: boolean) {
  const next = forgetChecks(botId).filter(item => item.id !== id || item.version !== version);
  if (pending) next.push({ id, version });
  checks.set(botId, next);
  try {
    if (next.length) localStorage.setItem(checkKey(botId), JSON.stringify(next));
    else localStorage.removeItem(checkKey(botId));
  } catch { /* the check remains available in this window */ }
}
export const refusedBy = (cause: unknown) => { const status = (cause as { status?: number } | null)?.status; return typeof status === "number" && status >= 400 && status < 500; };
