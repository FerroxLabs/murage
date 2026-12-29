// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where the pointer is on Today's board (TodayBoard.tsx). The hold ends when the pointer leaves, or once it has not moved
// for HOLD_MS (a mouse left lying on the page).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";

const HOLD_MS = 30_000;
/** A tap's click comes just after the finger lifts. */
const TAP_MS = 350;

export interface BoardHold {
  /** the card under the pointer, "" between cards, null when the pointer is not on the board */
  over: string | null;
  bind: Record<"onPointerOver" | "onPointerMove" | "onPointerDown" | "onPointerUp" | "onPointerCancel" | "onPointerLeave", (event: PointerEvent) => void>;
}

export function useBoardHold(): BoardHold {
  const [over, setOver] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const bind = useMemo(() => {
    const release = (after: number) => {
      window.clearTimeout(timer.current);
      if (after) timer.current = window.setTimeout(() => setOver(null), after);
      else setOver(null);
    };
    const hold = (event: PointerEvent) => {
      setOver((event.target as Element).closest?.<HTMLElement>("[data-today-block]")?.dataset.todayBlock ?? "");
      release(HOLD_MS);
    };
    const mouse = (event: PointerEvent) => { if (event.pointerType === "mouse") hold(event); };
    const lift = (event: PointerEvent) => { if (event.pointerType !== "mouse") release(TAP_MS); };
    return {
      onPointerOver: mouse, onPointerMove: mouse, onPointerDown: hold, onPointerUp: lift, onPointerCancel: lift,
      onPointerLeave: (event: PointerEvent) => { if (event.pointerType === "mouse") release(0); },
    };
  }, []);
  return { over, bind };
}

/** The value as it was when the hold began, until it ends. */
export function useStill<T>(value: T, still: boolean): T {
  const kept = useRef(value);
  useLayoutEffect(() => { if (!still) kept.current = value; });
  return still ? kept.current : value;
}

// A held board can trail the Inbox. Register only what the mounted rows and their “more” button cover.
let requests = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useTodayRequests = () => useSyncExternalStore(subscribe, () => requests);

export function coverRequests(ids: string[]) {
  if (!ids.length) return;
  const update = (add: boolean) => {
    requests = new Set(requests);
    for (const id of ids) {
      if (add) requests.add(id);
      else requests.delete(id);
    }
    listeners.forEach(fn => fn());
  };
  update(true);
  return () => update(false);
}
