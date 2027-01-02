// Pure helpers for Settings → Backups. Everything here reads the status the
// existing bridges already return; nothing adds a call or relaxes a check.
import type { BackupRemoteStatus } from "../../server/backup-remote-host";
import { CLOSED_VOLUME_SENTENCES, closedVolumeSentence } from "../../shared/closed-volume-sentences.mjs";
import { DEFAULT_BACKUP_TIME, enabledSchedule, scheduleDraft, scheduleError, scheduleNeedsReview, schedulePhase, type ScheduleDraft } from "./backup-schedule-ui";
import { BACKUP_UNAVAILABLE_SENTENCES, backupSizeWords, backupWaitSentence, captureFailureSentence, type BackupTranslate } from "../../shared/backup-capture-failure.mjs";
import { localeCode, t } from "@/lib/i18n";
import { formatClock } from "@/lib/clock-format";
import type { backupWords } from "./backup-words";
import { incompleteBackup, backupLeftOut, backupListRead, backupSkippedLines } from "../../shared/backup-skipped.mjs";
import { backupWaitingNames, backupWaitingSentence, type BackupWaitingBot } from "../../shared/backup-waiting";

/** Display-only size: decimal units, one decimal below ten ("1.2 GB"). */
export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1000) return `${Math.round(bytes)} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1000, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${rounded} ${units[unit]}`;
}

/** Every zone this runtime knows, with the system zone and UTC always present.
 * The schedule schema still validates whatever is typed. */
export function timeZoneChoices(): string[] {
  let zones: string[] = [];
  try { zones = Intl.supportedValuesOf("timeZone"); } catch { zones = []; }
  const system = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [...new Set([system, "UTC", ...zones].filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

type ClosedState = BackupClosedStatus["state"];
type ClosedBridge = { stage(): Promise<BackupClosedStatus>; install(): Promise<BackupClosedStatus & { cancelled?: boolean }> };

/** Whether "Also back up when Murage is closed" can start the job setup. */
export function closedJobCanSetUp(state: ClosedState | undefined): boolean {
  return state === "unconfigured" || state === "staged" || state === "disabled" || state === "installed";
}

/** Runs the existing prepare → register calls in order, skipping a step the
 * job has already passed. Stops after a prepare that did not reach a
 * registrable state. Returns the last step taken, or null when none was due. */
export async function setUpClosedJob(
  bridge: ClosedBridge,
  state: ClosedState | undefined,
  apply: (next: BackupClosedStatus) => void,
): Promise<{ action: "stage" | "install"; next: BackupClosedStatus & { cancelled?: boolean } } | null> {
  let last: { action: "stage" | "install"; next: BackupClosedStatus & { cancelled?: boolean } } | null = null;
  let current = state;
  if (current === "unconfigured") {
    const next = await bridge.stage(); apply(next); last = { action: "stage", next }; current = next.state;
  }
  if (current === "staged" || current === "disabled") {
    const next = await bridge.install(); apply(next); last = { action: "install", next };
  }
  return last;
}

export const CLOSED_JOB_REFUSED_REASON = "Your system didn't let Murage register a background job, so backups run only while Murage is open.";
export const CLOSED_JOB_SHARED_FOLDER_REASON = "Other accounts on this computer can change Murage's data folder, so backups run only while Murage is open.";
export const CLOSED_JOB_WONT_RUN_REASON = "Murage set up its background job, but your system couldn't start it, so backups run only while Murage is open. Tick \"Also back up when Murage is closed\" again to retry.";
export const CLOSED_JOB_MOVED_REASON = "You opened Murage from a different app file, and its background job couldn't be moved to it, so backups run only while Murage is open. Tick \"Also back up when Murage is closed\" again to set it up for this copy.";
export const CLOSED_JOB_MOVED_REASON_SIMPLE = "You opened Murage from a different app file, so backups run only while it is open. Tick \"Also back up when Murage is closed\" again.";
export const CLOSED_APP_FILE_SHARED_REASON_SIMPLE = "Other accounts on this computer can change the Murage app file, so backups run only while Murage is open. The fix is in Advanced.";
export const CLOSED_JOB_OUTDATED_REASON = "Murage's background job was set up by an earlier version and couldn't be updated, so backups run only while Murage is open. Tick \"Also back up when Murage is closed\" again to set it up for this version.";
/** A single-quoted shell word, so the command can be pasted as shown. */
const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
/** The app file (an AppImage made executable under umask 002) can be changed
 * by other accounts, so the job would run a file someone else could rewrite.
 * Names the file and the one command that fixes it. */
export function closedAppFileSharedReason(file: string | undefined, pageMode?: "simple" | "advanced"): string {
  if (pageMode === "simple") return CLOSED_APP_FILE_SHARED_REASON_SIMPLE;
  const named = typeof file === "string" && file.startsWith("/") && !/[\x00-\x1f]/.test(file) ? file : null;
  return named
    ? `Other accounts on this computer can change the Murage app file ${named}, so backups run only while Murage is open. To fix it, run chmod 755 ${shellWord(named)} in a terminal, then come back here.`
    : "Other accounts on this computer can change the Murage app file, so backups run only while Murage is open. To fix it, run chmod 755 on the Murage app file in a terminal, then come back here.";
}

/** Why "Also back up when Murage is closed" can't be ticked, said next to the
 * box. Null when nothing went wrong or another line already explains it: no
 * bridge, an unsupported app, or a status that could not be refreshed. */
export function closedJobBlockedReason(input: { bridge: boolean; closed: BackupClosedStatus | null; stale: boolean; setupFailed: boolean; pageMode?: "simple" | "advanced" }, movedShort: string = CLOSED_JOB_MOVED_REASON_SIMPLE): string | null {
  const { bridge, closed, stale, setupFailed, pageMode } = input;
  if (!bridge || stale || !closed?.supported) return null;
  if (closed.state === "installed" || closed.state === "disabled-removal-pending") return null;
  if (closed.blocked === "data-folder-shared") return CLOSED_JOB_SHARED_FOLDER_REASON;
  if (closed.blocked === "app-file-shared") return closedAppFileSharedReason(closed.appFile, pageMode);
  if (closed.blocked === "job-wont-run") return CLOSED_JOB_WONT_RUN_REASON;
  if (closed.blocked === "app-moved") return pageMode === "simple" ? movedShort : CLOSED_JOB_MOVED_REASON;
  if (closed.blocked === "job-outdated") return CLOSED_JOB_OUTDATED_REASON;
  const volume = closedVolumeSentence(closed.blocked);
  if (volume) return volume;
  return closed.state === "unavailable" || setupFailed ? CLOSED_JOB_REFUSED_REASON : null;
}

/** The same notices the prepare/register/remove buttons have always shown. */
export function closedJobNotice(action: "stage" | "install" | "disable", next: BackupClosedStatus & { cancelled?: boolean }): string {
  if (action === "stage") return next.state === "installed" ? "Job registration confirmed. Scheduling settings are unchanged." : "Job prepared. It is not registered; scheduling settings are unchanged.";
  if (action === "install") return next.cancelled ? "Job registration cancelled. Scheduling settings are unchanged." : next.state === "installed" ? "Job registration confirmed. Scheduling settings are unchanged." : "Registration is not confirmed. Refresh status before enabling closed-app backups.";
  return next.state === "disabled-removal-pending" ? "All scheduled backups are disabled. Job removal is pending; any running backup is not cancelled." : "All scheduled backups are disabled. Any running backup is not cancelled.";
}

const offsiteLabels: Record<string, string> = {
  unconfigured: "Not set up",
  "password-required": "Saved; choose the off-site password file",
  disconnected: "Saved, not connected",
  connected: "Connected",
  blocked: "Off: data folder can be changed by other accounts",
  initializing: "Setup needs review",
  "needs-review": "Needs review",
  unavailable: "Not available in this app",
};

export interface BackupSummaryInput {
  /** SIMPLE-COPY: "simple" says the short fault lines; absent or "advanced" keeps every original. */
  pageMode?: "simple" | "advanced";
  scheduleBridge: boolean;
  schedule: BackupScheduleStatus | null;
  scheduleStale: boolean;
  scheduleFailure: string | null;
  words?: ReturnType<typeof backupWords>;
  closed: BackupClosedStatus | null;
  closedStale: boolean;
  remoteBridge: boolean;
  remote: BackupRemoteStatus | null;
  remoteStale: boolean;
  remoteFailure: string | null;
}
/** Murage attests its backup tool after it starts; on the first launch after
 * an install or update macOS can make that take a while. Not a failure. */
export const SCHEDULE_CHECKING = "Getting ready…";
/** The schedule line while backups can't run from this window; the attention
 * list carries the full sentence with what to do. */
export const SCHEDULE_UNAVAILABLE: Record<string, string> = {
  tool: "Paused: Murage couldn't check its backup tool",
  closing: "Paused: Murage didn't finish closing",
};
/** Each thing said once. A line already inside a longer one is dropped: a
 * missing folder was named by the refusal and again by the stopped backup's
 * sentence, which quotes it (0.1.60 Windows final L2). */
export function withoutRepeats(lines: readonly string[]): string[] {
  const unique = [...new Set(lines)];
  return unique.filter((line, index) => !unique.some((other, at) => at !== index && other.length > line.length && other.includes(line)));
}
export interface BackupSummary { last: string; schedule: string; offsite: string; attention: string[]; skipped?: string[] }

/** One plain summary for the "Your backups" card. `formatTime` is injected so
 * the helper stays deterministic under test. `translate` (the catalogue's `t`
 * by default) says the translated backup sentences (BACKUP_SENTENCE_KEYS) in
 * the active language; every other line is unchanged. */
export function backupSummary(input: BackupSummaryInput, formatTime: (ms: number) => string = (ms) => new Date(ms).toLocaleString(), translate: BackupTranslate = t): BackupSummary {
  const { schedule: s, remote: r } = input;
  const incomplete = incompleteBackup(s?.lastSkipped);
  const last = s?.lastVerified
    ? `${formatTime(s.lastVerified.verifiedAt)} · ${formatBackupSize(s.lastVerified.bytes)}`
    : !input.scheduleBridge ? "Not available in this window" : s ? "No verified backup on this computer yet" : "Checking…";
  const schedule = !input.scheduleBridge ? "Not available in this window"
    : !s ? "Checking…"
    : !s.supported ? s.checking ? SCHEDULE_CHECKING : s.unavailable ? SCHEDULE_UNAVAILABLE[s.unavailable] ?? "Needs a supported desktop app" : "Needs a supported desktop app"
    : s.enabled
      ? `On · daily at ${s.schedule.time ?? "?"} (${s.schedule.timezone ?? "?"})${s.schedule.closedApp === true ? ", also while Murage is closed" : ""}`
      : "Off";
  let offsite = !input.remoteBridge ? "Not available in this window" : !r ? "Checking…" : !r.supported ? r.checking ? SCHEDULE_CHECKING : "Not available in this app" : offsiteLabels[r.state] ?? "Needs review";
  if (r?.supported && r.configured) {
    if (r.lastUpload?.state === "verified") offsite += incomplete ? " · " + incomplete : " · last copy verified";
    if (r.automaticUpload?.enabled && r.automaticUpload.state === "enabled") offsite += " · automatic uploads on";
  }
  const attention: string[] = [];
  // Why backups can't run from this window, and what to do (0.1.60 Windows final D1).
  const unavailable = s && !s.supported && !s.checking && s.unavailable ? BACKUP_UNAVAILABLE_SENTENCES[s.unavailable] : undefined;
  if (unavailable) attention.push(unavailable);
  if (input.scheduleStale) attention.push("Schedule status couldn't be refreshed.");
  if (input.scheduleFailure) attention.push(input.scheduleFailure);
  // A daily backup held up by a waiting card names who it waits for, and
  // after its catch-up time passes, why it was skipped (0.1.60 Linux D6).
  const held = s?.enabled && s.heldBy?.occasion === "daily" && s.heldBy.bots.length ? s.heldBy : null;
  if (held) attention.push(backupWaitingSentence(held.bots, s?.phase === "skipped" ? "skipped" : "daily"));
  else if (s?.error) attention.push(scheduleError(s.error, { folderName: s.refs?.destinationLabel }));
  // Said before anything is set up: where Murage can't reopen itself, no
  // backup can ever run, so the page says so instead of offering setup.
  if (s?.relaunchBlocked && s.relaunchBlocked !== s.error) attention.push(scheduleError(s.relaunchBlocked));
  if (s?.pending) attention.push("A backup is running. Settings are locked until it finishes.");
  // 1.0.18: a backup waiting for space or its drive says what it needs, and that it starts by itself.
  else if (s?.phase === "waiting" && backupWaitSentence(s.waiting)) attention.push(backupWaitSentence(s.waiting, translate));
  else if (s && scheduleNeedsReview(s.phase)) {
    if(s.retryAt===undefined)attention.push(schedulePhase(s.phase));
    // Say WHY. Without this the page only ever said a backup had not
    // finished, which left the person with nothing to act on.
    if (s.captureFailure) attention.push(captureFailureSentence(s.captureFailure, { folderName: s.refs?.destinationLabel, translate }));
  }
  else if (s?.phase === "skipped" && !held && !unavailable) attention.push("Backup skipped. Murage was busy, so no backup was taken. Finish current work, then try again.");
  // The owner finished setup and the page still read "No verified backup on
  // this computer yet", with nothing saying what to do about it. A schedule
  // with no backup behind it is the state that makes someone think they are
  // protected when they are not, so it is named here as something to act on.
  if (s?.restoreDeferred) attention.push("Scheduled backups are paused while a restore finishes. They start again by themselves afterwards.");
  if (s?.enabled && !s.lastVerified && !s.pending && !scheduleNeedsReview(s.phase)) attention.push(input.words?.noCheckedShort ?? "No checked backup recorded. Use Back up now.");
  if (s?.schedule.preUpgrade && s.preUpgradeSupported !== true) attention.push("Pre-upgrade backups are unavailable in this app.");
  if (s?.lastAttempt === "closed" && s.lastClosedResult?.status === "needs-review") attention.push("The last backup taken while Murage was closed needs review.");
  // Linux runs the closed-app backup in your desktop session; with nobody
  // signed in there is no display for it, and it waits instead of crashing.
  else if (s?.lastAttempt === "closed" && s.lastClosedResult?.status === "unavailable" && s.lastClosedResult.reason === "capability-unavailable") attention.push("A backup was due while Murage was closed, but it couldn't start because you weren't signed in to your desktop. It runs the next time you are, or when you open Murage.");
  if (input.closedStale) attention.push("Background job status couldn't be refreshed.");
  if (input.closed?.state === "disabled-removal-pending") attention.push("Removing the background job still needs attention.");
  else if (s?.schedule.closedApp === true && closedVolumeSentence(input.closed?.blocked)) attention.push(closedVolumeSentence(input.closed?.blocked)!);
  else if (s?.lastClosedResult?.status === "unavailable" && s.lastClosedResult.reason === "volume-unreadable") attention.push(CLOSED_VOLUME_SENTENCES.app);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "app-file-shared") attention.push(closedAppFileSharedReason(input.closed.appFile, input.pageMode));
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "job-wont-run") attention.push(CLOSED_JOB_WONT_RUN_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "app-moved") attention.push(input.pageMode === "simple" ? input.words?.appMovedShort ?? CLOSED_JOB_MOVED_REASON_SIMPLE : CLOSED_JOB_MOVED_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "job-outdated") attention.push(CLOSED_JOB_OUTDATED_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.state !== "installed") attention.push("Backing up while Murage is closed isn't set up yet.");
  if (input.remoteStale) attention.push("Off-site status needs a refresh.");
  if (input.remoteFailure) attention.push(input.remoteFailure);
  if (r?.pending) attention.push("Off-site work is in progress.");
  if (r?.supported && (r.state === "needs-review" || r.state === "initializing")) attention.push("The off-site copy needs review.");
  if (r?.serverCheck === "host-key-changed") attention.push("The off-site server's identity changed since you trusted it. Off-site copies are refused until you check it.");
  if (r?.serverCheck === "key-refused") attention.push("The off-site server did not accept Murage's key. Add the key to the server again.");
  if (r?.automaticUpload?.state === "waiting") attention.push(input.words?.remoteWaiting ?? "Murage could not confirm the off-site copy. It will try again while open.");
  else if (r?.lastUpload?.state === "needs-review") attention.push("The last off-site upload needs review.");
  if (r?.lastUpload?.lockRelease === "unconfirmed") attention.push("Your storage provider didn't confirm the off-site lock was released.");
  if (r?.automaticUpload?.state === "needs-review") attention.push(input.words?.autoPaused ?? "Automatic off-site uploads are paused for review.");
  if (r?.retention && r.retention.state !== "complete") attention.push("Cleaning up old off-site copies needs review.");
  // What the last verified backup left out: listed, never a failure.
  const skipped = s?.lastVerified ? backupSkippedLines(s.lastSkipped) : [];
  return { last, schedule, offsite, attention: withoutRepeats(attention), ...(skipped.length ? { skipped } : {}) };
}

/** Optional bridge methods a newer desktop app may offer. Feature-detected:
 * an older app simply does not show the buttons. */
/** `refused` carries an expected refusal code (a name that already exists, a
 * folder that is not allowed) as a value, so the desktop app does not log it
 * as a crash. */
export type RecoveryKeyResult = { cancelled: true } | { saved: true; label: string; publicKey: string } | { refused: string };
export type BackupModeBridge = NonNullable<NonNullable<Window["muragebox"]>["backup"]> & { createRecoveryKey?(): Promise<RecoveryKeyResult>; saveRecoveryKeyCopy?(): Promise<RecoveryKeyResult>;
  recoveryKeyCloudNotice?(): Promise<unknown>; moveRecoveryKey?(): Promise<unknown>; keepRecoveryKeyHere?(): Promise<unknown> };

// eslint-disable-next-line no-control-regex -- a name with control characters is refused
const shownName = (input: unknown) => typeof input === "string" && input.trim() && input.length <= 255 && !/[\x00-\x1f\x7f]/.test(input) ? input : null;
/** A recovery key an earlier release left in a folder that syncs to the cloud
 * (0.1.60 put it in Documents, which OneDrive can hold): the service's name
 * and the file's name only, or null. */
export function cloudKeyNotice(value: unknown): { provider: string; label: string } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const provider = shownName(v.provider), label = shownName(v.label);
  return provider && label ? { provider, label } : null;
}
export function cloudKeyNoticeText(notice: { provider: string; label: string }): { title: string; detail: string } {
  return {
    title: `Your recovery key is in a folder that syncs to ${notice.provider}.`,
    detail: `That puts a copy of ${notice.label}, the one thing that opens your backups, in your ${notice.provider} account. Move keeps it on this computer only, and your backups keep working. Keep here leaves it where it is.`,
  };
}
/** What Move says once the key is off the synced folder. A refusal is thrown
 * as its code; a malformed answer is not a success. */
export function cloudKeyMoved(value: unknown): string {
  if (!value || typeof value !== "object") throw Error("Invalid recovery key result");
  const v = value as Record<string, unknown>;
  if (v.refused !== undefined) {
    if (typeof v.refused !== "string" || !/^BACKUP_[A-Z_]{1,64}$/.test(v.refused)) throw Error("Invalid recovery key result");
    throw Error(v.refused);
  }
  const provider = shownName(v.provider), label = shownName(v.label), folder = shownName(v.folder);
  if (v.moved !== true || !provider || !label || !folder) throw Error("Invalid recovery key result");
  return v.oldRemoved === true
    ? `Your recovery key is now ${label} in ${folder}, on this computer only, and your backups use it. ${provider} may still keep the old file in its recycle bin: empty it there to remove it from the cloud.`
    : `Your recovery key is now ${label} in ${folder}, and your backups use it. The old file in ${provider} could not be removed: delete it there yourself.`;
}
/** What one act of setup reports back: the usual status, plus the key it made
 * for the person so the page can offer to keep a copy of it. */
export type BackupSetupResult = (BackupScheduleStatus | { cancelled: true }) & { created?: { label: string; publicKey: string | null; folder: string }; refused?: string };
export type BackupScheduleBridge = NonNullable<NonNullable<Window["muragebox"]>["backupSchedule"]> & { runNow?(revision: number): Promise<BackupScheduleStatus>; clearReview?(revision: number): Promise<BackupScheduleStatus>; setUp?(options?: { existingKey?: boolean } | { firstRun: true }): Promise<BackupSetupResult> };

/** Keeps only the label, the folder's own name and a well-formed public key
 * from a setup answer. A path or a secret is never carried into the page. */
export function createdKeyNote(value: unknown): { label: string; publicKey: string | null; folder: string } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  // eslint-disable-next-line no-control-regex -- a label with control characters is refused
  const text = (input: unknown) => typeof input === "string" && input.trim() && input.length <= 255 && !/[\x00-\x1f\x7f]/.test(input) ? input : null;
  const label = text(v.label), folder = text(v.folder);
  if (!label || !folder) return null;
  return { label, folder, publicKey: typeof v.publicKey === "string" && /^age1[02-9ac-hj-np-z]{50,100}$/.test(v.publicKey) ? v.publicKey : null };
}

/** Keeps only the display label and a well-formed age public key. Anything
 * else the host returns is dropped; a malformed answer is not a success. */
export function recoveryKeyResult(value: unknown): { cancelled: true } | { saved: true; label: string; publicKey: string | null } {
  if (!value || typeof value !== "object") throw Error("Invalid recovery key result");
  const v = value as Record<string, unknown>;
  if (v.cancelled === true) return { cancelled: true };
  if (v.refused !== undefined) {
    if (typeof v.refused !== "string" || !/^BACKUP_[A-Z_]{1,64}$/.test(v.refused)) throw Error("Invalid recovery key result");
    throw Error(v.refused);
  }
  // eslint-disable-next-line no-control-regex -- a label with control characters is refused
  if (v.saved !== true || typeof v.label !== "string" || !v.label.trim() || v.label.length > 255 || /[\x00-\x1f\x7f]/.test(v.label)) throw Error("Invalid recovery key result");
  const publicKey = typeof v.publicKey === "string" && /^age1[02-9ac-hj-np-z]{50,100}$/.test(v.publicKey) ? v.publicKey : null;
  return { saved: true, label: v.label, publicKey };
}

export const SETUP_FIRST_BACKUP_RUNNING = "Taking your first backup now. Murage closes and reopens its own window to do it, and comes back by itself.";
/** A pre-update backup ticked before setup, in an app that cannot take one. */
export const SETUP_NO_PRE_UPGRADE = "Backing up before an in-app update is not available in this app, so daily backups are on without it.";
export const SETUP_NO_FIRST_BACKUP = "Daily backups are on, but this desktop app can't take the first one for you. Use Back up now so you actually have a backup, and keep a copy of your recovery key.";
/** A first backup that could not start. Never phrased so it reads as though a
 * backup exists: the whole point of taking one during setup is that "backups
 * are on" and "I have a backup" stop being different things. */
export function firstBackupError(cause: unknown, waiting?: readonly BackupWaitingBot[]): string {
  if (waiting?.length) return `Daily backups are on, but nothing has been backed up yet. ${backupWaitingSentence(waiting, "manual")}`;
  return `Daily backups are on, but the first backup couldn't start. ${runNowError(cause)} Nothing has been backed up yet. Use Back up now when you can.`;
}
const waitingOnYou = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause ?? "")).includes("BACKUP_WAITING_ON_YOU");

/** What one act of setup did, for the page to react to. */
export type BackupSetupOutcome =
  | { state: "cancelled" }
  | { state: "needs-schedule" }
  | { state: "capturing" }
  | { state: "scheduled" }
  | { state: "no-first-backup" }
  | { state: "first-backup-failed"; message: string };

export interface BackupSetupSteps {
  applyStatus(next: BackupScheduleStatus): void;
  createdKey(note: { label: string; publicKey: string | null; folder: string }): void;
  notice?(text: string): void;
  active?(): boolean;
}

/** Setting up backups, end to end: choose the folder (one dialog in the
 * desktop app), take the key Murage wrote, turn the schedule on, and then
 * TAKE THE FIRST BACKUP.
 *
 * The last step is the point. Before it, finishing setup left a schedule with
 * nothing behind it and a page that said "No verified backup on this computer
 * yet" — which reads as success and protects nobody. The confirmation the
 * person already answered in the desktop dialog is the consent for this: it is
 * exactly where they agree to Murage closing and reopening its own window to
 * take a backup, so no second question is asked here.
 *
 * Hard failures throw, so the page shows them where every other schedule
 * failure appears. */
export async function completeBackupSetup(bridge: BackupScheduleBridge, options: { existingKey?: boolean } | { firstRun: true } | undefined, steps: BackupSetupSteps, pending?: Partial<Pick<ScheduleDraft, "preUpgrade" | "time">>): Promise<BackupSetupOutcome> {
  if (!bridge.setUp) throw Error("BACKUP_UNAVAILABLE");
  const answer = await bridge.setUp(options);
  if (steps.active?.() === false) return { state: "cancelled" };
  // The desktop app answers an expected refusal (a name already taken, a
  // folder that may not hold the key) as a value so it is not logged as a
  // crash. It is still a failure here.
  const refused = (answer as { refused?: unknown }).refused;
  if (refused !== undefined) {
    if (typeof refused !== "string" || !/^BACKUP_[A-Z_]{1,64}$/.test(refused)) throw Error("INVALID_BACKUP_SETUP_RESULT");
    throw Error(refused);
  }
  const note = createdKeyNote((answer as { created?: unknown }).created);
  if (note) steps.createdKey(note);
  if ("cancelled" in answer && answer.cancelled === true) {
    steps.notice?.(note ? `Setup was cancelled, so nothing was turned on. Your recovery key ${note.label} was made and left in ${note.folder}.` : "Setup cancelled. Nothing was changed.");
    return { state: "cancelled" };
  }
  const next = answer as BackupScheduleStatus;
  steps.applyStatus(next);
  const saved = scheduleDraft(next.schedule);
  // Turn off keeps the saved schedule, including "Also back up when Murage is
  // closed". Choosing a different folder after that came back here with
  // closedApp still set: sent without its permission the host refused it, and
  // where the background job had gone the choice was dropped, so either way
  // daily backups stayed off. Setup is always a first setup: closed-app
  // backups start off, and the person ticks them again, with their own
  // permission, if they want them.
  // "Back up before installing an in-app update", ticked under Advanced before
  // this first setup, is the person's choice and is kept (0.1.61 final check
  // D5: it was dropped). Where this app cannot take one, setup says so.
  const preUpgradeRefused = pending?.preUpgrade === true && next.preUpgradeSupported !== true;
  const preUpgrade = pending?.preUpgrade !== undefined && !preUpgradeRefused ? pending.preUpgrade : saved.preUpgrade || (next.revision === 0 && next.preUpgradeSupported === true);
  const choice = enabledSchedule({ ...saved, preUpgrade, closedApp: false, time: pending?.time?.trim() || saved.time.trim() || DEFAULT_BACKUP_TIME }, next, true);
  if (!choice) { steps.notice?.("Backup folder and recovery key saved. Choose a time below, then turn on daily backups."); return { state: "needs-schedule" }; }
  const enabled = await bridge.configure(next.revision, { ...choice, allowIdleRestart: true });
  steps.applyStatus(enabled);
  if (!enabled.enabled) { steps.notice?.("Settings saved; daily backups are still off."); return { state: "needs-schedule" }; }
  // The page shows the latest notice: the refused choice rides on each.
  const refusedNote = preUpgradeRefused ? ` ${SETUP_NO_PRE_UPGRADE}` : "";
  // First run (MAIN 2026-12-07, q1025-firstrunbackup): the closing card sets
  // backups up, but takes no backup there and then. Every in-app backup closes
  // and reopens the window, and this setup skips the dialog where the person
  // agrees to that. The desktop waits for setup to end and the owner to be idle.
  if (options && "firstRun" in options) return { state: "scheduled" };
  if (!bridge.runNow) { steps.notice?.(SETUP_NO_FIRST_BACKUP + refusedNote); return { state: "no-first-backup" }; }
  steps.notice?.(SETUP_FIRST_BACKUP_RUNNING + refusedNote);
  try { steps.applyStatus(await bridge.runNow(enabled.revision)); }
  // The schedule stays on — it is correctly configured — but nothing here may
  // claim a backup exists.
  catch (cause) {
    // Name who the first backup is waiting for; the status carries it.
    let waiting: readonly BackupWaitingBot[] | undefined;
    if (waitingOnYou(cause)) try { const now = await bridge.status(); steps.applyStatus(now); waiting = now.heldBy?.bots; } catch { /* the plain sentence below still says what to do */ }
    return { state: "first-backup-failed", message: firstBackupError(cause, waiting) + refusedNote };
  }
  return { state: "capturing" };
}

/** "Back up now" failures: the three named cases, then the existing schedule
 * messages, which stay generic for anything unrecognised. */
export function runNowError(cause: unknown, options: { folderName?: string } = {}): string {
  const code = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (code.includes("BACKUP_WORK_ACTIVE")) return "Finish or stop current work first.";
  if (code.includes("BACKUP_WAITING_ON_YOU")) return "A bot is waiting for your answer. Answer it, or end that run, then back up again.";
  if (code.includes("BACKUP_BUSY")) return "A backup is already running.";
  // 1.0.20 (Mac): a start that never settled used to show nothing at all.
  if (code.includes("BACKUP_START_STALLED")) return "Back up now didn't start within 2 minutes, so nothing has been backed up yet. If Murage closes by itself, the backup is going ahead. If not, quit Murage, open it again and choose Back up now.";
  // Never phrase this as something the person does. The old wording — "Turn on
  // daily backups once to allow Murage to close and reopen the window" — was
  // read as an instruction and Murage was quit during a live recovery.
  if (code.includes("BACKUP_SCHEDULE_CONSENT_REQUIRED")) return "Backups aren't switched on yet. Turn them on first: Murage takes a backup by closing and reopening its own window, and Murage does that itself, so you never need to quit it.";
  return scheduleError(cause, options);
}

/** Recovery-key failures (creating one, or saving a copy), named by the host's error code. Unknown
 * codes stay generic and never echo host text. */
export function recoveryKeyError(cause: unknown, fallback = "The recovery key could not be created. Nothing was changed. Try again."): string {
  const code = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const messages: [string, string][] = [
    ["BACKUP_RECOVERY_KEY_MUST_BE_INDEPENDENT", "Save the recovery key outside the Murage data folder. Nothing was saved."],
    ["BACKUP_RECOVERY_KEY_INSIDE_DESTINATION", "Save the recovery key outside your backup folder. Nothing was saved."],
    ["BACKUP_RECOVERY_KEY_EXISTS", "A file with that name already exists. Choose a new name; nothing was replaced."],
    ["BACKUP_RECOVERY_KEY_UNKNOWN", "Murage doesn't know where your recovery key is in this window. Open Backups again, then save the copy."],
    ["BACKUP_RECOVERY_KEY_LOCATION_INVALID", "That location can't be used. Choose another folder; nothing was saved."],
    ["BACKUP_RECOVERY_KEY_WRITE_FAILED", "The key could not be written or checked, so nothing was saved. Try again."],
    ["BACKUP_RECOVERY_KEY_UNVERIFIED", "The key could not be written or checked, so nothing was saved. Try again."],
    ["BACKUP_RECOVERY_KEY_MOVE_INCOMPLETE", "Your recovery key was not moved, and Murage couldn't confirm that daily backups can still use their key. If daily backups are on, turn them off, then choose a different folder in Backups to start again with a new key. Keep the old key file if you still have it: it opens your earlier backups."],
    ["BACKUP_BINDINGS_UNAVAILABLE", "Backup settings can't be read right now. Refresh status, then try again."],
    ["BACKUP_BUSY", "A backup is running. Try again when it finishes."],
    ["BACKUP_UNAVAILABLE", "Recovery keys can't be created in this app. A supported desktop app is required."],
  ];
  for (const [key, message] of messages) if (code.includes(key)) return message;
  return fallback;
}

// ---------------------------------------------------------------------------
// First run: a local backup is on from the start, and setup ends verified.
// ---------------------------------------------------------------------------

/** The checked receipt belongs to the folder and key backups use NOW. A
 * receipt from before the folder or key changed proves nothing about them. */
export function backupReceiptCurrent(status: BackupScheduleStatus | null | undefined): boolean {
  const r = status?.lastVerified, refs = status?.refs, schedule = status?.schedule;
  return Boolean(r && refs && schedule
    && r.installationRef === refs.installationRef && r.destinationRef === refs.destinationRef
    && schedule.installationRef === refs.installationRef && schedule.destinationRef === refs.destinationRef && schedule.recoveryRef === refs.recoveryRef);
}

/** Backups are on, a folder and key stand behind them, and a backup of that
 * folder with that key has run and been checked. Anything less is
 * configured, not protected. */
export function backupSetupVerified(status: BackupScheduleStatus | null | undefined): boolean {
  return Boolean(status?.supported && status.enabled && backupReceiptCurrent(status));
}

/** An enabled schedule alone does not mean the first backup can run. */
export function firstRunBackupReady(status: BackupScheduleStatus): boolean {
  return status.supported && status.enabled && !status.pending && !status.relaunchBlocked && !status.restoreDeferred
    && !status.error && !status.heldBy && !status.waiting && !status.captureFailure
    && (!status.binding || status.binding === "current")
    && ["idle", "returned", "local-verified", "skipped", "upgrade-complete", "upgrade-cancelled"].includes(status.phase);
}

/** "scheduled": backups are on and the first one waits for an idle spell.
 * "off": the person chose to keep backups off. "not-first-run": this data
 * folder has had backups before, so the first run leaves them as they are.
 * "unsupported": backups cannot run on this computer yet while setup still
 * waits on this step. */
export type FirstRunBackupResult = "attention" | "scheduled" | "verified" | "unverified" | "cancelled" | "unavailable" | "off" | "not-first-run" | "unsupported";

export const FIRST_RUN_BACKUP_COPY = {
  get working() { return t("settings.l5.firstRun.working"); },
  get scheduled() { return t("settings.l5.firstRun.scheduled"); },
  verified: "Your first backup ran and was checked. Backups stay on and run every day.",
  unverified: "Backups are on, but the first one has not been checked yet. Try again, or use Back up now in Settings, under Backups.",
  failed: "The first backup did not go through. Try again, or use Back up now in Settings, under Backups.",
  tryAgain: "Try again",
  cancelled: "Nothing was changed. Try again to turn backups on, or do it any time in Settings, under Backups.",
  keptKey: "Keep your recovery key where only you can reach it. Without it a backup cannot be opened, not even by us.",
} as const;

/**
 * The first-run backup step, run when the closing card mounts. It turns a
 * local backup on and answers "scheduled": the desktop starts the first backup
 * when idle, never from here (MAIN 2026-12-07). "verified" only once a
 * checked backup of the folder and key in use is there.
 * A window that reopened mid-backup (the backup closes and reopens it) picks
 * up where it left off: it never sets up twice, and it does not answer
 * "verified" until the receipt is there.
 */
export async function ensureFirstRunBackup(
  bridge: BackupScheduleBridge,
  steps: BackupSetupSteps,
  options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; reason?: (text: string) => void } = {},
): Promise<FirstRunBackupResult> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? 2000, waitMs = options.waitMs ?? 5 * 60_000;
  let status = await bridge.status();
  for (let waited = 0; status.checking && waited < waitMs && steps.active?.() !== false; waited += pollMs) {
    await sleep(pollMs);
    if (steps.active?.() === false) return "cancelled";
    status = await bridge.status();
  }
  if (steps.active?.() === false) return "cancelled";
  // Backups cannot run on this computer yet, but setup still waits on this
  // step: the card stays, with Try again and Keep backups off.
  if (!status.supported) return status.firstRun?.owed === true ? "unsupported" : "unavailable";
  // A first run that already ended stays ended: reopening this card never
  // turns backups back on, replaces the folder or key, or starts a backup.
  if (!status.enabled && status.firstRun?.completed === "off") { steps.applyStatus(status); return "off"; }
  if (status.enabled && !status.pending && !firstRunBackupReady(status)) { steps.applyStatus(status); return "attention"; }
  // "verified" is the desktop's answer for the folder and key in use now,
  // checked again here against the same bindings: never a record from before.
  if (status.firstRun?.completed === "verified" && backupSetupVerified(status)) { steps.applyStatus(status); return "verified"; }
  const finish = async (): Promise<FirstRunBackupResult> => {
    // The desktop re-checks the receipt and the archive before it records
    // setup as finished; an older app without the record answers as before.
    if (!bridge.finishFirstRun) return "verified";
    try { steps.applyStatus(await bridge.finishFirstRun("verified")); return "verified"; }
    catch { options.reason?.(FIRST_RUN_BACKUP_COPY.unverified); return "unverified"; }
  };
  if (backupSetupVerified(status)) { steps.applyStatus(status); return finish(); }
  if (!status.enabled) {
    // Only the desktop knows whether this data folder has ever had backups.
    if (status.firstRun?.eligible !== true) { steps.applyStatus(status); return "not-first-run"; }
    const outcome = await completeBackupSetup(bridge, { firstRun: true }, steps);
    if (outcome.state === "cancelled") return "cancelled";
    if (outcome.state === "first-backup-failed") { options.reason?.(outcome.message); return "unverified"; }
    if (outcome.state === "no-first-backup") { options.reason?.(SETUP_NO_FIRST_BACKUP); return "unverified"; }
    if (outcome.state === "scheduled") return "scheduled";
    if (outcome.state !== "capturing") { options.reason?.(FIRST_RUN_BACKUP_COPY.unverified); return "unverified"; }
    status = await bridge.status();
  } else if (!status.pending) {
    // On, with no checked backup yet: the first one runs on its schedule, not
    // here (no backup restart from the closing card).
    steps.applyStatus(status); return "scheduled";
  }
  for (let waited = 0; waited <= waitMs; waited += pollMs) {
    if (steps.active?.() === false) return "cancelled";
    steps.applyStatus(status);
    if (!status.pending && !firstRunBackupReady(status)) return "attention";
    if (backupSetupVerified(status)) return finish();
    await sleep(pollMs);
    try { status = await bridge.status(); } catch { /* the next read decides */ }
  }
  options.reason?.(FIRST_RUN_BACKUP_COPY.unverified);
  return "unverified";
}

/** "today at 02:03", "yesterday at 02:03", "Thursday at 02:03", or "on 4 November 2026 at 02:03": the backup's own time, by
 * this computer's calendar and clock. */
export function backupWhen(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return "at a time Murage can't read";
  const at = new Date(ms), time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const midnight = (value: number) => { const day = new Date(value); return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()); };
  const days = Math.round((midnight(now) - midnight(ms)) / 86_400_000);
  const day = days === 0 ? "today" : days === 1 ? "yesterday" : days > 1 && days < 7 ? at.toLocaleDateString("en-GB", { weekday: "long" })
    : `on ${at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`;
  return `${day} at ${time}`;
}

export function settingsCheckWhen(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms), now = new Date(), locale = localeCode();
  const day = date.toDateString() === now.toDateString()
    ? new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day")
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${day}, ${formatClock(date)}`;
}
const things = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** A checked backup older than this is not "all good" any more, whatever the schedule or the time to catch up says. */
export const BACKUP_STALE_MS = 2 * 24 * 60 * 60_000;
/** The last checked backup is older than two days, or the next daily time after it has passed and so has the time to catch up.
 * Not known counts as passed. */
export const backupOverdue = (status: Pick<BackupScheduleStatus, "dueBy" | "lastVerified">, now: number): boolean => !(status.lastVerified && now - status.lastVerified.verifiedAt <= BACKUP_STALE_MS && typeof status.dueBy === "number" && now <= status.dueBy);
export type BackupDoubt = "page" | "off" | "receipt" | "installation" | "folder" | "key" | "binding" | "file" | "after" | "time" | "list";
/** THE rule of the green sign: the first question without a positive answer, or null when every one has it.
 *
 * Can Murage back up here, and is the page's status fresh; are backups on; is there a checked backup; does it belong to
 * this installation, this folder and this key as set now, and are those three still what they were; is its file there now;
 * is it the newest attempt of any kind, with nothing open; is it not from the future, and no daily one overdue since; was
 * the left-out list really read, and is it empty or harmless. An answer that is missing, unreadable or new to this page is
 * not a yes. Health asks this same function. */
export function backupDoubt(status: BackupScheduleStatus | null, now: number = Date.now(), page: { stale?: boolean; unavailable?: boolean } = {}): BackupDoubt | null {
  if (!status || page.stale || page.unavailable || status.supported !== true || status.relaunchBlocked) return "page";
  if (status.enabled !== true) return "off";
  const last = status.lastVerified, refs = status.refs, schedule = status.schedule;
  const same = (one: string | undefined, other: string | undefined) => typeof one === "string" && one !== "" && one === other;
  if (!last) return "receipt";
  if (!same(refs?.installationRef, last.installationRef) || !same(refs?.installationRef, schedule?.installationRef)) return "installation";
  if (!same(refs?.destinationRef, last.destinationRef) || !same(refs?.destinationRef, schedule?.destinationRef)) return "folder";
  // The receipt holds no key: the desktop app drops it when another key is chosen, so the schedule's key is the backup's.
  if (!same(refs?.recoveryRef, schedule?.recoveryRef)) return "key";
  if (status.binding !== "current") return "binding";
  if (status.file !== "there") return "file";
  const settled = ["idle", "returned", "local-verified", "upgrade-complete", "upgrade-cancelled"].includes(status.phase);
  if (status.lastAttempt !== "succeeded" || !settled || status.error || status.captureFailure || status.waiting || status.heldBy || status.restoreDeferred) return "after";
  if (!Number.isFinite(last.verifiedAt) || last.verifiedAt > now || backupOverdue(status, now)) return "time";
  if (!backupListRead(status.lastSkipped) || backupLeftOut(status.lastSkipped)?.calm === false) return "list";
  return null;
}

export interface BackupHead {
  title: string; lines: string[];
  /** What the person can do, when the sentence itself does not say it. */
  todo?: string;
  /** The green sign: backupDoubt has none. */
  verified: boolean;
  tone: "ok" | "warning" | "need" | "neutral";
}
/** The first block of the Backups page: one sentence with the backup's own time, or what stops backups.
 *
 * Green ("ok") only when backupDoubt has no doubt; otherwise the block says which question is open. "Checked" is what
 * happened when the backup was made: nothing reads the file again, so an older one is only "last checked". */
export function backupHeadline(status: BackupScheduleStatus | null, now: number = Date.now(), page: { stale?: boolean; unavailable?: boolean; simple?: boolean; words?: ReturnType<typeof backupWords> } = {}): BackupHead {
  const doubt = backupDoubt(status, now, page);
  const say = (tone: BackupHead["tone"], title: string, lines: (string | false | null | undefined)[] = [], todo?: string): BackupHead => ({ title, lines: lines.filter((line): line is string => Boolean(line)), tone, verified: tone === "ok", ...(todo ? { todo } : {}) });
  if (page.unavailable) return say("neutral", "Backups need the Murage desktop app.");
  // A receipt whose time can't be read has no "when" to say.
  const last = status?.lastVerified, when = last && Number.isFinite(last.verifiedAt) ? backupWhen(last.verifiedAt, now) : "";
  const w = page.words;
  const gone = status?.file === "gone", missing = w?.fileGone ?? "Its file is not in the backup folder any more.";
  const checkedAt = when && (w && last ? w.last.replace("{when}", new Date(last.verifiedAt).toLocaleString(localeCode())) : `Last checked ${when}.`);
  const checked = checkedAt && (gone ? `${checkedAt} ${missing}` : checkedAt);
  const past = when && !gone ? `${checked} ${w?.warn ?? "Murage can't tell whether that copy is still there."}` : checked;
  if (page.stale) return say("warning", "Murage couldn't refresh the backup status.", [status && "This is the last state it confirmed.", checked]);
  if (!status) return say("neutral", "Checking backups.");
  if (!status.supported) return status.unavailable ? say("need", "Backups can't run right now.") : status.checking ? say("neutral", "Checking backups.", ["Murage is still checking its backup tool."]) : say("neutral", "Backups need the Murage desktop app.");
  if (status.relaunchBlocked) return say("need", "Backups can't run on this computer as Murage is now.", [past]);
  const review = scheduleNeedsReview(status.phase);
  if (status.pending && review) return say("neutral", "Backing up now.", [checked]);
  const why = status.captureFailure?.code ?? status.error ?? "";
  const changed = () => say("need", "Backups stopped: the folder, the key or Murage's data is not what it was at set-up.", ["Murage can't tell which of these changed.", past],
    `${review ? "Choose Clear and try again, turn" : "Turn"} daily backups off, then choose Use a key I already have. Pick the same folder and key.`);
  if (why.includes("BACKUP_WINDOWS_SIZE_LIMIT")) return say("need", scheduleError(why), [past]);
  if (why.includes("BACKUP_REFERENCE_CHANGED")) return changed();
  if (status.captureFailure?.code === "DATABASE_INTEGRITY_FAILED") return say("need", "The last backup was not made: Murage's chat data failed its own check.", ["Murage does not copy data it can't trust into a backup.", past], "Save a diagnostics file in Settings, About and updates, and send it to support.");
  if (review && status.retryAt !== undefined) return say("warning", t("settings.backups.unfinished"), [t("settings.backups.retryAt", { time: new Date(status.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }), past]);
  if (review) return say("need", status.enabled ? "The last backup didn't finish, so daily backups are paused." : "The last backup didn't finish.", [w?.notStart ?? "Clearing does not start a backup.", past]);
  if (!status.enabled) return !last && !status.refs
    ? say("need", "Murage is not backing up your work.", [`Murage doesn't know whether there is a backup from before${page.simple ? "" : ", for example from another computer"}.`])
    : say("need", "Daily backups are off. Nothing new is being backed up.", [past]);
  if (status.binding === "changed") return changed();
  const folder = status.refs?.destinationLabel, putBack = `${folder ? `If the folder "${folder}"` : "If the folder"} is on a drive, connect it. If it was moved or renamed, put it back.`;
  if (status.waiting?.code === "BACKUP_RECOVERY_KEY_MISSING") return say("warning", t("settings.backups.waitForRecovery"), [past], backupWaitSentence(status.waiting, t));
  if (status.binding === "key-missing") return say("need", "Murage can't find the recovery key file.", ["Backups can't run without it.", past], "Put the key file back where it was.");
  const names = backupWaitingNames(status.heldBy?.bots ?? []), bots = names.length > 2 ? `${names.length} bots` : names.join(" and "), are = names.length > 1 ? "are" : "is";
  const skipped = status.phase === "skipped";
  if (bots && status.heldBy?.occasion === "manual") return say("warning", `The backup did not start: ${bots} ${are} waiting for your answer.`, ["It does not start by itself.", checked]);
  if (bots && !skipped) return say("warning", `Today's backup is waiting: ${bots} ${are} waiting for your answer.`, [checked]);
  if (status.restoreDeferred) return say("warning", "Scheduled backups are paused while a restore finishes.", ["They start again by themselves afterwards.", checked]);
  if (status.phase === "waiting") {
    const wait = status.waiting, size = backupSizeWords(wait?.neededBytes ?? 0);
    const whose = wait && backupWhen(wait.since, now).startsWith("today ") ? "Today's backup" : "A backup";
    // Only what is on the disk is known, not whether it is a drive of its own.
    const place = wait?.drive === "data" ? " on this computer's disk" : wait?.drive === "backup" ? " on the disk with your backup folder" : "";
    const next = wait && wait.nextAt > now ? `, next at ${new Date(wait.nextAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : ".";
    if (wait?.cause === "drive") return say("warning", `${whose} is waiting: Murage can't find the backup folder.`, [past, `It looks for the folder again by itself${next}`], `${putBack} The backup then starts by itself.`);
    if (wait?.cause === "space") return say("warning", `${whose} is waiting: not enough room${place}.`, [size && `It needs about ${size} more there.`, `Murage checks again by itself${next}`, checked]);
    return say("warning", wait?.cause === "busy" ? `${whose} is waiting: a file Murage needs was in use.` : wait?.cause === "interrupted" ? `${whose} is waiting: the last try was interrupted.` : `${whose} is waiting.`, [`Murage tries again by itself${next}`, checked]);
  }
  if (status.binding === "folder-missing") return say("need", "Murage can't find the backup folder.", [past], putBack);
  if (skipped) return say("warning", bots ? `The last daily backup was skipped: ${bots} ${are} waiting for your answer.` : "The last backup was skipped.", [checked, status.schedule.time && `The next one is daily at ${status.schedule.time}.`]);
  if (/BACKUP_(WORK_ACTIVE|HANDOFF_DEFERRED|BUSY)/.test(why)) return say("warning", "The last backup did not start: Murage was busy.", [checked]);
  const unsure = () => say("warning", "Murage can't tell whether the backup folder and key are still the same.", [past]);
  if (why.includes("BACKUP_BINDINGS_")) return unsure();
  if (why) return why.includes("BACKUP_DISK_FULL") ? say("need", "Not enough room to back up.", ["Murage has no retry planned.", checked], "Make some room, then press Back up now.") : say("need", "The last backup did not start or finish.", [past]);
  const attempt = status.lastAttempt, due = ["due", "waiting-idle", "waiting-backup-mode"].includes(status.phase);
  if (status.pending && (due || attempt === "failed" || attempt === "refused" || attempt === "closed")) return say("neutral", "Backing up now.", [checked]);
  const age = last ? now - last.verifiedAt : 0, overdue = last && backupOverdue(status, now);
  if (age < 0) return say("warning", "The last checked backup has a date in the future.", [checked, "Murage can't tell how old it is."], "Check this computer's date and time, then press Back up now.");
  // A backup from a version that kept no record of its attempts, or one that such a version made or tried since.
  if (attempt === "none" && when) return say("warning", `The last backup is from ${when.replace(/^on /, "")} and hasn't been checked.`, [gone && missing], "Press Back up now to make a new one that is checked.");
  if (overdue && age > BACKUP_STALE_MS) return say("need", `No checked backup for ${Math.floor(age / 86_400_000)} days.`, [checked, `Check that this computer is on at ${status.schedule.time ?? "the backup time"}.`, t("settings.backups.catchUp")]);
  if (due) return say("warning", "A backup was due and has not been made yet.", [checked]);
  if (attempt === "closed") return say("warning", "The last backup due while Murage was closed did not run.", [checked]);
  if (attempt === "failed") return say("need", "The last backup didn't finish, and Murage has made no new one since.", ["Clearing a message does not make a backup.", past], "Press Back up now.");
  if (attempt === "refused") return say("warning", "The last backup did not start, and Murage has made no new one since.", [past], "Press Back up now.");
  if (!last) return say("warning", "Backups are on. Murage has no checked backup on record.", ["It can't tell whether one was ever made.", `Every day at ${status.schedule.time ?? "?"}, on this computer.`]);
  if (!when) return say("warning", "Murage can't read when the last backup was made.", [], "Press Back up now to make a new one.");
  const made = `Checked when it was made · ${formatBackupSize(last.bytes)}`, next = "Changes since then go into the next backup.";
  const out = backupLeftOut(status.lastSkipped), again = "Turn daily backups off and on again, then press Back up now.";
  switch (doubt) {
    case null: return !out ? say("ok", `Backed up ${when}.`, [made, next])
      : say("ok", `Backed up ${when}.`, [`${made} · ${things(out.count, "thing")} left out`, out.count === 1 ? "It is of a kind that can be installed again." : `All ${out.count.toLocaleString("en")} are of a kind that can be installed again.`, next]);
    case "installation": return say("warning", "Murage can't tell whether the last checked backup is of the data it uses now.", [past], again);
    case "folder": return say("warning", "Murage can't tell whether the last checked backup is in the backup folder set now.", [past], again);
    case "key": return say("warning", "Murage can't tell whether the last checked backup opens with the key set now.", [past], again);
    case "binding": return unsure();
    case "file": {
      const madeAt = w ? checkedAt : `It was made ${when}.`;
      if (gone) return say("need", w?.fileGone ?? "The last backup's file is not in the backup folder any more.", [madeAt], w?.putBack ?? "Put it back if you moved it, or press Back up now to make a new one.");
      if (status.file === "changed") return say("need", w?.fileChanged ?? "The last backup's file is not the size it was when Murage made it.", [madeAt], w?.makeNew ?? "Press Back up now to make a new one.");
      return say("warning", w?.fileUnknown ?? "Murage can't tell whether the last backup's file is still there.", [checked]);
    }
    case "time": return say("warning", "A backup was due and has not been made yet.", [checked]);
    case "list": break;
    default: return say("warning", "Murage can't tell whether a later backup failed.", [checked], "Press Back up now to be sure.");
  }
  if (!out?.listed) return say("warning", `Backed up ${when}. Murage has no list of what was left out.`, [made, next]);
  if (out.messages === out.count - out.rebuildable) return say("warning", `Backed up ${when}, without ${things(out.messages, "message")}.`, [`Murage couldn't read ${things(out.messages, "message")}, so ${out.messages === 1 ? "it is" : "they are"} not in this backup.`, made, next]);
  const files = out.notifications.length, others = out.other - files;
  const missingNotifications = out.notifications.includes("your notification settings") ? "your notification settings" : "Murage's notification defaults";
  const notificationLine = files ? `This backup leaves out ${missingNotifications}.` : "";
  const otherLine = !others ? ""
    : files ? `Murage also left out ${things(others, "other item")}.` : `Murage did not copy ${things(others, "item")}.`;
  return say("warning", `Backed up ${when}, with ${things(out.count, "thing")} left out.`, [
    [out.unreadable && `${out.unreadable} couldn't be read.`, notificationLine, otherLine, out.unlisted && `For ${out.unlisted.toLocaleString("en")} Murage has no reason listed.`].filter(Boolean).join(" "), made, next]);
}
/** What the last checked backup left out, in one line, for a block whose sentence is about something else. Null when the
 * list was read and is empty, or without a checked backup. */
export function backupLeftOutLine(status: BackupScheduleStatus | null | undefined): string | null {
  if (!status?.lastVerified) return null;
  if (!backupListRead(status.lastSkipped)) return "Murage has no list of what the last checked backup left out.";
  const out = backupLeftOut(status.lastSkipped);
  const warning = incompleteBackup(status.lastSkipped);
  if (warning) return out?.messages ? `${warning} That includes ${things(out.messages, "message")}.` : warning;
  return out && `The last checked backup left out ${things(out.count, "thing")}${out.messages ? `, among them ${things(out.messages, "message")}` : ""}.`;
}
/** The folder and key a restore may name: only while the desktop app says that they are the ones of this backup. Otherwise
 * why not, and the person chooses. */
export function backupRestoreMatch(status: Pick<BackupScheduleStatus, "refs" | "binding" | "file" | "lastVerified"> | null | undefined, stale = false, fileMoved?: string): string | null {
  const refs = status?.refs, last = status?.lastVerified, choose = "Choose the folder and the key you used then.";
  if (!stale && refs && last && (refs.destinationRef !== last.destinationRef || refs.installationRef !== last.installationRef || status.binding === "changed")) return `The backup folder, the key or Murage's data was changed since. ${choose}`;
  if (!stale && status?.binding === "folder-missing") return `Murage can't find the backup folder it used. ${choose}`;
  if (!stale && status?.binding === "key-missing") return `Murage can't find the key file it used. ${choose}`;
  if (!stale && (status?.file === "gone" || status?.file === "changed")) return fileMoved ?? "Murage can't find this backup as it was made in the backup folder. If you moved it, choose it where it is now.";
  return !stale && refs && status?.binding === "current" ? null : `Murage can't tell whether the backup folder and the key are still the same. ${choose}`;
}

export interface BackupFact { label: string; value: string; unknown: boolean; action?: "copy" | "key" }
/** What the green sign does not speak for, always beside it: a copy elsewhere and the key kept apart are "Murage doesn't
 * know" until something Murage confirmed says otherwise. */
export function backupFacts({ status, closed, remote, keyCopy, canSaveKey }: { status: BackupScheduleStatus; closed: BackupClosedStatus | null; remote: BackupRemoteStatus | null; keyCopy: string | null; canSaveKey: boolean }): BackupFact[] {
  const whileClosed = status.schedule.closedApp === true && closed?.supported === true && closed.state === "installed" && !closed.blocked;
  const uploaded = remote?.supported && remote.configured && remote.lastUpload?.state === "verified" && remote.lastUpload.jobId === status.lastVerified?.jobId;
  const DONT_KNOW = "Murage doesn't know";
  return [
    { label: "Next backup", value: `Daily at ${status.schedule.time ?? "?"}${whileClosed ? "" : ", only while Murage is open"}`, unknown: false },
    uploaded ? { label: "A copy somewhere else", value: `${remote.label ? `"${remote.label}" · ` : ""}this backup was uploaded and checked`, unknown: false }
      : { label: "A copy on another disk", value: DONT_KNOW, unknown: true, ...(remote?.supported && !remote.configured ? { action: "copy" as const } : {}) },
    keyCopy ? { label: "Recovery key kept apart", value: `A copy was saved as ${keyCopy}`, unknown: false }
      : { label: "Recovery key kept apart", value: DONT_KNOW, unknown: true, ...(canSaveKey ? { action: "key" as const } : {}) },
  ];
}

const OTHER_KINDS: Record<string, string> = {
  "linked-folder": "shortcuts to folders outside Murage's data", special: "things that are not ordinary files", unrecognised: "files Murage doesn't recognise",
  "file-limit": "things past the item limit of one backup", "too-deep": "things too many folders deep", "path-too-long": "things whose path is too long for another computer",
  "recovered-rows": "recovered database fragments", "vm-workspace": "Local VM folders",
};
export interface BackupLeftOutGroup { kind: "unreadable" | "other" | "rebuildable"; count: number; title: string; detail: string }
/** What was left out, in three groups by what is known, and the line under them. */
export function backupLeftOutView(skipped: unknown): { groups: BackupLeftOutGroup[]; total: string } | null {
  const out = backupLeftOut(skipped); if (!out) return null;
  const list = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const groups: BackupLeftOutGroup[] = [];
  if (out.unreadable) {
    const what = [out.messages && `${things(out.messages, "message")} in ${out.chats === 1 ? "one chat" : `${out.chats} chats`}`, out.unreadable > out.messages && things(out.unreadable - out.messages, out.messages ? "other item" : "item")].filter((part): part is string => Boolean(part));
    groups.push({ kind: "unreadable", count: out.unreadable, title: "Couldn't be read. Look at this", detail: `${list(what)}. Not in this backup. Still on this computer when it was made.` });
  }
  if (out.other) groups.push({ kind: "other", count: out.other, title: out.otherReasons.some(reason => ["file-limit", "too-deep", "path-too-long"].includes(reason)) ? "Murage didn't copy these" : "Murage doesn't copy this kind",
    detail: [out.notifications.length && "You may need to set up notifications again after a restore.",
      out.otherReasons.length && `${upper(list(out.otherReasons.map(reason => OTHER_KINDS[reason])))}. They stay where they are. If one matters, keep it where you keep your files.`].filter(Boolean).join(" ") });
  if (out.rebuildable) groups.push({ kind: "rebuildable", count: out.rebuildable, title: "Can be installed again", detail: `Installed packages and caches${out.rebuildableBots.length ? ` in ${list(out.rebuildableBots.map(name => `${name}'s`))} ${out.rebuildableBots.length === 1 ? "folder" : "folders"}` : ""}. After a restore they have to be installed again.` });
  return { groups, total: out.unlisted ? `${out.listed.toLocaleString("en")} of ${out.count.toLocaleString("en")} listed. Murage doesn't know why the other ${out.unlisted === 1 ? "one was" : `${out.unlisted.toLocaleString("en")} were`} left out.` : `All ${out.count.toLocaleString("en")} listed.` };
}

/** The file to look for in the recovery window, from the receipt: backups are named by their job. Null when it can't be told. */
export function backupFileName(receipt: BackupScheduleStatus["lastVerified"]): string | null {
  return receipt && /^[a-f0-9]{64}$/.test(receipt.jobId ?? "") ? `${receipt.jobId}.age` : null;
}
