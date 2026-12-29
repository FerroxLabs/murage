// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Notice: soft ground, ink text, the tone in the icon; never red text on the page. QuietLine: what an empty block shrinks to.
import type { ReactNode } from "react";
import { CircleCheck, Info, TriangleAlert, type LucideIcon } from "lucide-react";
import "./look.css";

const ICON = { ok: CircleCheck, warn: TriangleAlert, bad: TriangleAlert } as const;

export interface NoticeProps {
  tone?: "ok" | "warn" | "bad";
  /** Only when the tone's own icon says too little. */
  icon?: LucideIcon;
  /** One sentence. */
  title: ReactNode;
  /** At most one more line. */
  text?: ReactNode;
  /** A Button or a wrapping group when the notice also offers a choice to defer. */
  action?: ReactNode;
  /** An ActionLine for that button. */
  children?: ReactNode;
}

export function Notice({ tone, icon, title, text, action, children }: NoticeProps) {
  const Icon = icon ?? (tone ? ICON[tone] : Info);
  return (
    <div className="lk-notice" data-tone={tone}>
      <Icon aria-hidden="true" className="lk-ico" />
      <div className="lk-notice-main">
        <div role="status">
          <p dir="auto" className="lk-notice-title">{title}</p>
          {text && <p dir="auto" className="lk-meta">{text}</p>}
        </div>
        {children}
      </div>
      {action}
    </div>
  );
}

export function QuietLine({ icon: Icon, action, children }: { icon: LucideIcon; action?: ReactNode; children: ReactNode }) {
  return <div className="lk-quiet"><Icon aria-hidden="true" className="lk-ico" /><p>{children}</p>{action}</div>;
}
