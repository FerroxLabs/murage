// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { KeyboardEvent } from "react";

/** Arrow keys, Home and End inside a strip or a list: focus goes to the next control that matches. A key another control
 *  used, one typed into a field, and Alt+arrows (they move a group) are left alone. */
export function arrowFocus(event: KeyboardEvent<HTMLElement>, selector: string): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || (event.target as Element).matches("input, textarea, [role^=menu]")) return;
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const at = all.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? at + 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : -2;
  if (at < 0 || step === -2) return;
  event.preventDefault();
  all[Math.max(0, Math.min(all.length - 1, step))]?.focus();
}
