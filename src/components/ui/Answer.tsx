// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Answer: the first thing on a status page. One sentence that answers what the person came to ask, one line, one button.
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import type { Tone } from "./Badge";
import "./look.css";

export interface AnswerProps {
  tone?: Tone;
  icon: LucideIcon;
  title: string;
  text?: ReactNode;
  /** One Button, seldom two. */
  actions?: ReactNode;
  /** An ActionLine for that button. */
  children?: ReactNode;
}

export function Answer({ tone, icon: Icon, title, text, actions, children }: AnswerProps) {
  return (
    <section className="lk-answer">
      <span aria-hidden="true" className="lk-mark" data-tone={tone}><Icon className="lk-ico" /></span>
      <div className="lk-answer-main">
        <div role="status">
          <h2 className="lk-answer-title">{title}</h2>
          {text && <p className="lk-answer-text">{text}</p>}
        </div>
        {children}
      </div>
      {actions && <div className="lk-answer-acts">{actions}</div>}
    </section>
  );
}
