// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@/lib/i18n";
import { escapePassesModals } from "@/lib/escape-layer";
import { returnFocus } from "@/lib/return-focus";
import { BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "./BoxShell";
import { IconButton } from "./Button";
import "./look.css";
import "./look-more.css";

export interface SheetProps {
  title: ReactNode;
  lead?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  docked?: boolean;
  width?: number;
  /** The containing layer owns Escape and focus. */
  managedFocus?: boolean;
  onClose: () => void;
}

/** Non-modal, inside the page. A docked panel can also be present on first paint. */
export function Sheet({ title, lead, badge, children, actions, docked, width, managedFocus, onClose }: SheetProps) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (managedFocus) return;
    opener.current = document.activeElement;
    if (!docked) panel.current?.focus({ preventScroll: true });
  }, [docked, managedFocus]);
  function close() {
    onClose();
    if (!managedFocus) returnFocus(opener.current);
  }
  return <aside ref={panel} tabIndex={-1} aria-labelledby={id} className={`${BOX_FRAME} lk-sheet`}
    data-docked={docked ? "" : undefined} style={{ width }} onKeyDown={event => {
      if (!managedFocus && !event.defaultPrevented && escapePassesModals(event.nativeEvent, document)) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <BoxHead className="lk-sheet-head">
      {lead}<div id={id} className="lk-sheet-title" dir="auto">{title}</div>{badge}
      <IconButton name={t("projects.dialog.close")} icon={X} onClick={close} />
    </BoxHead>
    <BoxBody className="lk-sheet-body">{children}</BoxBody>
    {actions && <BoxFoot className="lk-dialog-foot">{actions}</BoxFoot>}
  </aside>;
}
