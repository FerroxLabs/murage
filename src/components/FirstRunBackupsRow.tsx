import { useEffect, useState } from "react";
import { backupHeadline, backupSetupVerified, firstRunBackupReady, FIRST_RUN_BACKUP_COPY } from "./backups-section-ui";
import { FIRST_RUN_CHIP, FIRST_RUN_FOCUS, FirstRunFailure, FirstRunLine } from "./FirstRunChrome";
import { firstRunBackupBridge, type FirstRunBackupRun } from "./first-run-backup-run";
import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";

function ScheduledBackup({ scheduled }: { scheduled: boolean }) {
  const { dispatch } = useStore();
  const [status, setStatus] = useState<BackupScheduleStatus | null>();
  useEffect(() => {
    // The schedule may have changed while this row was loading.
    let live = true;
    void firstRunBackupBridge()?.status().then(
      next => { if (live) setStatus(next); },
      () => { if (live) setStatus(null); },
    );
    return () => { live = false; };
  }, []);
  if (status === undefined) return scheduled ? <FirstRunLine quiet>{t("settings.backups.idleRestart")}</FirstRunLine> : null;
  if (!status || !firstRunBackupReady(status) || !status.schedule.time) {
    const message = status?.phase === "needs-review" && !status.pending && status.retryAt === undefined
      ? t("settings.l5.firstRun.paused")
      : backupHeadline(status, Date.now(), { stale: !status }).title;
    return <>
      <FirstRunLine quiet>{message}</FirstRunLine>
      <button type="button" className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}
        onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups" })}>{t("ux.l2b.health.go.backups")}</button>
    </>;
  }
  if (backupSetupVerified(status)) return <FirstRunLine quiet>{FIRST_RUN_BACKUP_COPY.verified}</FirstRunLine>;
  const time = status.schedule.time, timezone = status.schedule.timezone;
  const when = timezone && timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? `${time} (${timezone})` : time;
  return <FirstRunLine quiet>{status.firstIdle ? t("settings.backups.firstIdle", { time: when }) : FIRST_RUN_BACKUP_COPY.scheduled.replace("{time}", when)}</FirstRunLine>;
}

/** What the step reports. The step itself runs in useFirstRunBackupRun
 *  (first-run-backup-run.ts), started by the closing card, so this row can
 *  load on first use without holding the step back. */
export function FirstRunBackupsRow({ backup }: { backup: FirstRunBackupRun }) {
  const { result, keyName, why, run, keepOff } = backup;
  // Unavailable and idle say nothing: a first run is not the place to explain
  // that a status call failed.
  if (result === "idle" || result === "unavailable") return null;
  const offButton = keepOff
    ? <button type="button" onClick={keepOff} className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}>{t("settings.l5.firstRun.keepOff")}</button>
    : null;
  const tryAgain = (
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" onClick={run} className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}>{FIRST_RUN_BACKUP_COPY.tryAgain}</button>
      {offButton}
    </div>
  );
  return (
    <div className="mt-3">
      {result === "working" && <FirstRunLine quiet>{FIRST_RUN_BACKUP_COPY.working}</FirstRunLine>}
      {(result === "scheduled" || result === "attention") && <ScheduledBackup scheduled={result === "scheduled"} />}
      {result === "verified" && <FirstRunLine quiet>{why || FIRST_RUN_BACKUP_COPY.verified}</FirstRunLine>}
      {result === "unverified" && <><FirstRunFailure message={why || FIRST_RUN_BACKUP_COPY.unverified} />{tryAgain}</>}
      {result === "cancelled" && <><FirstRunLine quiet>{FIRST_RUN_BACKUP_COPY.cancelled}</FirstRunLine>{tryAgain}</>}
      {result === "off" && <FirstRunLine quiet>{t("settings.l5.firstRun.off")}</FirstRunLine>}
      {result === "unsupported" && <><FirstRunFailure message={t("settings.l5.firstRun.unsupported")} />{tryAgain}</>}
      {result === "not-first-run" && <><FirstRunLine quiet>{t("settings.l5.firstRun.inSettings")}</FirstRunLine>{offButton && <div className="mt-2">{offButton}</div>}</>}
      {keyName && <FirstRunLine quiet>{FIRST_RUN_BACKUP_COPY.keptKey}</FirstRunLine>}
    </div>
  );
}
