// DESIGN-BACKUP-SIMPLE-1026 r4 + A1 + A2 (owner: q1026-backupbuild; design: q1026-backupsimple; log gate wal-maintenance.ts: memv2-D,
// only its two exports are called). The server side of `runBackup(reason, folder)`: one run at a time in ONE child process, the
// status file `backup-status.json` in the control folder (S4), exactly one end record per run (S1b, RC-I), Stop, and the log
// yield (S1a). The app is never closed, restarted or put in a backup mode for it.
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, isAbsolute, sep } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import type { BackupChildJob, BackupChildMessage, BackupProof, BackupPruneJob, BackupPruneMessage } from "./backup-run-child.ts";
import { matchesProof, ourDailyName } from "./backup-run-child.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { RECOVERED_ROWS_NOTICE } from "../shared/backup-skipped.mjs";

export type BackupReason = "daily" | "manual" | "before-update" | "master";
export type BackupOutcome = "proven" | "not-proven" | "failed" | "yielded" | "slow-destination" | "stuck" | "stopped-by-owner" | "died";
export interface BackupSetup { on: boolean; folder: string; recipient: string; keyFile: string; /** S4: turned on at (FIRST vs LATE). */ since?: number }
export interface BackupRunRecord { id: string; reason: BackupReason; outcome: BackupOutcome; step: string; code?: string; at: number; file?: string; bytes?: number; leftOut?: string[]; leftOutCount?: number; rateMBs?: number;
  /** S2: the run only proved the day's NOT PROVEN file again (the key file was back). */ proof?: boolean }
export interface BackupStatus {
  setup?: BackupSetup;
  reported?: { sentence: string; at: number; code: string };
  /** Only daily archives we proved ourselves. Older status files grant no pruning rights. */
  pruneProofs?: Record<string, BackupProof>;
  lastProven?: { at: number; file: string; bytes: number; leftOut?: string[]; leftOutCount?: number };
  running?: { id: string; reason: BackupReason; step: string; at: number; pid?: number; pruneFailed?: boolean; folder?: string; claim?: string; claimId?: string; progress?: BackupProgress; /** S2: the NOT PROVEN file this run only proves. */ proof?: string };
  lastRun?: BackupRunRecord;
  /** Private to the control file. A run id alone cannot prove who created the file. */
  partial?: { id: string; folder: string; fileId: string; total: number; waitPid?: number };
  /** S7b: the last proven master backup, for its one sub-line (never the daily line, never the LATE rule). */
  lastMaster?: { at: number; file: string; bytes: number; folder: string; leftOut?: string[]; leftOutCount?: number };
  /** S1b: the one Inbox row a run says (the slow drive that stopped it, or a copy that needs over an hour); shown as `backupFailed`. */
  notice?: { sentence: string; at: number; code: "DRIVE_SLOW" | "DRIVE_LONG" | "LATE" | "UPGRADE_LOST"; run: string };
  /** S9: backups were on in 1.0.25 but the handoff was not a full setup (recorded once, at that start): the OFF line says so. */
  upgradeLost?: { at: number };
  /** S4 missed-day notice: when it was last said in this LATE stretch (a proven daily backup ends the stretch). */
  noticeSentFor?: { at: number };
  /** S3: when today's daily backup became due, and the automatic tries counted on that local date. */
  dueSince?: number;
  triesToday?: { day: string; n: number };
}
/** S1b: the line while writing to the drive, from each 2 minute window: the drive, the amount, the time left; `busy` = under the
 *  floor while the writer was not waiting on the drive ("going slowly because this computer is busy"). */
export interface BackupProgress { drive: string; written: number; total: number; rateMBs: number; leftMs?: number; busy?: boolean }

/** S1a: the copy starts under 32 MiB of un-copied log, yields at 128 MiB (before the 256 MiB half gate), waits at most 5 min to start. */
export const BACKUP_LOG_START_BYTES = 32 * 1024 * 1024;
export const BACKUP_LOG_YIELD_BYTES = 128 * 1024 * 1024;
export const BACKUP_LOG_START_WAIT_MS = 5 * 60_000;
/** S1b + A1.3: the copy to the drive is judged in 2 minute windows; two windows in a row under 5 MB/s while the writer waited on the
 *  drive for more than half of each stop the run as slow-destination (a drive that takes nothing is the same rule at 0 MB/s). */
export const BACKUP_FLOOR_BYTES_PER_S = 5_000_000;
const DRIVE_STEPS = new Set(["check", "space", "copying", "proof", "naming"]);
const floorWindowMs = () => (process.env.NODE_ENV === "test" && Number(process.env.MURAGE_TEST_BACKUP_WINDOW_MS)) || 120_000;
/** S1b: a copy projected over 60 minutes says so once, in one Inbox row. */
const longMs = () => (process.env.NODE_ENV === "test" && Number(process.env.MURAGE_TEST_BACKUP_LONG_MS)) || 3_600_000;
const aboutTime = (ms: number) => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`; };
const slowSentence = (drive: string, rateMBs: number) => `The backup drive ${drive} ${rateMBs > 0 ? `is too slow: it took ${rateMBs} MB/s and Murage needs at least 5` : "is not responding"}. This backup was stopped. Check the drive and its cable, or choose another backup folder.`;
/** S1b W16: progress is seen from OUTSIDE (a VACUUM INTO or quick_check cannot report): the server looks every 10 s; 5 minutes with no
 *  progress, counted only across looks on time (a look over 30 s late, a sleep, restarts the count), stops the run as stuck. quick_check
 *  moves no bytes, so it gets 2 minutes per GB of that database, at least the 5 minutes. */
const testMs = (name: string) => (process.env.NODE_ENV === "test" && Number(process.env[name])) || 0;
const lookMs = () => testMs("MURAGE_TEST_BACKUP_LOOK_MS") || 10_000;
const stuckMs = () => testMs("MURAGE_TEST_BACKUP_STUCK_MS") || 300_000;
const checkAllowMs = (bytes: number) => Math.max(stuckMs(), 120_000 * bytes / (testMs("MURAGE_TEST_BACKUP_GB_BYTES") || 1e9));
/** Total bytes of the files in local scratch, async (never blocks the server). Any change, up or down, is progress. */
async function scratchBytes(dir: string): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? await scratchBytes(p) : (await stat(p).catch(() => ({ size: 0 }))).size;
  }
  return n;
}

/** S3: one tick a minute. A due backup starts at the first tick where Murage is idle and the owner has sent nothing for 10 minutes,
 *  or anyway 6 hours after it became due (or after Murage started). After a run that did not end proven the next automatic try is
 *  at least 1 hour later, at most 4 automatic tries per local date. */
const tickMs = () => testMs("MURAGE_TEST_BACKUP_TICK_MS") || 60_000;
/** S8 + S1b: an update waits at most 30 minutes for its backup. */
const updateWaitMs = () => testMs("MURAGE_TEST_BACKUP_UPDATE_WAIT_MS") || 30 * 60_000;
export const BACKUP_QUIET_MS = 10 * 60_000;
export const BACKUP_RETRY_MS = 60 * 60_000;
export const BACKUP_FORCE_MS = 6 * 60 * 60_000;
export const BACKUP_TRIES_PER_DAY = 4;
/** S4: while LATE the missed-day notice is said again once every 7 days. */
export const BACKUP_NOTICE_REPEAT_MS = 7 * 24 * 60 * 60_000;
/** The calendar date in the computer's CURRENT time zone (read at every call, never saved with the setup). */
const localDay = (t: number) => { const d = new Date(t), p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
/** Test-only driven clock (NODE_ENV=test + MURAGE_TEST_BACKUP_CLOCK = a file holding epoch ms); otherwise the real time. */
const clock = () => { const f = process.env.NODE_ENV === "test" && process.env.MURAGE_TEST_BACKUP_CLOCK; if (f) { try { return Number(readFileSync(f, "utf8")); } catch { /* not written yet */ } } return Date.now(); };

/** S4: the states of the one status line, top to bottom (the first that holds is the line). */
export type BackupState = "OFF" | "RUNNING" | "LATE" | "NOT PROVEN" | "TRYING" | "GOOD, drive away" | "GOOD" | "FIRST";
/** S4: what one page view saw: the folder could not be reached (proves nothing either way), or the recorded proven backup when it is
 *  still there at its size, else none. */
export type BackupFolderLook = { reachable: false } | { reachable: true; proven: NonNullable<BackupStatus["lastProven"]> | null; checked: { at: number; file: string } };
const STEP_WORDS: Record<string, string> = { check: "checking the backup folder", listing: "listing the files", "package-import": "waiting for a package import", space: "checking the free space", snapshot: "copying the databases",
  "snapshot-rest": "copying the databases", cleaning: "cleaning the copy", archive: "packing the backup", copying: "copying to the backup drive",
  proof: "opening the backup with your key", naming: "naming the backup" };
const stepWords = (step: string) => STEP_WORDS[step] ?? step;
const dayNumber = (day: string) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) / 86_400_000;
const sizeWords = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
/** S1.2: a space need is rounded up and what the disk has rounded down, so the sentence never understates the gap. */
const spaceWords = (bytes: number, up: boolean) => { const r = up ? Math.ceil : Math.floor; return bytes >= 1e9 ? `${(r(bytes / 1e8) / 10).toFixed(1)} GB` : `${r(bytes / 1e6)} MB`; };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dateWords = (t: number) => { const d = new Date(t); return `${d.getDate()} ${MONTHS[d.getMonth()]}`; };
const whenWords = (t: number, now: number) => {
  const d = new Date(t), hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, ago = dayNumber(localDay(now)) - dayNumber(localDay(t));
  return `${ago === 0 ? "today" : ago === 1 ? "yesterday" : dateWords(t)} ${hm}`;
};
/** S4: the plain reason of a run that did not end proven, keyed by outcome, step and error class. Never blank. */
export function backupReason(r: BackupRunRecord, setup?: BackupSetup): string {
  const drive = setup ? basename(setup.folder) : "";
  if (r.outcome === "stopped-by-owner") return "stopped by you";
  if (r.outcome === "yielded") return "Murage was busy";
  if (r.outcome === "slow-destination") return r.rateMBs ? `the drive ${drive} is too slow (${r.rateMBs} MB/s)` : `the drive ${drive} is not responding`;
  if (r.outcome === "stuck") return `stopped while ${stepWords(r.step)} on ${DRIVE_STEPS.has(r.step) ? `the drive ${drive}` : "this computer"}`;
  if (r.outcome === "died" || r.code === "SERVER_CLOSED") return r.code === "SERVER_CLOSED" ? `Murage closed or crashed while ${stepWords(r.step)}` : `the backup stopped unexpectedly while ${stepWords(r.step)} (code ${r.code ?? "UNKNOWN"})`;
  if (r.code === "key-missing") return `the key file is not at ${setup?.keyFile ?? "its place"}`;
  if (r.outcome === "not-proven") return r.code && !/^[A-Z_]+$/.test(r.code) ? r.code : "the backup does not open with your key";
  if (r.code === "SOURCE_CHANGED") return "a file changed while Murage was copying it. Try again when the file is no longer changing";
  if (r.code === "ENOENT") return "the backup folder is not connected";
  const space = /^NO_SPACE_(DRIVE|LOCAL):(\d+):(\d+)$/.exec(r.code ?? "");
  if (space) return `it needs ${spaceWords(Number(space[2]), true)} free on ${space[1] === "DRIVE" ? `the drive ${drive}` : "this computer's disk"} and has ${spaceWords(Number(space[3]), false)}`;
  if (r.code === "ENOSPC") return `there is not enough space on ${DRIVE_STEPS.has(r.step) ? `the drive ${drive}` : "this computer"}`;
  if (r.code === "AGE_TOOL_MISSING" || r.code === "SPAWN_FAILED") return "the encryption tool did not start";
  if (r.code?.startsWith("DATABASE_UNREADABLE:")) return `Murage could not finish the backup while ${stepWords(r.step)}: the database ${r.code.slice("DATABASE_UNREADABLE:".length)} could not be read`;
  if (r.code === "UPDATE_WAIT") return "the update waited 30 minutes for this backup";
  return `Murage could not finish the backup while ${stepWords(r.step)} (code ${r.code ?? "UNKNOWN"})`;
}
/** S9 (O9): said in front of the OFF line and as one Inbox row when an upgrade could not carry backups that were on. */
const UPGRADE_LOST = "Backups were on before this update, but Murage could not read where they were saved.";
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** GitHub #50: a backup without the rows SQLite recovered says so wherever its result is told. */
const fragments = (r?: { leftOut?: string[]; leftOutCount?: number } | null) => {
  const count = r?.leftOutCount ?? r?.leftOut?.length;
  return { ...(count ? { leftOutCount: count } : {}), ...(r?.leftOut?.includes(RECOVERED_ROWS_NOTICE) ? { leftOut: [RECOVERED_ROWS_NOTICE] } : {}) };
};
const fragmentsLine = (r?: { leftOut?: string[]; leftOutCount?: number } | null) => {
  const { leftOutCount: count, leftOut } = fragments(r);
  return count ? ` This backup is not complete. ${count} ${count === 1 ? "item was" : "items were"} left out of Murage's data folder.${leftOut ? " " + RECOVERED_ROWS_NOTICE : ""}` : "";
};
/** S4: exactly one line for every status (the table is total; FIRST is every case no row above takes). */
export function backupHeadline(s: BackupStatus, look: BackupFolderLook, now: number): { state: BackupState; line: string } {
  const setup = s.setup;
  if (!setup?.on) return { state: "OFF", line: `${s.upgradeLost ? `${UPGRADE_LOST} ` : ""}Backups are off. Nothing on this computer is backed up.` };
  if (s.running) {
    const p = s.running.progress;
    return { state: "RUNNING", line: `Backing up now: ${stepWords(s.running.step)}${p ? `, ${sizeWords(p.written)} of ${sizeWords(p.total)}` : ""}${p?.leftMs ? `, about ${aboutTime(p.leftMs)} left` : ""}.` };
  }
  // A master backup never counts (S3): its run is never the daily line.
  const proven = look.reachable ? look.proven : s.lastProven ?? null, today = dayNumber(localDay(now)), last = s.lastRun?.reason === "master" ? undefined : s.lastRun;
  const failed = last && last.outcome !== "proven" && (!proven || last.at > proven.at) ? last : undefined;
  const reason = failed ? sentence(backupReason(failed, setup)) : undefined;
  const since = proven ? dayNumber(localDay(proven.at)) : setup.since !== undefined ? dayNumber(localDay(setup.since)) : undefined;
  if (since !== undefined && today - since - (proven ? 1 : 0) >= 2) {
    const days = today - since;
    return { state: "LATE", line: `No proven backup for ${days} days (last: ${proven ? dateWords(proven.at) : "none yet"}).${reason ? ` ${reason}.` : ""} Murage keeps trying.` };
  }
  const provenWords = proven ? `${whenWords(proven.at, now)}, ${sizeWords(proven.bytes)}` : "";
  if (failed?.outcome === "not-proven") {
    return { state: "NOT PROVEN", line: `Backup saved ${whenWords(failed.at, now)}${failed.bytes ? `, ${sizeWords(failed.bytes)}` : ""}, but not proven: ${backupReason(failed, setup)}. Last proven backup: ${proven ? provenWords : "none"}.${fragmentsLine(failed)}` };
  }
  if (proven && (failed || today - dayNumber(localDay(proven.at)) > 1)) {
    return { state: "TRYING", line: `Last backup: ${provenWords}, proven. Today's did not finish: ${failed ? backupReason(failed, setup) : "it has not started yet"}. Murage will try again when it is quiet.${fragmentsLine(proven)}` };
  }
  if (proven && !look.reachable) return { state: "GOOD, drive away", line: `Last backup: ${provenWords}, proven. The backup drive ${basename(setup.folder)} is not connected now.${fragmentsLine(proven)}` };
  if (proven) return { state: "GOOD", line: `Last backup: ${provenWords}. Proven: it opens with your key.${fragmentsLine(proven)}` };
  return { state: "FIRST", line: `No backup yet. ${reason ? `${reason}.` : "The first one starts when Murage is quiet."}` };
}
/** S4: one page view's look at the daily folder: one `lstat` of the recorded proven file (a file this server proved itself); when it is
 *  gone or its size differs, one `stat` of the folder tells a missing file from a drive that is away. No other file is ever proven by its
 *  name (MAIN-RULING :14458). Never hashes. */
async function lookFolder(s: BackupStatus): Promise<BackupFolderLook> {
  const setup = s.setup, p = s.lastProven;
  if (!setup?.folder || !setup.recipient || !p) return { reachable: false };
  let st;
  try { st = await lstat(join(setup.folder, p.file)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { reachable: false }; }
  if (st?.isFile() && st.size === p.bytes) return { reachable: true, proven: p, checked: p };
  if (!await stat(setup.folder).then(d => d.isDirectory(), () => false)) return { reachable: false };
  return { reachable: true, proven: null, checked: p };
}

/** S7b: the master sub-line's look: one `lstat` of the recorded master file; when it is gone or its size differs, one `stat` of its folder
 *  tells a removed file (no sub-line: never said proven) from a drive that is away. */
async function lookMaster(m: NonNullable<BackupStatus["lastMaster"]>): Promise<"there" | "away" | "gone"> {
  const st = await lstat(join(m.folder, m.file)).catch(() => null);
  if (st?.isFile() && st.size === m.bytes) return "there";
  return await stat(m.folder).then(d => d.isDirectory(), () => false) ? "gone" : "away";
}
const masterLine = (m: NonNullable<BackupStatus["lastMaster"]>, away: boolean) =>
  `Master backup: ${dateWords(m.at)} ${new Date(m.at).getFullYear()}, ${m.folder}, ${sizeWords(m.bytes)}, proven${away ? " (that drive is not connected now)" : ""}.${fragmentsLine(m)}`;

export function backupControlDirectory(dataDir: string): string {
  return process.env.MURAGE_BACKUP_CONTROL_DIR || join(homedir(), ".murage-backup-control", createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 16));
}
/** S7: the key's name is the first 4 hex characters of the SHA-256 of its public half. */
export const backupKeyName = (recipient: string) => createHash("sha256").update(recipient).digest("hex").slice(0, 4).toUpperCase();

export interface BackupRunnerOptions {
  dataDir: string;
  controlDir: string;
  ageExecutable: () => string | null;
  flush: () => void;
  walBacklog: () => { backlog: number } | null;
  registerWalReader: (reader: { name: string; memory: boolean }) => () => void;
  log: (line: string) => void;
  /** S3: Murage is doing something (the server's one busy expression, server/index.ts); a tick then waits. */
  busy?: () => boolean;
  /** The Inbox row (`notice`) was written or cleared. */
  noticeChanged?: () => void;
  writing?: (active: boolean) => void;
  /** S9 upgrade from 1.0.25: the old setup's folder, key file and public half, as the desktop host read them from its protected store
   *  (JSON `{ folder, keyFile, recipient }`), or undefined. Used once, at a start with no setup here. */
  upgradeFrom?: string;
  now?: () => number;
}

export function createBackupRunner(o: BackupRunnerOptions) {
  const statusFile = join(o.controlDir, "backup-status.json");
  const scratch = join(o.controlDir, "work");
  const now = o.now ?? clock;
  const startedAt = now(); let ownerSentAt: number | undefined;
  const read = (strict = false): BackupStatus => {
    try { return JSON.parse(readFileSync(statusFile, "utf8")) as BackupStatus; }
    catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {};
    }
  };
  const write = (s: BackupStatus) => { mkdirSync(o.controlDir, { recursive: true, mode: 0o700 }); writeFileAtomic(statusFile, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 }); };
  let closing = false;
  let unsavedReport: BackupStatus["reported"];
  let live: { id: string; pruneFailed?: boolean; packageImports: number; child: ChildProcess | null; ended: boolean; stopBy?: BackupOutcome; stopCode?: string; rateMBs?: number; folder: string; longSaid?: boolean; updateWait?: boolean; finish?: (record: Omit<BackupRunRecord, "id" | "at" | "reason">, childGone?: boolean) => void } | null = null;

  /** Exactly one end record per run: `lastRun` written, `running` cleared, one log line. Never a file name, folder or key in the line. */
  function end(id: string, record: Omit<BackupRunRecord, "id" | "at" | "reason">, reason: BackupReason, folder: string, childGone = true, fingerprint?: BackupProof) {
    const s = read();
    if (s.running?.id !== id) return;
    // A proof-only run's record names its file whatever its end, so the tick can try that proof again (S2).
    const rec: BackupRunRecord = { id, reason, at: now(), ...record, ...(s.running.proof ? { proof: true, file: record.file ?? s.running.proof, ...fragments(s.lastRun) } : {}) }, claim = s.running.claim, claimId = s.running.claimId, pid = s.running.pid, began = s.running.at;
    const pruneFailed = s.running.pruneFailed || live?.pruneFailed;
    delete s.running; s.lastRun = rec;
    if (rec.outcome === "proven" || (rec.outcome === "not-proven" && !rec.proof)) delete s.partial;
    if (s.partial && !childGone) s.partial.waitPid = pid;
    // S3 + S2: an owner Stop, or a daily file written with the key file away, ends that day's automatic tries (a later Back up now
    // does not reopen it).
    if (rec.outcome === "stopped-by-owner" || (rec.code === "key-missing" && reason !== "master")) s.triesToday = { day: localDay(rec.at), n: BACKUP_TRIES_PER_DAY };
    // S2: the day's file failed its proof once the key file was back: the next try writes a fresh backup under the normal rule (the
    // day's count goes back to the one file written).
    else if (rec.proof && rec.outcome === "not-proven" && s.triesToday?.day === localDay(rec.at)) s.triesToday.n = 1;
    // A file proven again counts for the day its proof started (the tick starts it only on the file's own day), never the next one.
    if (rec.outcome === "proven" && rec.file && reason === "master") s.lastMaster = { at: rec.at, file: rec.file, bytes: rec.bytes ?? 0, folder: resolve(folder), ...fragments(rec) };
    if (rec.outcome === "proven" && rec.file && reason !== "master") {
      s.lastProven = { at: rec.proof ? began : rec.at, file: rec.file, bytes: rec.bytes ?? 0, ...fragments(rec) };
      if (fingerprint && fingerprint.bytes === rec.bytes) (s.pruneProofs ??= {})[rec.file] = { ...fingerprint, complete: !fragments(rec).leftOutCount };
      unsavedReport = undefined;
      delete s.reported;
      delete s.noticeSentFor;
    }
    // The slow drive is said at once, in the Inbox; the next proven backup clears it, and the missed-day row (after a master's, the tick
    // puts that row back unsaid). A run's "needs over an hour" row ends with it.
    const said = s.notice;
    if (rec.outcome === "slow-destination") s.notice = { sentence: slowSentence(basename(folder), rec.rateMBs ?? 0), at: rec.at, code: "DRIVE_SLOW", run: id };
    else if (said?.run === id || (rec.outcome === "proven" && (said?.code === "DRIVE_SLOW" || said?.code === "LATE"))) delete s.notice;
    write(s);
    if (s.notice !== said) o.noticeChanged?.();
    // The server never touches the backup folder: the run's partial goes in the prune's own process, by bare name inside the folder it
    // binds once (ASTRA :14787), so a frozen drive never holds the server. S5: after EVERY run, whatever its outcome, the daily folder
    // then keeps exactly its keep set; a master's folder is only cleaned, never pruned (S7b).
    const setup = s.setup, daily = setup?.recipient && reason !== "master" && resolve(folder) === resolve(setup.folder);
    // A run that ended between taking its run-id name and filling it leaves that name empty: removed there too, only while it is the very
    // file the run created (MAIN-RULING :14805: same device + file id + birth, looked at in the same bound folder it is removed from); any other
    // file there is left and logged. Only once its backup process can no longer rename onto it (the look then the removal is not atomic): one
    // that may still be there is waited for first (waitPid); not gone by then, the empty name is left, never a backup lost.
    // A name the server never heard of is never looked for: nobody can prove whose empty file that is, so it stays.
    const empty = (childGone || pid !== undefined) && rec.outcome !== "proven" && rec.outcome !== "not-proven" ? claim : undefined;
    const partial = s.partial?.id === id ? { fileId: s.partial.fileId } : undefined;
    void prune(id, folder, daily ? backupKeyName(setup.recipient) : undefined, rec.file, {
      partial, pruneFailed, waitPid: childGone ? undefined : pid, claim: empty, claimId,
    });
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* emptied at the start of the next run */ }
    o.writing?.(false);
    o.log(`backup run end id=${id} outcome=${rec.outcome} step=${rec.step} code=${rec.code ?? "-"}`);
  }

  /** The data folder as given and as real (local disk); ".." only as a whole path part ("..backups" is not inside). */
  function insideData(folder: string) {
    let realData = resolve(o.dataDir); try { realData = realpathSync(o.dataDir); } catch { /* not there yet: as given */ }
    const inside = (d: string) => { const rel = relative(d, resolve(folder)); return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)); };
    return inside(resolve(o.dataDir)) || inside(realData);
  }

  /** S5: the prune runs in a process of its own (the backup process in its prune mode, backup-run-child.ts), so a frozen drive never
   *  holds the server and a later swap of the folder's path is never followed. It logs each removal (its day, never its name). With no
   *  key name it only removes the run's own names (`clean`) and prunes nothing. */
  function prune(id: string, folder: string, keyName: string | undefined, own?: string, clean?: Pick<BackupPruneJob, "partial" | "claim" | "claimId" | "waitPid" | "pruneFailed">) {
    return new Promise<void>(done => {
      const job: BackupPruneJob = { id, dataDir: resolve(o.dataDir), folder: resolve(folder), statusFile: resolve(statusFile), ...(keyName ? { keyName } : {}), ...(own ? { own } : {}), ...clean };
      let child: ReturnType<typeof fork>;
      // A fork that throws (no process slot) is logged, never an unhandled rejection in the server; the next run's prune does the work.
      try { child = fork(SPAWNED_PROXIES.backupRun, ["--backup-prune", JSON.stringify(job)], { stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "json" }); }
      catch { o.log(`backup prune not-started id=${id}`); return done(); }
      child.stderr?.on("data", () => { /* never logged: it may name files */ });
      child.on("message", (m: BackupPruneMessage) => pruneLog(id, m));
      child.on("error", () => done()); child.on("exit", () => done());
    });
  }

  function pruneLog(id: string, m: BackupPruneMessage) {
    if (m.type === "cleared") {
      const s = read();
      if (s.partial?.id === id) {
        delete s.partial;
        try { write(s); } catch { o.log(`backup prune status unwritable id=${id}`); }
      }
    }
    if (m.type === "hold") o.log(`backup prune hold id=${id}`);
    if (m.type === "removed") o.log(`backup prune removed id=${id} day=${m.day}`);
    if (m.type === "kept") o.log(`backup run claim kept id=${id}`);
    if (m.type === "done" && (m.why === "listing" || m.deleted?.length)) {
      const s = read();
      if ((s.running?.id ?? s.lastRun?.id) === id && (s.running || m.deleted?.length)) {
        // A failed space check must not get a second chance to prune at the end of the same run.
        if (s.running && m.why === "listing") {
          s.running.pruneFailed = true;
          if (live?.id === id) live.pruneFailed = true;
        }
        if (s.pruneProofs) for (const name of m.deleted ?? []) delete s.pruneProofs[name];
        try { write(s); } catch { o.log(`backup prune status unwritable id=${id}`); }
      }
    }
    if (m.type === "done") o.log(`backup prune done id=${id} removed=${m.removed}${m.why ? ` ${m.why}` : ""}`);
  }

  /** S9: at a start with no setup here, the 1.0.25 setup becomes this one: its folder, key file and public half from the host
   *  (`upgradeFrom`), on or off from the 1.0.25 schedule in this same control folder (backup-coordinator.json; one that cannot be read
   *  counts as on: it was set up, and P3 lets nothing stop the schedule). Nothing else is carried over (a parked, stuck or
   *  REFERENCE_CHANGED job, the old receipt), so with backups on the tick finds one due at once. No new key, no click. The old files
   *  are left: the old path still runs until it is deleted (build step 4). Only while there is no setup here: no status file, or only
   *  the "were on" record of an earlier start whose handoff was not a setup; one that cannot be read is left as it is (it may hold the
   *  owner's own setup). A save that fails is logged and the server starts. */
  function adoptAtStart() {
    if (!o.upgradeFrom) return;
    let lost = false;
    try { const cur = JSON.parse(readFileSync(statusFile, "utf8")) as BackupStatus; if (cur?.setup || !cur?.upgradeLost) return; lost = true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") { o.log("backup setup not adopted status-unreadable"); return; } }
    let on = true;
    try { on = (JSON.parse(readFileSync(join(o.controlDir, "backup-coordinator.json"), "utf8")) as { schedule?: { enabled?: unknown } })?.schedule?.enabled === true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") on = false; }
    let up: { folder?: unknown; keyFile?: unknown; recipient?: unknown } | undefined;
    try { up = JSON.parse(o.upgradeFrom) as typeof up; } catch { /* not a setup: below */ }
    const { folder, keyFile, recipient } = up ?? {};
    if (typeof folder !== "string" || !isAbsolute(folder) || typeof keyFile !== "string" || !isAbsolute(keyFile) || typeof recipient !== "string" || !recipient) {
      if (lost) return; // already said once
      o.log("backup setup not adopted invalid");
      // Never silent (S9, O9): backups were on but cannot run (no public half to encrypt to). Recorded once; a later start with a full
      // handoff still adopts (it replaces the record and its row). With backups off it is the plain OFF line and nothing is written.
      if (!on) return;
      const at = now();
      try { write({ upgradeLost: { at }, notice: { sentence: UPGRADE_LOST, at, code: "UPGRADE_LOST", run: "upgrade" } }); } catch { o.log("backup setup not adopted unwritable"); return; }
      o.noticeChanged?.(); return;
    }
    try { write({ setup: { on, folder, recipient, keyFile } }); } catch { o.log("backup setup not adopted unwritable"); return; }
    o.log(`backup setup adopted on=${on} key=${backupKeyName(recipient)}`);
    if (lost) o.noticeChanged?.();
  }

  /** S1b RC-I: a `running` record with no run alive (the server itself died) gets its end record at the next start. */
  function reconcileAtStart() {
    adoptAtStart();
    const s = read();
    if (live) return;
    if (!s.running) {
      // Quit may end the cleanup child after the end record reached disk.
      const p = s.partial;
      if (p && s.lastRun && p.id === s.lastRun.id && s.lastRun.outcome !== "proven" &&
          p.fileId && typeof p.folder === "string" && isAbsolute(p.folder) && Number.isSafeInteger(p.total) && p.total > 0) {
        void prune(p.id, p.folder, undefined, undefined, { partial: p, waitPid: p.waitPid });
      }
      return;
    }
    const r = s.running;
    // Nothing is killed here: a recorded pid may by now be any process (a reboot, another install's backup). The backup process ends
    // itself within a second of losing its server (the watchdog in backup-run-child.ts), even inside a synchronous step.
    // The old backup process may still be alive here (its watchdog takes up to a second): it is gone only when its pid is not there.
    const gone = (() => { try { if (r.pid) process.kill(r.pid, 0); return !r.pid; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } })();
    end(r.id, { outcome: "died", step: r.step, code: "SERVER_CLOSED" }, r.reason, r.folder ?? s.setup?.folder ?? scratch, gone);
  }

  /** A run is live, or it ended at the update's wait while its process may still be alive (a frozen drive's I/O outlives SIGKILL):
   *  no second backup process works on the same folder and scratch until that one is gone (Fable :15012 M2). */
  const holding = () => !!live && (!live.ended || (!!live.child && live.child.exitCode === null && live.child.signalCode === null));

  function start(reason: BackupReason, folderArg?: string, prove?: string): { started: boolean; id?: string; error?: string } {
    if (closing) return { started: false, error: "SERVER_CLOSED" };
    if (holding()) return { started: false, id: live!.id, error: "BACKUP_ALREADY_RUNNING" };
    const s = read(); const setup = s.setup;
    if (!setup?.on || !setup.recipient) return { started: false, error: "BACKUPS_OFF" };
    const folder = folderArg ?? setup.folder;
    // The server never touches the backup folder (a frozen drive would block its only thread): the folder is judged on its path text
    // here against the data folder as given and as real (local disk), ".." only as a whole path part ("..backups" is inside). A folder
    // that is a link into the data folder is refused by the backup process at its metered check (backup-run-child.ts).
    if (insideData(folder)) return { started: false, error: "FOLDER_INSIDE_DATA" };
    const id = randomUUID().slice(0, 8);
    delete s.partial;
    s.running = { id, reason, step: "check", at: now(), folder, ...(prove ? { proof: prove } : {}) }; write(s);
    o.log(`backup run start id=${id} reason=${reason}${prove ? " proof-only" : ""}`);
    const run: NonNullable<typeof live> = { id, packageImports: 0, child: null, ended: false, folder };
    live = run;
    o.writing?.(true);
    const finish = (record: Omit<BackupRunRecord, "id" | "at" | "reason">, childGone = true, fingerprint?: BackupProof) => { if (run.ended) return; run.ended = true; unregister?.(); if (watch) clearInterval(watch); if (look) clearInterval(look); end(id, record, reason, folder, childGone, fingerprint); if (live === run && childGone) live = null; };
    run.finish = finish;
    let unregister: (() => void) | undefined; let watch: ReturnType<typeof setInterval> | undefined, look: ReturnType<typeof setInterval> | undefined;
    rmSync(scratch, { recursive: true, force: true });
    const age = o.ageExecutable();
    if (!age) { finish({ outcome: "failed", step: "check", code: "AGE_TOOL_MISSING" }); return { started: true, id }; }
    try { o.flush(); } catch { /* the store retries its own writes; the backup reads what is on disk */ }
    const job: BackupChildJob = { id, dataDir: o.dataDir, scratch, folder, ageExecutable: age, recipient: setup.recipient, keyFile: setup.keyFile, reason, keyName: backupKeyName(setup.recipient), startedAt: now(), statusFile: resolve(statusFile), ...(prove ? { prove } : {}) };
    const launch = () => {
      if (run.ended) return;
      const child = fork(SPAWNED_PROXIES.backupRun, ["--backup-run-child", JSON.stringify(job)], { stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "json" });
      run.child = child;
      child.stderr?.on("data", () => { /* never logged: it may name files */ });
      child.on("error", () => finish({ outcome: "died", step: "check", code: "SPAWN_FAILED" }));
      const st = read(); if (st.running?.id === id) { st.running.pid = child.pid; write(st); }
      let step = "check";
      // S1b floor: what the child last said about the drive, and where the current 2 minute window started.
      let drive = { synced: 0, waitMs: 0, moved: 0 }, streamed = 0, win = { synced: 0, waitMs: 0, at: now() }, under = 0, total = 0;
      // S1b W16: what was last seen, when it last changed, the last look's time, and the allowance of the quick_check now running.
      let seen = "", progressAt = now(), lastLook = now(), allow = 0, looking = false;
      child.on("message", (m: BackupChildMessage) => {
        if (m.type === "package-imports") child.send(run.packageImports, () => { /* the child may have been stopped */ });
        if (m.type === "drive") drive = { synced: m.synced, waitMs: m.waitMs, moved: m.moved };
        if (m.type === "bytes") streamed = m.bytes; // the proof's own stream counter (it writes only databases to scratch)
        if (m.type === "check") { allow = m.bytes ? checkAllowMs(m.bytes) : 0; progressAt = now(); }
        if (m.type === "prune") pruneLog(id, m.m);
        if (m.type === "unmoved") o.log(`backup run unmoved id=${id} code=${m.code}`);
        if (m.type === "partial" && m.fileId) {
          const cur = read();
          if (cur.running?.id === id) { cur.partial = { id, folder: resolve(folder), fileId: m.fileId, total }; write(cur); }
        }
        if (m.type === "claim") { const cur = read(); if (cur.running?.id === id) { cur.running.claim = m.file; cur.running.claimId = m.fileId; write(cur); } }
        if (m.type === "step") {
          win = { ...drive, at: now() }; under = 0; allow = 0; total = m.total ?? 0;
          step = m.step;
          const cur = read(); if (cur.running?.id === id) { cur.running.step = m.step; delete cur.running.progress; write(cur); }
          if (m.step === "snapshot") unregister = o.registerWalReader({ name: "backup", memory: false });
          if (m.step !== "snapshot" && unregister) { unregister(); unregister = undefined; }
        }
        if (m.type === "end") finish({ outcome: m.outcome, step: m.step, ...(m.code ? { code: m.code } : {}), ...(m.file ? { file: m.file } : {}), ...(m.bytes !== undefined ? { bytes: m.bytes } : {}), ...(m.leftOut ? { leftOut: m.leftOut } : {}) }, true, m.fingerprint);
      });
      // S1b: each window of the copy puts the drive, the amount and the time left on the line; over an hour says so once in the Inbox.
      const progress = (rate: number, busy: boolean) => {
        const cur = read(); if (cur.running?.id !== id) return;
        const name = basename(folder), rateMBs = Math.round(rate / 100_000) / 10;
        cur.running.progress = { drive: name, written: drive.synced, total, rateMBs, ...(rate > 0 ? { leftMs: Math.round(Math.max(0, total - drive.synced) * 1000 / rate) } : {}), ...(busy ? { busy: true } : {}) };
        // Said once per run (it takes the place of an earlier run's slow-drive row: this run is the newer word on the drive).
        const long = !run.longSaid && rate >= BACKUP_FLOOR_BYTES_PER_S && total * 1000 / rate > longMs();
        if (long) { run.longSaid = true; cur.notice = { sentence: `Today's backup to ${name} needs about ${aboutTime(total * 1000 / rate)} (${rateMBs} MB/s).`, at: now(), code: "DRIVE_LONG", run: id }; }
        write(cur);
        if (long) o.noticeChanged?.();
      };
      // S1a: while messages.db is being copied, the BACKUP gives way at 128 MiB of un-copied log; the owner's turn never does.
      watch = setInterval(() => {
        if (DRIVE_STEPS.has(step)) {
          const t = now(), ms = t - win.at; if (ms < floorWindowMs()) return;
          // The child reports every second, also while a write to the drive is blocked; silence (a stalled local read) is never waiting.
          const rate = (drive.synced - win.synced) * 1000 / ms, waited = drive.waitMs - win.waitMs;
          under = rate < BACKUP_FLOOR_BYTES_PER_S && waited > ms / 2 ? under + 1 : 0;
          win = { synced: drive.synced, waitMs: drive.waitMs, at: t };
          if (under >= 2) { run.stopBy = "slow-destination"; run.stopCode = "DRIVE_SLOW"; run.rateMBs = Math.round(rate / 100_000) / 10; child.kill("SIGKILL"); return; }
          if (step === "copying" && total) progress(rate, rate < BACKUP_FLOOR_BYTES_PER_S && waited <= ms / 2);
          return;
        }
        if (step !== "snapshot") return;
        const b = o.walBacklog();
        if (b && b.backlog >= BACKUP_LOG_YIELD_BYTES) { run.stopBy = "yielded"; run.stopCode = "LOG_BACKLOG"; child.kill("SIGKILL"); }
      }, 1000);
      watch.unref();
      look = setInterval(() => {
        if (looking || run.ended) return; looking = true;
        const t = now();
        if (t - lastLook > 4 * lookMs()) progressAt = t; // a look over 30 s late (asleep, lid closed): the count starts again
        lastLook = t;
        void scratchBytes(scratch).then(bytes => {
          const at = `${step}|${bytes}|${drive.moved}|${drive.synced}|${streamed}`;
          if (at !== seen) { seen = at; progressAt = now(); }
          if (!run.ended && !run.stopBy && now() - progressAt >= Math.max(stuckMs(), allow)) { run.stopBy = "stuck"; run.stopCode = "NO_PROGRESS"; child.kill("SIGKILL"); }
        }).finally(() => { looking = false; });
      }, lookMs());
      look.unref();
      // The run is decided on the process's close, never its exit: Node fires close only once the process has exited and its channel
      // and stderr are closed, so every message it sent, its end included, has been delivered first. No timer (MAIN-RULING :15255).
      child.on("close", (code, signal) => {
        if (run.stopBy) return finish({ outcome: run.stopBy, step, code: run.stopCode, ...(run.rateMBs !== undefined ? { rateMBs: run.rateMBs } : {}) });
        finish({ outcome: "died", step, code: signal ? String(signal) : `EXIT_${code}` });
      });
    };
    // S1a: start only under 32 MiB of backlog; if that has not come in 5 minutes, the run yields.
    const waitStart = now();
    const tryLaunch = () => {
      if (run.ended) return;
      const b = o.walBacklog();
      if (!b || b.backlog < BACKUP_LOG_START_BYTES) return launch();
      if (now() - waitStart >= BACKUP_LOG_START_WAIT_MS) return finish({ outcome: "yielded", step: "check", code: "LOG_BACKLOG" });
      setTimeout(tryLaunch, 1000).unref();
    };
    tryLaunch();
    return { started: true, id };
  }

  /** "Stop this backup": the child is stopped, partial and scratch removed, the record is "stopped by you". */
  function stop(): { stopped: boolean } {
    const run = live;
    if (!run || run.ended) return { stopped: false };
    run.stopBy = "stopped-by-owner"; run.stopCode = "OWNER_STOP";
    if (run.child) run.child.kill("SIGKILL");
    else { run.ended = true; end(run.id, { outcome: "stopped-by-owner", step: "check", code: "OWNER_STOP" }, read().running?.reason ?? "manual", run.folder); live = null; }
    return { stopped: true };
  }

  /** S8 (MAIN-RULING :14915, updater A): the updater's "back up first". A backup proven on today's date is reused and no run starts;
   *  otherwise ONE run (the one already running, or a new before-update run) gets 30 minutes, then the server stops it: failed, step
   *  as it was, "the update waited 30 minutes for this backup". The updater installs after this one try whatever its end; the status
   *  line says why there is no backup. */
  async function beforeUpdate(): Promise<{ status: "reused" } | { status: "running"; id: string } | { status: "not-run"; error?: string }> {
    const { setup, lastProven: proven, pruneProofs } = read();
    if (setup?.on && proven && localDay(proven.at) === localDay(now()) && ourDailyName(proven.file, backupKeyName(setup.recipient))?.notProven === false) {
      const proof = pruneProofs?.[proven.file];
      if (proof?.sha256 && proof.bytes === proven.bytes) {
        // A slow full read is useful as long as it keeps making progress.
        const limit = new AbortController();
        const timer = setTimeout(() => limit.abort(), 20_000);
        const matches = await Promise.race([
          matchesProof(join(setup.folder, proven.file), proof, limit.signal, () => timer.refresh()).catch(() => false),
          new Promise<false>(resolve => limit.signal.addEventListener("abort", () => resolve(false), { once: true })),
        ]).finally(() => clearTimeout(timer));
        const current = read();
        if (matches && current.lastProven?.file === proven.file && current.lastProven.at === proven.at && localDay(proven.at) === localDay(now())
          && current.setup?.on && current.setup.folder === setup.folder && current.setup.recipient === setup.recipient
          && current.pruneProofs?.[proven.file]?.sha256 === proof.sha256) return { status: "reused" };
      }
    }
    const r = live && !live.ended ? { started: true, id: live.id } : start("before-update");
    if (!r.started || !r.id) return { status: "not-run", error: r.error };
    const run = live;
    if (run && run.id === r.id && !run.ended && !run.updateWait) {
      run.updateWait = true;
      setTimeout(() => {
        if (run.ended) return;
        // The run ends HERE, at the deadline, not at its process's exit (ASTRA :14981, MAIN-RULING :14984): a process stuck in drive I/O
        // outlives SIGKILL until the I/O returns, and the update must see an end by then. A stop already decided (stuck, slow drive, log
        // backlog, owner Stop) whose kill has not ended the process ends with its own outcome. The process may still be alive, so its
        // empty run-id name, if any, is left (end()).
        if (!run.stopBy) { run.stopBy = "failed"; run.stopCode = "UPDATE_WAIT"; }
        if (run.child) run.child.kill("SIGKILL");
        run.finish?.({ outcome: run.stopBy, step: read().running?.step ?? "check", code: run.stopCode, ...(run.rateMBs !== undefined ? { rateMBs: run.rateMBs } : {}) }, !run.child);
      }, updateWaitMs()).unref();
    }
    return { status: "running", id: r.id };
  }

  /** S3: the owner sent something (a message to a bot or a group). */
  function ownerSent() { ownerSentAt = now(); }
  let keyLook = false;

  /** S3: one tick. Not due when a backup (never a master) was proven on today's local date. A day whose file was written with the
   *  key file away (S2: one file a day) or whose backup the owner stopped has its tries used up (end()). A clock set back never parks
   *  the schedule; a new local date is due afresh (its 6 hours count from then). */
  function tick() {
    if (live && !live.ended) return;
    const s = read(), setup = s.setup;
    if (!setup?.on || !setup.recipient) return;
    const t = now(), day = localDay(t), last = s.lastRun;
    if (setup.since === undefined) { setup.since = t; write(s); } // S4: FIRST until 2 days after this, then LATE
    // S4 missed-day notice (W10): entering LATE says it once, and again every 7 days while LATE (`noticeSentFor`, one log line; the desktop's
    // OS notification follows it at step 4). The Inbox row stays until a proven backup lands (end()): cleared by the owner or taken by a
    // drive row (whose drive the LATE line names as its reason), it is put back at the next tick without being said again.
    const late = backupHeadline(s, { reachable: false }, t);
    if (late.state === "LATE") {
      const sent = s.noticeSentFor, say = !sent || t - sent.at >= BACKUP_NOTICE_REPEAT_MS;
      if (say || s.notice?.code !== "LATE" || s.notice.sentence !== late.line) {
        s.notice = { sentence: late.line, at: say || !sent ? t : sent.at, code: "LATE", run: "late" };
        if (say) s.noticeSentFor = { at: t };
        write(s); if (say) o.log("backup notice late");
        o.noticeChanged?.();
      }
    }
    if (s.lastProven && localDay(s.lastProven.at) === day) { if (s.dueSince !== undefined) { delete s.dueSince; write(s); } return; }
    if (s.dueSince === undefined || s.dueSince > t || localDay(s.dueSince) !== day) { s.dueSince = t; write(s); }
    // S2: today's file was written with the key file away: one look a tick for the key file (async: it may be on a drive), and once it
    // is back ONLY the proof is run on that file; nothing new is written that day. A proof that did not finish (the key file away
    // again, a backlog, the drive, a restart) is tried again after the hour like any try; one that found the file bad, or that the owner
    // stopped, is not.
    const reprove = last?.code === "key-missing" || (last?.proof && !["proven", "not-proven", "stopped-by-owner"].includes(last.outcome));
    if (last && reprove && last.file && last.reason !== "master" && localDay(last.at) === day) {
      if (last.proof && t >= last.at && t - last.at < BACKUP_RETRY_MS) return;
      if (!keyLook) { keyLook = true; void stat(setup.keyFile).then(st => { if (st.isFile() && read().lastRun?.id === last.id && localDay(now()) === day) start(last.reason, undefined, last.file); }, () => { /* still away */ }).finally(() => { keyLook = false; }); }
      return;
    }
    const tries = s.triesToday?.day === day ? s.triesToday.n : 0;
    if (tries >= BACKUP_TRIES_PER_DAY) return;
    if (last && last.outcome !== "proven" && t >= last.at && t - last.at < BACKUP_RETRY_MS) return;
    let busy = true; try { busy = o.busy?.() ?? false; } catch { /* the server is still loading: not idle */ }
    const quiet = !busy && (ownerSentAt === undefined || t < ownerSentAt || t - ownerSentAt >= BACKUP_QUIET_MS);
    if (!quiet && t - Math.max(s.dueSince, startedAt) < BACKUP_FORCE_MS) return;
    if (holding()) return; // the process of a run ended at the update's wait may still be alive: no try is spent on a start that holds
    s.triesToday = { day, n: tries + 1 }; write(s);
    start("daily");
  }
  /** Started once by the server after reconcileAtStart; never holds the process open. */
  function startTick() { const t = setInterval(() => { try { tick(); } catch (e) { o.log(`backup tick failed ${(e as Error).name}`); } }, tickMs()); t.unref(); return t; }

  /** S4: the one line for a page view. One look at the folder at a time, answered within 2 s: a frozen drive is "cannot be reached"
   *  and holds at most one waiting call, never the page. */
  // The master's look is bound to the record it looked at: a new master gets its own look, never an older drive's answer.
  let looking: Promise<BackupFolderLook> | null = null, lookingMaster: { m: NonNullable<BackupStatus["lastMaster"]>; p: Promise<"there" | "away" | "gone"> } | null = null;
  async function headline() {
    const s = read(), m = s.lastMaster;
    looking ??= lookFolder(s).finally(() => { looking = null; });
    if (m && (lookingMaster?.m.file !== m.file || lookingMaster.m.at !== m.at)) { const l = { m, p: lookMaster(m).finally(() => { if (lookingMaster === l) lookingMaster = null; }) }; lookingMaster = l; }
    const within = <T,>(p: Promise<T>, away: T) => Promise.race([p, new Promise<T>(r => setTimeout(() => r(away), 2000).unref())]);
    const [look, master] = await Promise.all([within(looking, { reachable: false } as BackupFolderLook), m && lookingMaster ? within(lookingMaster.p, "away" as const) : undefined]);
    // A reachable folder without the recorded file at its size (deleted or changed): the record goes, only while it is still the one that
    // look checked. The line is none (also when the drive is later away) and the tick runs a new backup.
    const cur = read(), rec = cur.lastProven;
    if (look.reachable && !look.proven && rec && rec.file === look.checked.file && rec.at === look.checked.at) { delete cur.lastProven; write(cur); }
    // S7b: the master's sub-line, from the same look; a removed master file is no longer said (its record goes, only while still that one).
    const cm = cur.lastMaster, same = cm && m && cm.file === m.file && cm.at === m.at;
    if (same && master === "gone") { delete cur.lastMaster; write(cur); }
    return { ...backupHeadline(cur, look, now()), ...(same && master !== "gone" ? { master: masterLine(cm, master === "away") } : {}) };
  }

  function reportFailure(report: NonNullable<BackupStatus["reported"]>) {
    try {
      const s = read(true);
      s.reported = report;
      write(s);
      unsavedReport = undefined;
    } catch {
      unsavedReport = report;
      o.log("backup failure notice not saved");
    }
    o.noticeChanged?.();
    return !unsavedReport;
  }

  function clearNotice(verifiedAt?: number) {
    const s = read();
    // A tool warning ends with its episode. Other failures need a newer proof or an explicit dismissal.
    const cleared = (row: { at: number; code: string }) => verifiedAt === undefined || verifiedAt >= row.at || row.code === "BACKUP_TOOL_UNCHECKED";
    if (unsavedReport && cleared(unsavedReport)) { unsavedReport = undefined; o.noticeChanged?.(); }
    const report = s.reported && cleared(s.reported), notice = s.notice && cleared(s.notice);
    if (!report && !notice) return;
    if (report) delete s.reported;
    if (notice) delete s.notice;
    write(s);
    o.noticeChanged?.();
  }

  function close() {
    closing = true;
    const run = live;
    if (!run) return;
    if (!run.child) {
      run.finish?.({ outcome: "died", step: "check", code: "SERVER_CLOSED" });
      return;
    }
    const child = run.child;
    // Leave room for the server's own six-second shutdown inside the desktop stop budget.
    return new Promise<void>(resolve => {
      const step = read().running?.step;
      const quit = setTimeout(() => {
        if (child.connected) child.send("quit", () => {});
      }, step === "copying" || step === "proof" ? 0 : 3_000);
      const force = setTimeout(() => {
        if (!run.stopBy) { run.stopBy = "died"; run.stopCode = "SERVER_CLOSED"; }
        child.kill("SIGKILL");
        // A kernel write can outlive the kill. Startup reconciles any remaining running record.
        resolve();
      }, 8_000);
      child.once("close", () => { clearTimeout(quit); clearTimeout(force); resolve(); });
    });
  }

  function packageImportStarted() { if (live?.child) live.packageImports++; }

  return { start, stop, close, packageImportStarted, beforeUpdate, status: () => unsavedReport ? { ...read(), reported: unsavedReport } : read(), reconcileAtStart, statusFile, reportFailure, clearNotice, tick, startTick, ownerSent, headline };
}
