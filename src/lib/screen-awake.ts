// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect } from "react";
import { COARSE_POINTER_QUERY } from "./media-query";

/** Keeps a phone's screen on while the component is up (a voice call): once the screen goes dark the phone may suspend
 *  the page, and the call with it. The browser drops the hold whenever the page is hidden, so it is asked again on the
 *  way back. A computer keeps its own screen setting. A phone that refuses (low battery, an old browser) goes on as it
 *  was. */
export function useScreenAwake(): void {
  useEffect(() => {
    if (!navigator.wakeLock || !globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches) return;
    let alive = true;
    let lock: WakeLockSentinel | null = null;
    const hold = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock.request("screen").then((got) => {
        const old = lock;
        lock = alive ? got : null;
        void (alive ? old : got)?.release().catch(() => {});
      }, () => {});
    };
    hold();
    document.addEventListener("visibilitychange", hold);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", hold);
      void lock?.release().catch(() => {});
    };
  }, []);
}
