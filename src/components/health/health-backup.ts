// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the desktop says about this computer's backups, once for the whole Health page: the headline, the Backups row and
// Back up now read the same answer. A backup that stopped, waits or cannot run is never read as fine, and why it needs a
// look is said in the Backups page's own words (backupSummary), so the two pages cannot disagree.
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { activityTime } from "@/lib/project-activity";
import { BACKUP_STALE_MS, backupHeadline, backupSummary, type BackupScheduleBridge } from "@/components/backups-section-ui";
import { scheduleNeedsReview } from "@/components/backup-schedule-ui";

const DAY_MS = 86_400_000;

/** `look`: the owner should open Backups. `paused`: a restore holds the schedule, it starts again by itself. */
export type BackupState = "look" | "paused" | "running" | "off" | "first" | "onTime" | "on" | "checking" | "failed";
/** `say`: a whole sentence for the page's answer, where the line in the row is only a word. */
export interface BackupReading { state: BackupState; line: string; say?: string }

/** The Backups page's sentence for what stops backups. The background job's own state is asked there, not here, so what
 * depends on it is left out instead of guessed. */
function sentences(status: BackupScheduleStatus): string[] {
  const schedule = { ...status.schedule, closedApp: false, preUpgrade: false };
  return backupSummary({ scheduleBridge: true, schedule: { ...status, schedule }, scheduleStale: false, scheduleFailure: null, closed: null, closedStale: false, remoteBridge: false, remote: null, remoteStale: false, remoteFailure: null }).attention;
}
const reason = (status: BackupScheduleStatus): string => sentences(status)[0] ?? t("ux.l2a.health.backup.look");
/** What the Backups page says of the backup taken while Murage was closed, whatever else it says before that. */
function closedReason(status: BackupScheduleStatus): string {
  const others = sentences({ ...status, lastClosedResult: undefined });
  return sentences(status).find((line) => !others.includes(line)) ?? reason(status);
}

/** A backup that was due while Murage was closed could not run, and no checked backup is newer. */
function closedBackupMissed(status: BackupScheduleStatus): boolean {
  const closed = status.lastClosedResult;
  return closed?.status === "unavailable" && !(status.lastVerified && status.lastVerified.verifiedAt >= closed.at);
}

/** A wait that asks nothing of the owner. One for space or for a drive does. */
const startsByItself = (status: BackupScheduleStatus): boolean => status.waiting?.cause === "busy" || status.waiting?.cause === "interrupted";

/** Null where the desktop app does not answer for backups. */
export function readBackup(status: BackupScheduleStatus, now: number): BackupReading | null {
  const look = (): BackupReading => ({ state: "look", line: reason(status) });
  if (!status.supported) return status.unavailable ? look() : status.checking ? { state: "checking", line: t("ux.l2a.health.flux.checking") } : null;
  if (!status.pending && scheduleNeedsReview(status.phase)) return look();
  if (!status.enabled) return { state: "off", line: t("ux.l2a.health.backup.off"), say: backupHeadline(status, now).lines[0] };
  if (status.error || status.relaunchBlocked || status.heldBy || (status.phase === "waiting" && !startsByItself(status)) || status.phase === "skipped") return look();
  if (status.lastClosedResult?.status === "needs-review" || closedBackupMissed(status)) return { state: "look", line: closedReason(status) };
  if (status.restoreDeferred) return { state: "paused", line: reason(status), say: reason(status) };
  const last = status.lastVerified?.verifiedAt;
  // Murage was busy or was closed in the middle: it starts by itself, so that is no headline while the last backup is recent.
  if (status.phase === "waiting" && startsByItself(status) && !(last && now - last > BACKUP_STALE_MS)) return { state: "paused", line: reason(status), say: reason(status) };
  if (!last) return { state: status.pending ? "running" : "first", line: t("ux.l2a.health.backup.first") };
  // At least a minute, so the age is always a phrase that fits inside the sentence.
  const age = activityTime(Math.min(last, now - 60_000), now);
  if (now - last > BACKUP_STALE_MS) return status.pending ? { state: "running", line: t("ux.l2a.health.backup.stale", { age }) } : { state: "look", line: backupHeadline(status, now).lines[0] ?? t("ux.l2a.health.backup.look") };
  // "On time" only while a daily backup, with its catch-up time, is not late yet.
  return { state: status.pending ? "running" : now - last <= DAY_MS + (status.schedule.catchupMs ?? 0) ? "onTime" : "on", line: t("ux.l2a.health.backup.on", { age }) };
}

export interface BackupWatch {
  reading: BackupReading | null;
  /** The desktop answers for backups here, but its first answer is not in yet. */
  waiting: boolean;
  bridge: BackupScheduleBridge | undefined;
  /** Asks again; ends when the answer is in, also when it is that nothing could be read. */
  ask: () => Promise<void>;
}

/** Asked when the page opens, when `covered` (Settings open over the page) ends, when the window comes back and each
 * minute; sooner while the desktop still checks its backup tool or a backup runs, so the page shows the end of it. */
export function useBackup(desktop: boolean | undefined, covered: boolean): BackupWatch {
  const bridge = desktop === true ? window.muragebox?.backupSchedule as BackupScheduleBridge | undefined : undefined;
  const [answer, setAnswer] = useState<{ reading: BackupReading | null } | null>(null);
  const asking = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!bridge) { setAnswer(null); return; }
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined;
    let latest = 0;
    const ask = (): Promise<void> => {
      clearTimeout(timer);
      const turn = ++latest;
      return (async () => bridge.status())().then((status) => {
        if (gone || turn !== latest) return;
        setAnswer({ reading: readBackup(status, Date.now()) });
        timer = setTimeout(ask, status.pending || (!status.supported && status.checking && !status.unavailable) ? 5_000 : 60_000);
      }, () => {
        if (gone || turn !== latest) return;
        setAnswer({ reading: { state: "failed", line: t("ux.l2a.health.backup.failed") } });
        timer = setTimeout(ask, 60_000);
      });
    };
    const back = () => { void ask(); };
    asking.current = ask;
    void ask();
    window.addEventListener("focus", back);
    return () => { gone = true; clearTimeout(timer); window.removeEventListener("focus", back); };
  }, [bridge]);
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (wasCovered.current && !covered) void asking.current();
    wasCovered.current = covered;
  }, [covered]);
  return { reading: answer?.reading ?? null, waiting: bridge !== undefined && answer === null, bridge, ask: () => asking.current() };
}
