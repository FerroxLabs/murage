// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The sidebar's note at the bottom left, out of Sidebar.tsx since 1.0.28: it loads with the sidebar's menus.
import { useRef } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { useClearOfComposer, useNoticeTurn } from "@/lib/notice-lane";
import type { TeamImportResult } from "@/lib/team-import-result";
import type { TeamFeedback } from "./Sidebar";

/** The bottom-left toast itself. Headline, an Undo where one applies, and
 *  the quiet second line underneath. */
export function TeamFeedbackToast({
  feedback,
  onUndoTeam,
  onUndoBot,
  onUndoGroup,
  onDismiss,
}: {
  feedback: TeamFeedback;
  onUndoTeam: (undo: TeamImportResult) => void;
  onUndoBot: (bot: { id: string; name: string }) => void;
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
  const clear = useClearOfComposer(frame, turn);
  if (!turn) return null;
  return (
    <div
      ref={frame}
      style={clear}
      role="status"
      className={cn(
        "fixed bottom-4 left-4 z-[60] max-w-[300px] rounded-xl border px-3.5 py-2.5 text-[13px] shadow-xl",
        feedback.error ? "border-danger/30 bg-card text-danger" : "border-hairline/50 bg-card text-ink",
      )}
    >
      <div className="flex items-center gap-3">
        <span>{feedback.text}</span>
        {undo && (
          <button
            onClick={() => onUndoTeam(undo)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Undo
          </button>
        )}
        {restoreBot && (
          <button
            onClick={() => onUndoBot(restoreBot)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Restore
          </button>
        )}
        {restoreGroup && onUndoGroup && (
          <button
            onClick={() => onUndoGroup(restoreGroup)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Undo
          </button>
        )}
        {/* Every corner notice can be closed (1.0.20); one that stays (an archive note) waits for it. */}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            title="Dismiss"
            className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {feedback.detail && (
        <p className="mt-1.5 text-[12px] leading-snug text-ink-secondary">{feedback.detail}</p>
      )}
    </div>
  );
}
