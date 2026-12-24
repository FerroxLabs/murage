// Pure helpers for Settings → Backups. Everything here reads the status the
// existing bridges already return; nothing adds a call or relaxes a check.
import type { BackupRemoteStatus } from "../../server/backup-remote-host";
import { CLOSED_VOLUME_SENTENCES, closedVolumeSentence } from "../../shared/closed-volume-sentences.mjs";
import { DEFAULT_BACKUP_TIME, enabledSchedule, scheduleDraft, scheduleError, scheduleNeedsReview, schedulePhase } from "./backup-schedule-ui";
import { BACKUP_UNAVAILABLE_SENTENCES, backupWaitSentence, captureFailureSentence, type BackupTranslate } from "../../shared/backup-capture-failure.mjs";
import { t } from "@/lib/i18n";
import { backupSkippedLines } from "../../shared/backup-skipped.mjs";
import { backupWaitingSentence, type BackupWaitingBot } from "../../shared/backup-waiting";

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
export const CLOSED_JOB_MOVED_REASON_SIMPLE = "You opened Murage from a different app file, so backups run only while Murage is open. Tick \"Also back up when Murage is closed\" again to set it up here.";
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
export function closedJobBlockedReason(input: { bridge: boolean; closed: BackupClosedStatus | null; stale: boolean; setupFailed: boolean; pageMode?: "simple" | "advanced" }): string | null {
  const { bridge, closed, stale, setupFailed, pageMode } = input;
  if (!bridge || stale || !closed?.supported) return null;
  if (closed.state === "installed" || closed.state === "disabled-removal-pending") return null;
  if (closed.blocked === "data-folder-shared") return CLOSED_JOB_SHARED_FOLDER_REASON;
  if (closed.blocked === "app-file-shared") return closedAppFileSharedReason(closed.appFile, pageMode);
  if (closed.blocked === "job-wont-run") return CLOSED_JOB_WONT_RUN_REASON;
  if (closed.blocked === "app-moved") return pageMode === "simple" ? CLOSED_JOB_MOVED_REASON_SIMPLE : CLOSED_JOB_MOVED_REASON;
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
    if (r.lastUpload?.state === "verified") offsite += " · last copy verified";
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
    attention.push(schedulePhase(s.phase));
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
  if (s?.enabled && !s.lastVerified && !s.pending && !scheduleNeedsReview(s.phase)) attention.push("Daily backups are on, but no backup has been taken yet. Use Back up now to take the first one.");
  if (s?.schedule.preUpgrade && s.preUpgradeSupported !== true) attention.push("Pre-upgrade backups are unavailable in this app.");
  if (s?.lastClosedResult?.status === "needs-review") attention.push("The last backup taken while Murage was closed needs review.");
  // Linux runs the closed-app backup in your desktop session; with nobody
  // signed in there is no display for it, and it waits instead of crashing.
  else if (s?.lastClosedResult?.status === "unavailable" && s.lastClosedResult.reason === "capability-unavailable" && !(s.lastVerified && s.lastVerified.verifiedAt >= s.lastClosedResult.at)) attention.push("A backup was due while Murage was closed, but it couldn't start because you weren't signed in to your desktop. It runs the next time you are, or when you open Murage.");
  if (input.closedStale) attention.push("Background job status couldn't be refreshed.");
  if (input.closed?.state === "disabled-removal-pending") attention.push("Removing the background job still needs attention.");
  else if (s?.schedule.closedApp === true && closedVolumeSentence(input.closed?.blocked)) attention.push(closedVolumeSentence(input.closed?.blocked)!);
  else if (s?.lastClosedResult?.status === "unavailable" && s.lastClosedResult.reason === "volume-unreadable") attention.push(CLOSED_VOLUME_SENTENCES.app);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "app-file-shared") attention.push(closedAppFileSharedReason(input.closed.appFile, input.pageMode));
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "job-wont-run") attention.push(CLOSED_JOB_WONT_RUN_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "app-moved") attention.push(input.pageMode === "simple" ? CLOSED_JOB_MOVED_REASON_SIMPLE : CLOSED_JOB_MOVED_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.blocked === "job-outdated") attention.push(CLOSED_JOB_OUTDATED_REASON);
  else if (s?.schedule.closedApp === true && input.closed?.state !== "installed") attention.push("Backing up while Murage is closed isn't set up yet.");
  if (input.remoteStale) attention.push("Off-site status needs a refresh.");
  if (input.remoteFailure) attention.push(input.remoteFailure);
  if (r?.pending) attention.push("Off-site work is in progress.");
  if (r?.supported && (r.state === "needs-review" || r.state === "initializing")) attention.push("The off-site copy needs review.");
  if (r?.serverCheck === "host-key-changed") attention.push("The off-site server's identity changed since you trusted it. Off-site copies are refused until you check it.");
  if (r?.serverCheck === "key-refused") attention.push("The off-site server did not accept Murage's key. Add the key to the server again.");
  if (r?.lastUpload?.state === "needs-review") attention.push("The last off-site upload needs review.");
  if (r?.lastUpload?.lockRelease === "unconfirmed") attention.push("Your storage provider didn't confirm the off-site lock was released.");
  if (r?.automaticUpload?.state === "needs-review") attention.push("Automatic off-site uploads are paused for review.");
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
export async function completeBackupSetup(bridge: BackupScheduleBridge, options: { existingKey?: boolean } | { firstRun: true } | undefined, steps: BackupSetupSteps, pending?: { preUpgrade?: boolean }): Promise<BackupSetupOutcome> {
  if (!bridge.setUp) throw Error("BACKUP_UNAVAILABLE");
  const answer = await bridge.setUp(options);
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
  const preUpgrade = pending?.preUpgrade !== undefined && !preUpgradeRefused ? pending.preUpgrade : saved.preUpgrade;
  const choice = enabledSchedule({ ...saved, preUpgrade, closedApp: false, time: saved.time.trim() || DEFAULT_BACKUP_TIME }, next, true);
  if (!choice) { steps.notice?.("Backup folder and recovery key saved. Choose a time below, then turn on daily backups."); return { state: "needs-schedule" }; }
  const enabled = await bridge.configure(next.revision, { ...choice, allowIdleRestart: true });
  steps.applyStatus(enabled);
  if (!enabled.enabled) { steps.notice?.("Settings saved; daily backups are still off."); return { state: "needs-schedule" }; }
  // The page shows the latest notice: the refused choice rides on each.
  const refusedNote = preUpgradeRefused ? ` ${SETUP_NO_PRE_UPGRADE}` : "";
  // First run (MAIN 2026-12-07, q1025-firstrunbackup): the closing card sets
  // backups up, but takes no backup there and then. Every in-app backup closes
  // and reopens the window, and this setup skips the dialog where the person
  // agrees to that, so the first backup waits for the schedule like every
  // later one.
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

/** "scheduled": backups are on and the first one runs at its scheduled time.
 * "off": the person chose to keep backups off. "not-first-run": this data
 * folder has had backups before, so the first run leaves them as they are.
 * "unsupported": backups cannot run on this computer yet while setup still
 * waits on this step. */
export type FirstRunBackupResult = "scheduled" | "verified" | "unverified" | "cancelled" | "unavailable" | "off" | "not-first-run" | "unsupported";

export const FIRST_RUN_BACKUP_COPY = {
  working: "Setting up your backups and taking the first one",
  verified: "Your first backup ran and was checked. Backups stay on and run every day.",
  unverified: "Backups are on, but the first one has not been checked yet. Try again, or use Back up now in Settings, under Backups.",
  failed: "The first backup did not go through. Try again, or use Back up now in Settings, under Backups.",
  tryAgain: "Try again",
  cancelled: "Nothing was changed. Try again to turn backups on, or do it any time in Settings, under Backups.",
  keptKey: "Keep your recovery key where only you can reach it. Without it a backup cannot be opened, not even by us.",
} as const;

/**
 * The first-run backup step, run when the closing card mounts. It turns a
 * local backup on and answers "scheduled": the first backup runs at its
 * scheduled time, never from here (MAIN 2026-12-07). "verified" only once a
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
  // Backups cannot run on this computer yet, but setup still waits on this
  // step: the card stays, with Try again and Keep backups off.
  if (!status.supported) return status.firstRun?.owed === true ? "unsupported" : "unavailable";
  // A first run that already ended stays ended: reopening this card never
  // turns backups back on, replaces the folder or key, or starts a backup.
  if (status.firstRun?.completed === "off") { steps.applyStatus(status); return "off"; }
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
    steps.applyStatus(status);
    if (backupSetupVerified(status)) return finish();
    if (!status.pending && status.phase && scheduleNeedsReview(status.phase)) { options.reason?.(schedulePhase(status.phase)); return "unverified"; }
    await sleep(pollMs);
    try { status = await bridge.status(); } catch { /* the next read decides */ }
  }
  options.reason?.(FIRST_RUN_BACKUP_COPY.unverified);
  return "unverified";
}

/** A checked backup older than this is not "all good" any more, even with
 * daily backups on: the computer has missed at least one day. */
export const BACKUP_STALE_MS = 2 * 24 * 60 * 60_000;

/** The sentence under "Backups on" / "Backups off" on the Backups page.
 *
 * `tone` paints the dot: "ok" (green) only while daily backups are on AND the
 * last checked backup is at most two days old. Off, or older than that, is a
 * warning, whatever the last receipt says (1.0.20 owner walk: "Backups off"
 * beside a green dot and a fifteen-day-old backup). While backups are off the
 * one next step is the Set up card's "Turn on daily backups" button, directly
 * below this card; the headline does not draw a second one. */
export function backupHeadline(status: BackupScheduleStatus | null, now: number = Date.now(), formatTime: (ms: number) => string = (ms) => new Date(ms).toLocaleString()): { title: string; lines: string[]; verified: boolean; tone: "ok" | "warning" | "neutral" } {
  if (!status) return { title: "Checking backups", lines: [], verified: false, tone: "neutral" };
  if (!status.supported) return { title: "Backups need the desktop app", lines: [], verified: false, tone: "neutral" };
  const title = status.enabled ? "Backups on" : "Backups off";
  const lines: string[] = [];
  const last = status.lastVerified;
  const stale = Boolean(last && now - last.verifiedAt > BACKUP_STALE_MS);
  if (!status.enabled) lines.push("Daily backups are off, so nothing new is being backed up.");
  else if (stale) lines.push("The last backup is more than 2 days old. Check that this computer is on at the backup time, or use Back up now.");
  if (last) {
    const minutes = Math.max(0, Math.round((now - last.verifiedAt) / 60_000));
    const ago = minutes < 1 ? "just now" : minutes < 60 ? `${minutes} minute${minutes === 1 ? "" : "s"} ago` : minutes < 24 * 60 ? `${Math.round(minutes / 60)} hour${Math.round(minutes / 60) === 1 ? "" : "s"} ago` : formatTime(last.verifiedAt);
    lines.push(`Last backup ${ago}, checked and complete.`);
  } else if (status.enabled) lines.push("Waiting for the first backup to finish and be checked.");
  if (status.enabled) lines.push(`Every day at ${status.schedule.time ?? "?"}, on this computer.`);
  const ok = Boolean(status.enabled && last && !stale);
  return { title, lines, verified: ok, tone: ok ? "ok" : !status.enabled || stale ? "warning" : "neutral" };
}
