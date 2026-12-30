// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { isHeldActivation } from "@/lib/needs-keys";

export type GrantPress = { x: number; y: number; released?: Promise<void> };

export function ignoreHeldKey(event: KeyboardEvent) {
  if (isHeldActivation(event)) event.preventDefault();
}

// Pointer and Space clicks follow release. Enter clicks on keydown, before a lazy dialog or preview may load.
export function useGrantOpener() {
  const release = useRef<Promise<void> | undefined>(undefined);
  function onKeyDown(event: KeyboardEvent) {
    ignoreHeldKey(event);
    if (event.key === "Enter" && !event.defaultPrevented) {
      release.current = new Promise<void>(resolve => {
        function finish(e: globalThis.KeyboardEvent | FocusEvent) {
          if ("key" in e && e.key !== "Enter") return;
          window.removeEventListener("keyup", finish, true);
          window.removeEventListener("blur", finish);
          release.current = undefined;
          resolve();
        }
        window.addEventListener("keyup", finish, true);
        window.addEventListener("blur", finish);
      });
    }
  }
  const press = (event: MouseEvent) => ({ x: event.clientX, y: event.clientY, released: release.current });
  return { onKeyDown, press };
}

export function useGrantGuard(press?: GrantPress, inlineTarget?: string) {
  const ref = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const down = useRef<HTMLButtonElement | null>(null);
  const settledAt = useRef(Infinity);
  const [ready, setReady] = useState<GrantPress>();
  const [move, setMove] = useState<GrantPress>();
  useLayoutEffect(() => {
    if (inlineTarget) {
      // The inline card scrolls in layout. A press already underway cannot confirm it.
      const frame = requestAnimationFrame(() => { settledAt.current = performance.now(); });
      return () => { cancelAnimationFrame(frame); settledAt.current = Infinity; down.current = null; };
    }
    if (!press) return;
    const rect = ref.current!.getBoundingClientRect();
    if (press.x >= rect.left && press.x <= rect.right && press.y >= rect.top && press.y <= rect.bottom) setMove(press);
    let timer: number;
    let closed = false;
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(async () => {
        await press.released;
        if (!closed) setReady(press);
      }, 400);
    });
    return () => { closed = true; cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [press, inlineTarget]);
  function action(onClick: () => void) {
    if (!inlineTarget) return { onClick };
    return {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        down.current = event.timeStamp >= settledAt.current ? event.currentTarget : null;
      },
      onPointerCancel() { down.current = null; },
      onClick(event: MouseEvent<HTMLButtonElement>) {
        const fresh = down.current === event.currentTarget;
        down.current = null;
        // Keyboard and assistive activation have no click count.
        if (event.detail === 0 || (event.detail === 1 && fresh)) onClick();
        else keep.current?.focus({ preventScroll: true });
      },
    };
  }
  return { ref, keep, action, move: !!press && move === press, disabled: !!press && ready !== press };
}
