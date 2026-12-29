// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
import "@/lib/face-g6a-words";
import { useEffect, useState } from "react";
import type { InboxPage, RoutineRollup } from "../../shared/inbox";
import { ROUTINE_RESULT_PREFIX, routineResultId, sameRoutineWork } from "../../shared/routine-run";
import { api, useStore } from "@/state/store";
import { openInboxLink } from "@/lib/open-inbox-link";
import { t } from "@/lib/i18n";
import { runStatusWords } from "@/lib/routine-sheet-model";
import { RoutineRunAgainRow, runRoutineAgain } from "./RoutineRunAgainRow";
import { Button } from "./ui/Button";

// Connected apps sits on a card. In light, `raised` is the card's own white (styles.css), so a `bg-raised` button, tile or
// row on the card has no surface at all: "Add account" read as bare text (G9 Krug review). Everything that needs a
// surface on the card takes it from here, and `control` is the tone that shows in both themes (in dark it equals raised,
// so dark looks as it did).

/** The resting surface of each thing Connected apps draws on its card. */
export const ON_CARD = {
  button: "bg-control",
  tile: "bg-control",
  accountRow: "bg-control/45",
  search: "bg-control/70",
  tabs: "bg-control/70",
  /** A button's hover: a step past `control`, so it darkens in light (raised-hover is lighter than control there). */
  buttonHover: "hover:bg-control-hover",
} as const;

export const LABEL_FORM = "[&_input]:min-h-11 [&_button]:min-h-11 [&_form]:ml-0";

/** An account's row name: the owner's label, else "<App> account" (numbered after the first). The service's own id
 *  ("ca_...") is plumbing and is never shown, even when it was saved as the label. */
export function accountDisplayName(account: { id: string; alias?: string }, appLabel: string, index: number): string {
  const alias = account.alias?.trim() ?? "";
  if (alias && alias !== account.id && !/^ca_[A-Za-z0-9_-]+$/.test(alias)) return alias;
  return index > 0 ? `${appLabel} account ${index + 1}` : `${appLabel} account`;
}

/** The small line under an account's name: its id may be cut short, its status word never is. */
export function ConnectedAccountLine({ id, status }: { id: string; status: string }) {
  return (
    <div className="mt-0.5 flex min-w-0 items-baseline gap-1 lk-meta">
      {id && <span data-account-id className="min-w-0 truncate">{id}</span>}
      <span data-account-status className="max-w-full shrink-0 break-words">{id ? "· " : ""}{status}</span>
    </div>
  );
}

// An incident has no run id. Use the Inbox's connection failures and the latest run of each routine.
export function ReconnectRuns({ onClose }: { onClose: () => void }) {
  const { state, dispatch } = useStore();
  const [rows, setRows] = useState<RoutineRollup[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void api("/api/inbox?view=routines").then((page: InboxPage) => {
      if (live) setRows((page.routines ?? []).filter(row => row.verdict === "stuck" && row.cause === "connection"));
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, []);
  return <>
    {rows.map(row => {
      const run = state.routineRuns.find(item => row.routineKey === `routine:${item.routineId}`);
      if (!run || run.target !== "bot" || (run.triggerSource !== "schedule" && run.triggerSource !== "manual")) return null;
      const routine = state.routines.find(item => item.id === run.routineId);
      if (!routine || routine.schedule.type === "app_event") return null;
      if (run.status !== "failed") return <p key={run.id} role="status">{row.routineName} · {runStatusWords(run.status)}</p>;
      // A delivered card belongs to the source or main chat. A list entry points into the run's own chat.
      if (row.link?.messageId.startsWith(ROUTINE_RESULT_PREFIX)) {
        if (row.link.messageId !== routineResultId(run.id)) return null;
      } else if (row.lastAt !== (run.startedAt ?? run.scheduledFor) || (row.link && row.link.threadId !== run.threadId)) return null;
      const canRetry = sameRoutineWork(routine, run);
      const link = row.link ?? (run.threadId && { threadId: run.threadId });
      return <div key={run.id} className="space-y-2 break-words">
        <strong>{row.routineName}</strong>
        <p className="lk-meta">{t(canRetry ? "ux.face-g6a.apps.stopped" : "ux.face-g6a.apps.changed")}</p>
        <RoutineRunAgainRow onRunAgain={() => runRoutineAgain(dispatch, run.routineId, run.id)}
          renderError={retry => <div className="flex flex-wrap gap-2">
            {link && <Button onClick={() => void openInboxLink(link, state, dispatch).then(onClose).catch(() => setError(true))}>{t("ux.face-g6a.apps.openRun")}</Button>}
            {canRetry && <Button kind="primary" disabled={!retry} onClick={retry}>{t("ux.face-g6a.apps.runAgain")}</Button>}
          </div>} />
      </div>;
    })}
    {error && <p role="alert">{t("source.openError")}</p>}
  </>;
}
