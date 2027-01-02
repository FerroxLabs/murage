// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The shared "waiting for you" counts as a React hook. The live stream's
// `memory.waiting` frame (src/state/store.tsx) arrives here as a window event,
// moves the number at once, and a coalesced read of the summary follows to fill
// in the everyday count. Every surface (the Inbox card, the badge, each bot's
// Memory screen) reads the one store in src/lib/memory-review.ts.
import { useEffect, useLayoutEffect, useReducer, useState, useSyncExternalStore } from "react";
import type { MemoryDraft } from "./memory-rows";
import type { MemoryInspection } from "../components/MemoryReview";
import { memoryWrite } from "../../shared/memory";
import { onForgetStamp } from "./forget-stamp";
import { api } from "@/state/store";
import { MEMORY_WAITING_EVENT, applyWaitingFrame, applyWaitingSummary, getWaiting, memoryAction, subscribeWaiting, type WaitingFrame, type WaitingSnapshot } from "./memory-review";

export { MEMORY_WAITING_EVENT };

let installed = false;
let timer: ReturnType<typeof setTimeout> | undefined;

export async function refreshWaiting(): Promise<void> {
  applyWaitingSummary(await memoryAction(api, { action: "waiting-summary" }));
}
function scheduleRefresh(): void {
  clearTimeout(timer);
  timer = setTimeout(() => { void refreshWaiting().catch(() => { /* the counts already on screen stay */ }); }, 250);
}
function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener(MEMORY_WAITING_EVENT, event => {
    const frame = (event as CustomEvent<WaitingFrame>).detail;
    if (!frame || typeof frame.waiting !== "number" || typeof frame.total !== "number") return;
    applyWaitingFrame(frame);
    scheduleRefresh();
  });
}

// Invalidate reads on a write or a live update, never on a summary returned by the read itself.
export function useMemoryRefresh(enabled: boolean | "live" = true, includeCounts = true, botId?: string) {
  const [revision, refresh] = useReducer(value => value + 1, 0);
  useLayoutEffect(() => {
    if (!enabled) return;
    const changed = (event: Event) => {
      const { action, waiting, botId: changedBot } = (event as CustomEvent).detail ?? {};
      if (enabled === "live" && (action || (botId && changedBot && botId !== changedBot))) return;
      if (action ? memoryWrite.test(action) : includeCounts || waiting === undefined) refresh();
    };
    const unsubscribe = onForgetStamp(refresh);
    window.addEventListener(MEMORY_WAITING_EVENT, changed);
    return () => { unsubscribe(); window.removeEventListener(MEMORY_WAITING_EVENT, changed); };
  }, [enabled, includeCounts, botId]);
  return [revision, refresh] as const;
}

/** `ask` hears whether the read behind the shared counts answered; a new `ask.turn` reads again. */
export function useMemoryWaiting(enabled = true, ask?: { turn: unknown; answered: (ok: boolean | undefined) => void }): WaitingSnapshot {
  if (enabled) install();
  const snapshot = useSyncExternalStore(subscribeWaiting, getWaiting, getWaiting);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const answered = (ok: boolean | undefined) => { if (live) ask?.answered(ok); };
    answered(undefined);
    // After a failure the last confirmed counts stay on screen.
    void refreshWaiting().then(() => answered(true), () => answered(false));
    return () => { live = false; };
    // `ask.answered` is a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ask?.turn]);
  return snapshot;
}

// A superseded version may lead to a correction, or be a merged proposal with no successor.
export async function inspectDraft(id: string, version: number, current: () => boolean) {
  let latest: MemoryInspection | undefined;
  while (current()) {
    const answer = await memoryAction(api, { action: "inspect", id, version }).catch(error => {
      if (!/MEMORY_NOT_FOUND/.test(String(error))) throw error;
    });
    const record = answer?.record;
    if (record?.id !== id) break;
    if (answer.forgotten || record.state === "deleted") return "forgotten";
    latest = answer;
    if (record.state !== "superseded" || record.version !== version) break;
    version++;
  }
  return latest;
}

// Keep an editor when its row leaves the page. A missing row alone does not confirm a Forget.
export function useDraftRows<T extends { id: string; version: number; text: string }, D extends MemoryDraft & { row?: T }>(
  rows: readonly T[] | null, drafts: ReadonlyMap<string, D>, write: (id: string, value?: D, expected?: D) => void,
) {
  const [checked, setChecked] = useState<{ page: typeof rows; rows: T[] }>();
  useLayoutEffect(() => {
    if (!rows) return;
    let active = true;
    const extra: T[] = [];
    for (const [id, draft] of drafts) {
      const row = draft.row;
      if (!row || rows.some(item => item.id === id)) continue;
      void inspectDraft(id, draft.version, () => active).then(detail => {
        if (!active) return;
        if (detail === "forgotten") write(id, undefined, draft);
        else if (detail) {
          extra.push({ ...row, version: detail.record.version, text: detail.record.text });
          setChecked({ page: rows, rows: [...extra] });
        }
      }).catch(() => { /* Keep the draft private until the next successful read. */ });
    }
    return () => { active = false; };
  }, [rows]);
  return rows && checked?.page === rows ? [...rows, ...checked.rows.filter(row => drafts.has(row.id))] : rows;
}
