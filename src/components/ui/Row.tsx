// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Row: [lead 28] [title, one meta line] [trail] [actions]. With `onOpen` the whole row is one button, named by its title;
// `actions` stay buttons of their own on top of it. On a narrow page the actions drop under the text.
import { useId, type ReactNode } from "react";
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import type { Tone } from "./Badge";
import "./look.css";

/** The list. `tiles` draws each row as a small card of its own, as many side by side as fit. */
export function Rows({ label, tiles, children }: { label?: string; tiles?: boolean; children: ReactNode }) {
  return <ul role="list" aria-label={label} className="lk-rows" data-tiles={tiles ? "" : undefined}>{children}</ul>;
}

/** An icon in a round ground, for `lead`. A bot uses its own avatar at 28. */
export function Lead({ icon: Icon, tone }: { icon: LucideIcon; tone?: Tone }) {
  return <span aria-hidden="true" className="lk-lead" data-tone={tone}><Icon className="lk-ico" /></span>;
}

export interface RowProps {
  title: ReactNode;
  meta?: ReactNode;
  lead?: ReactNode;
  current?: boolean;
  /** Words at the right: a time, a Badge. Not a button. */
  trail?: ReactNode;
  /** Buttons at the right. */
  actions?: ReactNode;
  /** Makes the row the target. With no trail and no actions it also draws the arrow. */
  onOpen?: () => void;
  /** The row opens in place: true or false draws the down arrow and says it. */
  expanded?: boolean;
  /** Title and meta may use two lines each. */
  wrap?: boolean;
  /** Under the row: an ActionLine, or what `expanded` shows. */
  children?: ReactNode;
}

export function Row({ title, meta, lead, current, trail, actions, onOpen, expanded, wrap, children }: RowProps) {
  const metaId = useId();
  const arrow = onOpen && expanded === undefined && !trail && !actions;
  return (
    <li className="lk-item" data-lead={lead ? "" : undefined}>
      <div className="lk-row" data-press={onOpen ? "" : undefined} data-wrap={wrap ? "" : undefined} data-acts={actions ? "" : undefined}>
        {lead && <span className="lk-row-lead">{lead}</span>}
        <div className="lk-row-main">
          <div className="lk-row-title">
            {onOpen
              ? <button type="button" dir="auto" className="lk-row-hit" onClick={onOpen} aria-expanded={expanded} aria-current={current || undefined} aria-describedby={meta ? metaId : undefined}>{title}</button>
              : <span dir="auto">{title}</span>}
          </div>
          {meta && <div id={metaId} dir="auto" className="lk-row-meta">{meta}</div>}
        </div>
        {trail && <div className="lk-row-trail">{trail}</div>}
        {actions && <div className="lk-row-acts">{actions}</div>}
        {arrow && <ChevronRight aria-hidden="true" className="lk-ico lk-row-arrow lk-flip" />}
        {expanded !== undefined && <ChevronDown aria-hidden="true" className="lk-ico lk-row-arrow" data-open={expanded ? "" : undefined} />}
      </div>
      {children && <div className="lk-row-under">{children}</div>}
    </li>
  );
}

export function ThreadRow({ status, ...props }: Omit<RowProps, "lead"> & { status: ReactNode }) {
  return <Row {...props} lead={<span className="lk-thread-status">{status}</span>} />;
}
