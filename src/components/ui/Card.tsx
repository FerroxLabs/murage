// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Card: title, count, at most one action at the right. Its children are Rows, a QuietLine, or anything else with `pad`.
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Count } from "./Badge";
import "./look.css";

export interface CardProps {
  title?: string;
  count?: number;
  /** The count in the accent colour: only for what waits on the person. */
  loud?: boolean;
  /** Right of the title: one Button or IconButton. */
  aside?: ReactNode;
  /** Padding round children that are not Rows or a QuietLine. */
  pad?: boolean;
  className?: string;
  children: ReactNode;
}

export function Card({ title, count, loud, aside, pad, className, children }: CardProps) {
  const id = useId();
  return (
    <section aria-labelledby={title ? id : undefined} className={cn("lk-card", className)}>
      {title && (
        <div className="lk-card-head">
          <h2 id={id} className="lk-card-title">{title}</h2>
          {count !== undefined && <Count value={count} loud={loud} />}
          {aside && <div className="lk-card-aside">{aside}</div>}
        </div>
      )}
      {pad ? <div className="lk-card-pad">{children}</div> : children}
    </section>
  );
}

/** A small head between two groups of rows in one card. */
export function CardSubhead({ children }: { children: ReactNode }) {
  return <h3 className="lk-sub">{children}</h3>;
}
