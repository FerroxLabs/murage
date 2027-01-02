// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// After a Delete: what could not be removed, and where, in plain words.
import { Band } from "./ui/Band";
import { Button, IconButton } from "./ui/Button";
import { t } from "@/lib/i18n";
import { Loader2, Trash2, X } from "lucide-react";
import { retryResultLine } from "@/lib/deletion-notes";
import { useAction } from "@/lib/use-action";
import { ActionStatus } from "./ActionButton";

export const DISMISS_FAILED_LINE = "Could not dismiss this. Try again.";

export function DeletionNoteBanner({ note, onDismiss, onRetry }: { note: { title: string; items: string[]; retry?: boolean; cleanup?: "memory" | "search" | "both" }; onDismiss: () => void | Promise<void>; onRetry?: () => unknown | Promise<unknown> }) {
  // The retry shows that it is running, then what it did in one short line (the server's answer), or why it did not run.
  const retry = useAction(async () => onRetry?.(), { idle: "Try again now", pending: "Trying again…", success: (result) => retryResultLine(result, t), successMs: 10_000, failure: "Could not try again right now. Check your connection and try again." });
  // Dismiss is saved by the server for a note from the owed list: the note goes once that is done, and stays with a line when it failed.
  const dismiss = useAction(async () => { await onDismiss(); }, { success: null, failure: DISMISS_FAILED_LINE, describeError: () => DISMISS_FAILED_LINE });
  return <Band priority="deletion" icon={note.cleanup ? Loader2 : Trash2} spin={!!note.cleanup}
    title={note.cleanup ? t("projectNotice.running", { where: t(`projectNotice.${note.cleanup}`) }) : note.title}
    text={<>{note.cleanup && <span>{t("projectNotice.retrying")} </span>}{note.items.length > 0 && <ul role="list" className="inline">
        {note.items.map((item, index) => <li key={index} className="mr-1 inline">{item}</li>)}
      </ul>}
      <ActionStatus action={retry} /><ActionStatus action={dismiss} /></>}
    action={note.retry && onRetry && <Button onClick={() => void retry.run()} disabled={retry.pending} aria-busy={retry.pending}>
      {retry.pending ? retry.label : t("ux.face-g6c.band.deletion.retry")}
    </Button>}
    later={<IconButton icon={X} name={note.cleanup ? t("engines.hide") : t("composer.dismissNotice")} onClick={() => void dismiss.run()} disabled={dismiss.pending} aria-busy={dismiss.pending} />} />;
}
