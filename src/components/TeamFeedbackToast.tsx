// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, CircleAlert, CircleCheck, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { useNoticeTurn } from "@/lib/notice-lane";
import { isEditableTarget, undoEscHandled, undoKeyHandled } from "@/lib/undo";
import { useToastPlace } from "./ui/UndoToast";
import type { TeamImportResult } from "@/lib/team-import-result";
import type { TeamFeedback } from "./Sidebar";

export function TeamFeedbackToast({
  inDrawer,
  feedback,
  onUndoTeam,
  onUndoBot,
  onUndoGroup,
  onDismiss,
}: {
  inDrawer?: boolean;
  feedback: TeamFeedback;
  onUndoTeam: (undo: TeamImportResult) => void;
  onUndoBot: (bot: { id: string; name: string }) => void | Promise<void>;
  onUndoGroup?: (group: { id: string; name: string }) => void;
  onDismiss?: () => void;
}) {
  // Pulled out of `feedback` so each handler closes over a value the type
  // system already knows is there, rather than re-reading a field it would
  // then have to be told again is not null.
  const { undo, restoreBot, restoreGroup } = feedback;
  // One floating notice at a time (lib/notice-lane.ts): this waits while the Undo toast is up, never stacks under it.
  const turn = useNoticeTurn("team-feedback", true);
  const frame = useRef<HTMLDivElement>(null);
  const position = useToastPlace(frame, turn && !inDrawer);
  const [focus, setFocus] = useState(false);
  const [restoring, setRestoring] = useState<typeof restoreBot>();
  const busy = !!restoreBot && restoring === restoreBot;
  const restore = async () => {
    if (!restoreBot || busy) return;
    setRestoring(restoreBot);
    try { await onUndoBot(restoreBot); }
    finally { setRestoring(current => current === restoreBot ? undefined : current); }
  };
  useEffect(() => {
    if (!turn || !restoreBot) return;
    const onKey = (event: KeyboardEvent) => {
      const base = { key: event.key, defaultPrevented: event.defaultPrevented, isComposing: event.isComposing,
        inEditable: isEditableTarget(document.activeElement), modalOpen: !!document.querySelector('[aria-modal="true"]') };
      if (undoKeyHandled({ ...base, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey, repeat: event.repeat, hasOpen: !busy })) {
        event.preventDefault();
        void restore();
      } else if (undoEscHandled({ ...base, showing: true, inToast: focus })) onDismiss?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  if (!turn) return null;
  const Icon = feedback.error ? CircleAlert : restoreBot ? Archive : CircleCheck;
  // Reserve space in the open drawer. Outside it, Restore must stay reachable even when the drawer is inert.
  const toast = (
    <div ref={frame} role="status" className={inDrawer ? "lk-toast" : "fixed z-[60] lk-toast"}
      style={inDrawer ? { width: "auto", transform: "none", flexShrink: 0, margin: "4px 8px", maxHeight: "30dvh", overflowY: "auto" } : position}
      onFocus={() => setFocus(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false); }}>
      <div className="lk-toast-line justify-end">
        <Icon size={16} aria-hidden="true" />
        <span dir="auto" style={inDrawer ? { flexBasis: "calc(100% - 32px)" } : undefined} className={feedback.error ? "text-danger" : undefined}>
          {feedback.text}{feedback.detail && <span>{!inDrawer && " · "}{feedback.detail}</span>}
        </span>
        {undo && <button onClick={() => onUndoTeam(undo)}>{t("ux.l5a.undo")}</button>}
        {restoreBot && <button disabled={busy} onClick={restore}>{busy ? t("ux.l5a.undoing") : t("ux.face-g2.toast.restore")}</button>}
        {restoreGroup && onUndoGroup && <button onClick={() => onUndoGroup(restoreGroup)}>{t("ux.l5a.undo")}</button>}
        {onDismiss && <button type="button" className="quiet size-11" onClick={onDismiss} aria-label={t("ux.l5a.dismiss")}><X size={14} /></button>}
      </div>
    </div>
  );
  return !inDrawer && typeof document !== "undefined" ? createPortal(toast, document.body) : toast;
}
