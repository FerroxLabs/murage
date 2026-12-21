// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { t } from "@/lib/i18n";
// 1.0.26 step 0 item 5 (design r4 :304, 7.5 :404): a close that is held (an owner message or a restore stopped it; any other close runs on
// to closed) did not finish. The line offers Archive (POST project/close: closed, no close turn) and Keep open (POST project/reopen);
// the page reads the project again before the buttons come back, so the old line never offers them twice (strip frames lag 500 ms).
export function ProjectLifecycleBanner({closing,closeHeld=false,closed,leadName,reopening,onReopen,onArchive,onKeepOpen,reopened}:{closing:boolean;closeHeld?:boolean;closed:boolean;leadName?:string;reopening:boolean;onReopen?:()=>void;onArchive?:()=>void;onKeepOpen?:()=>void;reopened?:{pausedRoutines:string[];resumeHint:string}|null}) {
  if (!closing && !closed && !reopened) return null;
  return <div role="status" className="flex flex-wrap items-center gap-3 border-b border-hairline/40 bg-panel p-3 text-sm text-ink">
    <span>{closing && closeHeld ? t("projects.lifecycle.unfinished") : closing ? leadName ? t("projects.lifecycle.closingFor",{name:leadName}) : t("projects.lifecycle.closing") : closed ? t("projects.lifecycle.closed") : reopened?.pausedRoutines.length ? t("projects.lifecycle.reopenedPaused",{routines:reopened.pausedRoutines.join(', '),hint:reopened.resumeHint}) : t("projects.lifecycle.reopened")}</span>
    {closed && !closing && !onReopen && <span data-testid="project-reopen-needs-app" className="text-ink-secondary">{t("projects.lifecycle.reopenNeedsApp")}</span>}
    {closed && !closing && onReopen && <button className="min-h-11 rounded-lg bg-raised px-3 focus-visible:outline-2 focus-visible:outline-focus" disabled={reopening} onClick={onReopen}>{t("projects.lifecycle.reopen")}</button>}
    {closing && closeHeld && onArchive && <button className="min-h-11 rounded-lg bg-raised px-3 focus-visible:outline-2 focus-visible:outline-focus" disabled={reopening} onClick={onArchive}>{t("projects.settings.archive")}</button>}
    {closing && closeHeld && onKeepOpen && <button className="min-h-11 rounded-lg bg-raised px-3 focus-visible:outline-2 focus-visible:outline-focus" disabled={reopening} onClick={onKeepOpen}>{t("workspacePane.keepOpen")}</button>}
  </div>;
}
