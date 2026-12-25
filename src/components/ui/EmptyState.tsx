// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// EmptyState: only when a whole page has nothing to show. An empty block inside a page is a QuietLine (Notice.tsx).
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import "./look.css";

export function EmptyState({ icon: Icon, title, text, actions }: { icon: LucideIcon; title: string; text?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="lk-empty">
      <span aria-hidden="true" className="lk-mark"><Icon className="lk-ico" /></span>
      <h2 className="lk-empty-title">{title}</h2>
      {text && <p className="lk-empty-text">{text}</p>}
      {actions && <div className="lk-empty-acts">{actions}</div>}
    </div>
  );
}
