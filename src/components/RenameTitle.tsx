// Double-click a title to rename it in place. Settings still exists for
// the rest of the profile — this is just the fast path for the name.
import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { Field } from "./ui/Field";
import { IconButton } from "./ui/Button";
import { Pencil, Check, X } from "lucide-react";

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
  title = t("ux.face-g2.rename.title"),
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
      <span className="flex min-w-0 flex-1 items-center gap-1 rounded-lg bg-[var(--sel)]" onClick={event => event.stopPropagation()}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) finish(true); }}>
      <Field
        autoFocus
        value={draft}
        maxLength={BOT_PROFILE_LIMITS.name}
        label={t("ux.face-g2.rename.edit")}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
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
        className={cn("min-w-0 flex-1", inputClassName)}
      />
      <IconButton icon={Check} name={t("ux.face-g2.save")} onMouseDown={event => event.preventDefault()} onClick={() => finish(true)} />
      <IconButton icon={X} name={t("ux.face-g2.cancel")} onMouseDown={event => event.preventDefault()} onClick={() => finish(false)} />
      </span>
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
            aria-label={t("ux.face-g2.rename.profile", { name: possessive(value) })}
            className={cn("min-w-0 truncate text-left", className)}
            title={t("ux.face-g2.rename.settings")}
          >
            {value}
          </button>
        ) : (
          <span className={cn("min-w-0 truncate", className)}>{value}</span>
        )}
        <button
          type="button"
          onClick={startRename}
          aria-label={t("ux.face-g2.menu.rename", { name: value })}
          title={t("ux.face-g2.rename.bot")}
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
      aria-label={t("ux.face-g2.menu.rename", { name: value })}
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
