// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The question on leaving an editor that holds a draft (settings-page-2 DESIGN.md section 5, picture 14): today's two
// answers in the page instead of a system box. There is no "Save and leave": the draft editors cannot be saved from
// outside. Esc and a press beside the box mean Keep editing (E1), and the keyboard starts on it.
import { useId, useRef } from "react";
import { useFocusTrap } from "@/lib/focus-trap";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { LayerSurface } from "../LayerSurface";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";
import { Button } from "../ui/Button";

export interface LeaveDialogProps {
  onKeep: () => void;
  onLeave: () => void;
  /** When the caller knows which editor holds the draft, it may name it. */
  title?: string;
  body?: string;
}

export function LeaveDialog({ onKeep, onLeave, title, body }: LeaveDialogProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId(), bodyId = useId();
  const layer = useFocusTrap(dialog, true, { name: "settings-leave", kind: "palette", initialFocus: "[data-keep]", onEscape: onKeep });
  return (
    <LayerSurface handle={layer}>
      <div
        data-settings-owned=""
        className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/55 p-4"
        onMouseDown={(event) => { if (event.target === event.currentTarget) { event.preventDefault(); onKeep(); } }}
      >
        <div
          ref={dialog}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
          tabIndex={-1}
          className={`${BOX_FRAME} max-h-full w-full max-w-[440px] rounded-2xl border border-hairline/50 bg-panel text-ink shadow-2xl shadow-black/50 outline-none`}
        >
          <BoxHead className="px-6 pt-5">
            <h2 id={titleId} dir="auto" className="min-w-0 break-words [font:var(--lk-t-title)]">{title ?? sw("settings.leave.title")}</h2>
          </BoxHead>
          <BoxBody className="px-6 pt-2 pb-5">
            <p id={bodyId} dir="auto" className="break-words text-ink-secondary [font:var(--lk-t-lead)]">{body ?? sw("settings.leave.body")}</p>
          </BoxBody>
          <BoxFoot className="flex-wrap px-6 pb-5">
            <Button kind="quiet" data-keep="" onClick={onKeep}>{t("workspacePane.closeUnsaved.cancel")}</Button>
            <Button onClick={onLeave}>{sw("settings.leave.confirm")}</Button>
          </BoxFoot>
        </div>
      </div>
    </LayerSurface>
  );
}
