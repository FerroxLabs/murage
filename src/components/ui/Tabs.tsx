// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { KeyboardEvent } from "react";
import type { SegmentedProps } from "./Segmented";
import "./look.css";
import "./look-more.css";

export interface TabsProps<T extends string> extends Omit<SegmentedProps<T>, "options"> {
  options: readonly { value: T; label: string; count?: number; id?: string; panelId?: string }[];
}

export function Tabs<T extends string>({ label, options, value, onPick }: TabsProps<T>) {
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const n = options.length;
    const at = options.findIndex(option => option.value === value);
    let next;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = n - 1; break;
      case "ArrowLeft": next = (at + n - 1) % n; break;
      case "ArrowRight": next = (at + 1) % n; break;
      default: return;
    }
    event.preventDefault();
    (event.currentTarget.children[next] as HTMLButtonElement)?.focus();
    if (at !== next) onPick(options[next]!.value);
  };
  return <div role="tablist" aria-label={label} className="lk-tabs" onKeyDown={onKey}>
    {options.map(option => <button key={option.value} type="button" role="tab" id={option.id} aria-controls={option.panelId}
      aria-selected={value === option.value} tabIndex={value === option.value ? 0 : -1}
      onClick={() => { if (option.value !== value) onPick(option.value); }}>
      {option.label}{option.count != null && <span>{option.count}</span>}
    </button>)}
  </div>;
}
