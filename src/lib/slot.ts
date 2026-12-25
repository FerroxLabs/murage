// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A place in one part of the app where another part draws itself (a portal target): the "?" tab in the sidebar's footer,
// the late update line above the message box. The place comes and goes with its owner; whoever draws there hears about it.
import { useSyncExternalStore } from "react";

export interface Slot {
  /** The place's ref. A place that is replaced does not clear its successor. */
  ref: (element: HTMLElement | null) => (() => void) | undefined;
  /** The mounted place, or null. */
  use: () => HTMLElement | null;
}

export function createSlot(): Slot {
  let current: HTMLElement | null = null;
  const listeners = new Set<() => void>();
  const set = (next: HTMLElement | null) => {
    if (current === next) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  return {
    ref: (element) => {
      if (!element) return undefined;
      set(element);
      return () => { if (current === element) set(null); };
    },
    use: () => useSyncExternalStore(subscribe, () => current, () => null),
  };
}

/** Beside Settings in the sidebar's footer (Sidebar.tsx). */
export const helpTabSlot = createSlot();
/** Directly above the message box (Composer.tsx). */
export const composerNoticeSlot = createSlot();
