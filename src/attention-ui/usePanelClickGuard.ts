// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useRef, type MouseEvent } from "react";

export function usePanelClickGuard(topCard: string | null) {
  const until = useRef(0);
  useLayoutEffect(() => {
    if (topCard !== null) until.current = performance.now() + 400;
  }, [topCard]);
  useLayoutEffect(() => window.attentionWindow?.onPanelState?.(open => {
    if (open) until.current = performance.now() + 400;
  }), []);

  return (event: MouseEvent) => {
    // Keyboard and assistive activation have a click count of zero.
    if (event.detail === 0 || performance.now() >= until.current ||
        !(event.target instanceof Element) || !event.target.closest("button, a[href]")) return;
    event.preventDefault();
    event.stopPropagation();
  };
}
