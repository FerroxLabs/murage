// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useState, type RefObject } from "react";

/** Whether a box in the page is at least `room` px wide, now and as the window changes. Off: false, and nothing is watched. */
export function useRoom(box: RefObject<HTMLElement | null>, on: boolean, room: number): boolean {
  const [wide, setWide] = useState(() => on && (box.current?.clientWidth ?? 0) >= room);
  useLayoutEffect(() => {
    if (!on || !box.current) return;
    const measure = () => setWide((box.current?.clientWidth ?? 0) >= room);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(measure);
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [on, box, room]);
  return wide;
}
