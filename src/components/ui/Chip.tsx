// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chip: a status you can press, or a filter that is on or off. Chips: the row they sit in; on a narrow page it scrolls
// inside itself and the page never does.
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Count, Dot, type Tone } from "./Badge";
import "./look.css";

export interface ChipProps extends ComponentPropsWithRef<"button"> {
  /** Draws the dot. "plain" is the grey one. */
  dot?: Tone | "plain";
  /** A filter: on or off. Leave it out for a chip that opens something. */
  on?: boolean;
  count?: number;
}

export function Chip({ dot, on, count, className, children, ...rest }: ChipProps) {
  return (
    <button type="button" aria-pressed={on} {...rest} className={cn("lk-chip", className)}>
      {dot && <Dot tone={dot === "plain" ? undefined : dot} />}
      <span>{children}</span>
      {count !== undefined && <Count value={count} />}
    </button>
  );
}

export function Chips({ label, children }: { label: string; children: ReactNode }) {
  return <div role="group" aria-label={label} className="lk-chips">{children}</div>;
}
