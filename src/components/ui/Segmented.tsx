// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Segmented: one choice of two or three, as a radio group (the keys of Today's Calm | Detailed switch): arrows move and
// choose, and only the chosen one is in the tab order.
import { useRef, type KeyboardEvent } from "react";
import "./look.css";

export interface SegmentedProps<T extends string> {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onPick: (value: T) => void;
  /** The settings card whose landing focuses the chosen one. */
  control?: string;
}

export function Segmented<T extends string>({ label, options, value, onPick, control }: SegmentedProps<T>) {
  const group = useRef<HTMLDivElement>(null);
  const onKey = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = (options.findIndex((option) => option.value === value) + step + options.length) % options.length;
    onPick(options[at]!.value);
    (group.current?.children[at] as HTMLElement | undefined)?.focus();
  };
  return (
    <div ref={group} role="radiogroup" aria-label={label} className="lk-seg" onKeyDown={onKey}>
      {options.map((option) => {
        const on = option.value === value;
        return <button key={option.value} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} {...(on && control ? { "data-setting-control": control } : {})} onClick={() => { if (!on) onPick(option.value); }}>{option.label}</button>;
      })}
    </div>
  );
}
