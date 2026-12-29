// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useId, useState, type ReactNode } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { Button } from "./Button";
import { Lead } from "./Row";
import "./look-more.css";

export interface ErrorCardProps {
  tone?: "warn" | "bad";
  icon: LucideIcon;
  title: ReactNode;
  text: ReactNode;
  action?: ReactNode;
  second?: ReactNode;
  details?: string;
  detailsLabel?: string;
  children?: ReactNode;
  standalone?: boolean;
}

export function ErrorCard({ tone, icon, title, text, action, second, details, detailsLabel, children, standalone }: ErrorCardProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { mark, copy } = useCopyFeedback();
  return <section className="lk-error" aria-labelledby={id} data-standalone={standalone ? "" : undefined}>
    <Lead icon={icon} tone={tone} />
    <div className="lk-error-main">
      <h3 id={id} dir="auto">{title}</h3>
      <div className="lk-error-text" dir="auto">{text}</div>
      {children}
      {(action || second || details) && <div className="lk-error-actions">
        {action}{second}
        {details && <Button kind="quiet" after={ChevronDown} aria-expanded={open} aria-controls={`${id}-details`} onClick={() => setOpen(!open)}>
          {detailsLabel ?? t("providerError.details")}
        </Button>}
      </div>}
      {details && <div id={`${id}-details`} data-details="" hidden={!open}>
        <pre tabIndex={0}>{details}</pre>
        <Button className="lk-small" onClick={() => void copy(details)}>{mark === "copied" ? t("common.copied") : t("common.copy")}</Button>
        <span role="status">{mark === "failed" && t("copy.failed")}</span>
      </div>}
    </div>
  </section>;
}
