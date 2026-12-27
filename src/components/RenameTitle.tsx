// Double-click a title to rename it in place. Settings still exists for
// the rest of the profile — this is just the fast path for the name.
import { useEffect, useState } from "react";
import { Pencil } from "lucide-react";

import { nextRename } from "@/lib/rename";
import { possessive } from "@/lib/possessive";
import { cn } from "@/lib/cn";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { enterSaves, escapeCancels } from "@/lib/composer-enter";

export function RenameTitle({
  value,
  onCommit,
  onEditingChange,
  onActivate,
  showEditButton = false,
  className,
  inputClassName,
  editButtonClassName,
  title = "Double-click to rename",
}: {
  value: string;
  onCommit: (next: string) => void;
  onEditingChange?: (editing: boolean) => void;
  /** Optional single-click action for locations where the title opens a profile. */
  onActivate?: () => void;
  /** Preserve deliberate inline rename beside an onActivate title. */
  showEditButton?: boolean;
  className?: string;
  inputClassName?: string;
  /** For callers that have to drop the pencil when the row runs out of width;
   * the rest of the profile (rename included) is still one tap away. */
  editButtonClassName?: string;
  /** Hover text for the plain title. A caller whose box clips the name passes
   * the full name here, since this span is what the pointer is over. */
  title?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  const setMode = (next: boolean) => {
    setEditing(next);
    onEditingChange?.(next);
  };

  const finish = (save: boolean) => {
    const next = save ? nextRename(value, draft) : null;
    setMode(false);
    if (next) onCommit(next);
    else setDraft(value);
  };

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        maxLength={BOT_PROFILE_LIMITS.name}
        aria-label="Rename"
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => finish(true)}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (enterSaves(event)) {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          }
          if (escapeCancels(event)) {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        }}
        className={cn("min-w-0 bg-transparent text-ink focus:outline-none", inputClassName)}
      />
    );
  }

  const startRename = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
    setDraft(value);
    setMode(true);
  };

  if (showEditButton) {
    return (
      <span className="flex min-w-0 items-center gap-0.5">
        {onActivate ? (
          <button
            type="button"
            onClick={onActivate}
            aria-label={`Open ${possessive(value)} profile`}
            className={cn("min-w-0 truncate text-left", className)}
            title="Bot settings"
          >
            {value}
          </button>
        ) : (
          <span className={cn("min-w-0 truncate", className)}>{value}</span>
        )}
        <button
          type="button"
          onClick={startRename}
          aria-label={`Rename ${value}`}
          title="Rename bot"
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded text-ink-secondary opacity-70 hover:bg-raised hover:text-ink hover:opacity-100",
            editButtonClassName,
          )}
        >
          <Pencil size={12} />
        </button>
      </span>
    );
  }

  return (
    <span
      className={cn("cursor-text", className)}
      title={title}
      tabIndex={0}
      role="button"
      aria-label={`Rename ${value}`}
      onDoubleClick={startRename}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          startRename(event);
        }
      }}
    >
      {value}
    </span>
  );
}
