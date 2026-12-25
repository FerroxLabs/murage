// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "What was checked" (designs/HEALTH-DOCTOR.md section 5): Fuigo and Flux Router on top, always shown, then the
// engines bots use, then Other engines folded away (grey, no dots), then a line for each background check area with
// something open.
import { useEffect, useId, useState } from "react";
import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { useDesktopSurface } from "@/lib/use-surface";
import type { EngineHealthAnswer } from "@/components/shell/shell-contract";
import type { HealthFold } from "../../../shared/health-levels";
import type { HealthIssue } from "../../../shared/sentinel-view";
import { checkArea, engineStateWord, fluxPanelLine, otherEngines, usedEngines } from "./health-findings";
import { settingsPagesHere } from "./health-guide";
import { BACKUP_STALE_MS, type BackupScheduleBridge } from "@/components/backups-section-ui";
import { isUnseenRoutineProblem } from "../../../shared/routine-problems";
import { scheduleNeedsReview } from "@/components/backup-schedule-ui";
import { activityTime } from "@/lib/project-activity";

const quietLink = "rounded-md text-[12px] text-ink-secondary underline underline-offset-2 hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
const AREAS = [
  { area: 4, label: "ux.l2a.health.area.backups" },
  { area: 5, label: "ux.l2a.health.area.storage" },
  { area: 3, label: "ux.l2a.health.area.engines" },
  { area: 9, label: "ux.l2a.health.area.memory" },
] as const;

const tick = <span aria-hidden="true" className="text-success">✓</span>;

/** "Fuigo 1.0.39 · Flux Router" with the version the server read from the install receipt; never a pinned number. */
export function fuigoCardTitle(version: string | null | undefined): string {
  const bare = version?.replace(/^fuigo\s+/i, "").trim();
  return bare ? t("ux.l2a.health.fluxCardVersion", { version: bare }) : t("ux.l2a.health.fluxCard");
}

/** What the desktop says about this computer's backups. A backup that stopped, waits or cannot run is never read as fine:
 * the reason and the way out are on the Backups page, so the line only points there. */
function backupLine(status: BackupScheduleStatus, now: number): string | null {
  if (!status.supported) return status.unavailable ? t("ux.l2a.health.backup.look") : status.checking ? t("ux.l2a.health.flux.checking") : null;
  if (!status.pending && scheduleNeedsReview(status.phase)) return t("ux.l2a.health.backup.look");
  if (!status.enabled) return t("ux.l2a.health.backup.off");
  if (status.error || status.relaunchBlocked || status.heldBy || status.phase === "waiting" || status.phase === "skipped" || status.lastClosedResult?.status === "needs-review") return t("ux.l2a.health.backup.look");
  const last = status.lastVerified?.verifiedAt;
  if (!last) return t("ux.l2a.health.backup.first");
  // At least a minute, so the age is always a phrase that fits inside the sentence.
  return t(now - last > BACKUP_STALE_MS ? "ux.l2a.health.backup.stale" : "ux.l2a.health.backup.on", { age: activityTime(Math.min(last, now - 60_000), now) });
}

/** The backup line, asked when the page opens and again while the desktop still checks its backup tool; null where the
 * desktop app does not answer for backups. */
function useBackupLine(desktop: boolean | undefined): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    const bridge = desktop === true ? window.muragebox?.backupSchedule as BackupScheduleBridge | undefined : undefined;
    if (!bridge) return;
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => void (async () => bridge.status())().then((status) => {
      if (gone) return;
      setLine(backupLine(status, Date.now()));
      if (!status.supported && status.checking && !status.unavailable) timer = setTimeout(ask, 5_000);
    }, () => { if (!gone) setLine(t("ux.l2a.health.backup.failed")); });
    ask();
    return () => { gone = true; clearTimeout(timer); };
  }, [desktop]);
  return line;
}

/** `checksOff`: this computer runs no background checks (packaged Mac), so the card says what that leaves out.
 * `affirm`: the page holds one finished snapshot (HealthPageBody), so a ready engine may carry its tick; the state word
 * is said either way. */
export function HealthPanel({ answer, folds, affirm, checksOff = false }: { answer: EngineHealthAnswer | null; folds: readonly HealthFold<HealthIssue>[]; affirm: boolean; checksOff?: boolean }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [othersOpen, setOthersOpen] = useState(false);
  const othersId = useId();
  const primaryId = answer ? answer.defaultId !== undefined ? answer.defaultId : answer.primary?.id ?? null : null;
  const rows = answer?.engines ?? [];
  const used = usedEngines(rows, primaryId);
  const others = otherEngines(rows, primaryId);
  const openEngines = settingsPagesHere(desktop) ? () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) : null;
  // Only areas with something open get a line: a per-area "no problem found" tick is a separate feature (ALLCLEAR-V3
  // parks it). The engine ticks above show only while the page holds one finished snapshot (`affirm`).
  const areaLine = (area: number): string | null => {
    const open = folds.filter((fold) => (fold.level === "act" || fold.level === "watch") && checkArea(fold.titleKey) === area);
    if (open.some((fold) => fold.level === "act")) return t("ux.l2a.health.area.act");
    return open.length > 0 ? t("ux.l2a.health.area.watch") : null;
  };
  const areas = AREAS.map(({ area, label }) => ({ area, label, line: areaLine(area) })).filter((entry) => entry.line !== null);
  const backup = useBackupLine(desktop);
  const problems = state.routineRuns.filter(isUnseenRoutineProblem).length;
  const own = [
    { id: "routines", label: t("ux.l2a.door.routines"), line: state.routinesLoaded !== true ? null : problems ? t("ux.l2a.health.routinesLook", { n: problems }) : t("ux.l2a.health.routinesOk") },
    // An open backup finding has its own line below.
    { id: "backups", label: t("ux.l2a.health.area.backups"), line: areas.some((entry) => entry.area === 4) ? null : backup },
  ].filter((entry) => entry.line !== null);
  const botsOf = (n: number | undefined) => (n ? ` (${n === 1 ? t("ux.l2a.health.botsOne") : t("ux.l2a.health.botsMany", { n })})` : "");
  return <section aria-labelledby="health-panel-title" className="rounded-xl border border-hairline/50 bg-panel text-[13px]">
    <h2 id="health-panel-title" className="px-4 pt-3 text-[13px] font-semibold text-ink-secondary">{t("ux.l2a.health.checked")}</h2>
    <div className="border-b border-hairline/40 px-4 py-3">
      <p className="font-medium text-ink">{fuigoCardTitle(answer?.fuigoVersion)}</p>
      <p className="mt-0.5 text-ink-secondary">{answer ? fluxPanelLine(answer.flux, answer.fluxInfo) : t("ux.l2a.health.flux.checking")}</p>
    </div>
    {used.length > 0 && <div className="border-b border-hairline/40 px-4 py-3">
      <p className="text-[12px] text-ink-secondary">{t("ux.l2a.health.enginesUsed")}</p>
      <ul className="mt-1 space-y-1">{used.map((row) => <li key={row.id} className="flex items-center justify-between gap-3">
        <span className="min-w-0 text-ink">{row.label}{botsOf(row.usedBy)}</span>
        <span className="shrink-0 text-ink-secondary">{engineStateWord(row)} {affirm && row.state === "ready" && tick}</span>
      </li>)}</ul>
    </div>}
    {others.length > 0 && <div className="border-b border-hairline/40 px-4 py-3">
      <button type="button" aria-expanded={othersOpen} aria-controls={othersId} onClick={() => setOthersOpen(!othersOpen)} className={quietLink}>
        {t("ux.l2a.health.otherEngines", { n: others.length })}
      </button>
      {/* Engines no bot uses: their state in words, a quiet link, never a dot or a red line. */}
      <ul id={othersId} hidden={!othersOpen} className="mt-1 space-y-1 text-ink-secondary">{others.map((row) => <li key={row.id} className="flex items-center justify-between gap-3">
        <span className="min-w-0">{row.label}</span>
        <span className="shrink-0">{engineStateWord(row)}{row.state !== "ready" && row.state !== "checking" && openEngines && <>{" · "}<button type="button" className={quietLink} onClick={openEngines}>
          {t(row.state === "missing" ? "ux.l2a.health.setUp" : row.state === "signed-out" ? "ux.l2a.health.signIn" : "ux.l2a.health.openEngines")}
        </button></>}</span>
      </li>)}</ul>
    </div>}
    {own.length > 0 && <ul className="space-y-1 px-4 py-3">{own.map(({ id, label, line }) =>
      <li key={id} data-checked={id} className="flex items-center justify-between gap-3"><span className="text-ink">{label}</span><span className="text-right text-ink-secondary">{line}</span></li>)}</ul>}
    {checksOff && <p data-checked="off" className="border-t border-hairline/40 px-4 py-3 text-ink-secondary">{t("ux.l2a.health.notChecked")}</p>}
    {areas.length > 0 && <ul className="space-y-1 px-4 py-3">{areas.map(({ area, label, line }) =>
      <li key={area} className="flex items-center justify-between gap-3"><span className="text-ink">{t(label)}</span><span className="text-ink-secondary">{line}</span></li>)}</ul>}
  </section>;
}
