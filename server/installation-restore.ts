import { removeMessageSearchFiles } from "./settle-copy.ts";
import { ledgerDamaged } from "./memory/ledger-read.ts";
import { carryRestoredMemoryDeletions, memoryLedgerWatermark, mergeDestinationMemoryDeletions } from "./memory/restore.ts";
import { carryCoreForgets, CORE_FORGETS_BACKUP_SUPPORT_ADVICE, CORE_FORGETS_SUPPORT_ADVICE, coreForgetsRefusal } from "./memcore/restore-forgets.ts";
import { mergeDestinationHighLevelMarks } from "./highlevel/thread-marks-restore.ts";
import { clearAlarmConsent } from "./phones/alarm-consent.ts";
import { carrySharedMark } from "./phones/shared-mark.ts";
import { detachRestoredLedgerAccounts, mergeDestinationConnectedLedger } from "./connected-app-journal.ts";
import { type DatabaseSync, openSqlite } from "./sqlite-open.ts";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "./counted-fs.ts";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { acquireDataDirLease, acquireDataDirLeaseForProcess, dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { RESTORE_REVIEW_FILE, readRestoreReview, assertRestoreReviewed } from "../electron/restore-review.mjs";
import { isWindowsRenameBusy, renameWithRetry, writeFileAtomic } from "./atomic.ts";
import { InstallationSnapshotError } from "./installation-database-snapshot.ts";
import { prepareInstallationRestore, type RecoveryProjection } from "./installation-restore-preparation.ts";

type Phase = "prepared" | "original-renamed" | "original-moved" | "candidate-renamed" | "candidate-installed";
const identitySchema = z.object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).strict();
const journalSchema = z.object({ version: z.literal(1), id: z.string().uuid(), archiveSha256: z.string().regex(/^[a-f0-9]{64}$/), snapshotId: z.string().uuid(), hadOriginal: z.boolean(), originalIdentity: identitySchema.nullable(), phase: z.enum(["prepared", "original-moved", "candidate-installed"]) }).strict().refine(value => value.hadOriginal === (value.originalIdentity !== null));
type Journal = z.infer<typeof journalSchema>;
function fail(code: string): never { throw new InstallationSnapshotError(code); }
// the carry's refusal advice (MC63 ruling (b), n1, n2) lives with the carry, which memory/restore.ts calls too
export { CORE_FORGETS_BACKUP_SUPPORT_ADVICE, CORE_FORGETS_SUPPORT_ADVICE, coreForgetsRefusal };
function entry(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function syncParent(path: string) {
  // Directory fsync is not portable through Node on Windows. Process-crash
  // recovery is journaled there too; power-loss durability needs native proof.
  if (process.platform === "win32") return;
  const fd = openSync(dirname(path), "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function rootPaths(dataDir: string) {
  const paths = dataDirLeasePaths(dataDir, "RESTORE_DATA_FOLDER_MISSING");
  const root = paths.canonicalDataDir;
  const home = dataDirLeasePaths(homedir()).canonicalDataDir;
  const cwd = dataDirLeasePaths(process.cwd()).canonicalDataDir;
  if (root === home || home.startsWith(root + sep) || root === cwd || cwd.startsWith(root + sep)) fail("BROAD_RESTORE_TARGET_REFUSED");
  const stat = entry(root);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) fail("UNSAFE_RESTORE_TARGET");
  return { root, journal: `${paths.leasePath}.restore.json` };
}
function transactionPaths(root: string, id: string) {
  if (!z.string().uuid().safeParse(id).success) fail("INVALID_RESTORE_JOURNAL");
  const base = join(dirname(root), `.${basename(root)}.restore-${id}`);
  return { candidate: `${base}.candidate`, previous: `${base}.previous`, retainedCandidate: `${base}.retained`, receipt: `${base}.receipt.json` };
}
function readJournal(path: string): Journal {
  const stat = entry(path);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink > 2 || stat.size > 16_384) fail("INVALID_RESTORE_JOURNAL");
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch { fail("INVALID_RESTORE_JOURNAL"); }
  const parsed = journalSchema.safeParse(value);
  if (!parsed.success) fail("INVALID_RESTORE_JOURNAL");
  if (stat.nlink === 2) {
    // SR12: a crash between publishJournal's link and unlink leaves its own temporary name on the same file. Finish that unlink once the
    // second name is proven to be exactly that leftover (same file); any other second name still refuses.
    const pending = entry(`${path}.${parsed.data.id}.pending`);
    if (!pending?.isFile() || pending.isSymbolicLink() || pending.dev !== stat.dev || pending.ino !== stat.ino) fail("INVALID_RESTORE_JOURNAL");
    unlinkSync(`${path}.${parsed.data.id}.pending`);
    syncParent(path);
  }
  return parsed.data;
}
function publishJournal(path: string, value: Journal) {
  const temporary = `${path}.${value.id}.pending`;
  writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  try { linkSync(temporary, path); }
  finally { unlinkSync(temporary); }
  syncParent(path);
}
// A Windows scanner can hold a whole folder longer than an individual save. Only the offline recovery worker waits this long.
const RESTORE_FOLDER_WAIT_MS = 2000;
const folderDelays = Array<number>(RESTORE_FOLDER_WAIT_MS / 100).fill(100);
export function moveRestoreDirectory(from: string, to: string, undoRequired = false, checkOriginal?: () => void) {
  let original: ReturnType<typeof directoryIdentity> | undefined;
  try {
    renameWithRetry(from, to, () => {
      if (entry(to)) fail("RESTORE_PATH_ALREADY_EXISTS");
      checkOriginal?.();
      const current = directoryIdentity(from);
      original ??= current;
      if (current.dev !== original.dev || current.ino !== original.ino) fail("UNSAFE_RESTORE_DIRECTORY");
      renameSync(from, to);
    }, undefined, undefined, folderDelays);
  } catch (cause) {
    if (!isWindowsRenameBusy(cause)) throw cause;
    throw new InstallationSnapshotError(undoRequired ? "RESTORE_FOLDER_BUSY_UNDO" : "RESTORE_FOLDER_BUSY", { cause });
  }
  syncParent(to);
}
function directoryIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail("UNSAFE_RESTORE_DIRECTORY");
  return { dev: String(stat.dev), ino: String(stat.ino) };
}
function restoreOriginal(path: string, expected?: string) {
  let identity;
  try { identity = directoryIdentity(path); } catch { fail("RESTORE_DATA_FOLDER_MISSING"); }
  if (expected !== undefined && expected !== `${identity.dev}:${identity.ino}`) fail("RESTORE_DATA_FOLDER_MISSING");
  return identity;
}
function isOriginal(path: string, journal: Journal) {
  if (!entry(path) || !journal.originalIdentity) return false;
  const identity = directoryIdentity(path);
  return identity.dev === journal.originalIdentity.dev && identity.ino === journal.originalIdentity.ino;
}
function assertCandidate(path: string, id: string) {
  const file = join(path, RESTORE_REVIEW_FILE), stat = entry(file);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024) fail("RESTORE_CANDIDATE_IDENTITY_CHANGED");
  try { if (JSON.parse(readFileSync(file, "utf8"))?.transactionId === id) return; } catch { /* Fail closed. */ }
  fail("RESTORE_CANDIDATE_IDENTITY_CHANGED");
}

/** Commit an explicitly hash-bound archive into a stopped installation.
 * Both old and restored directories are retained on failure; an active
 * journal blocks startup until rollback. Never activates agents. */
export async function restoreInstallation(dataDir: string, archive: string, expectedSha256: string, options: { checkpoint?: (phase: Phase) => void | Promise<void>; requireNew?: boolean; originalIdentity?: string; preparationParent?: string; projection?: RecoveryProjection } = {}) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) fail("ARCHIVE_HASH_REQUIRED");
  const paths = rootPaths(dataDir);
  // An interrupted move can leave only the journal at the original location.
  if (entry(paths.journal)) fail("INTERRUPTED_RESTORE_REQUIRES_ROLLBACK");
  const originalIdentity = options.requireNew ? null : restoreOriginal(paths.root, options.originalIdentity);
  const checkTarget = () => {
    if (originalIdentity) restoreOriginal(paths.root, `${originalIdentity.dev}:${originalIdentity.ino}`);
    else if (entry(paths.root)) fail("RESTORE_NEW_TARGET_REQUIRED");
  };
  const lease = acquireDataDirLeaseForProcess(paths.root);
  let inspection: string | undefined;
  let busy: InstallationSnapshotError | undefined;
  let journalCreated = false;
  let candidate: string | undefined;
  try {
    checkTarget();
    if (entry(paths.journal)) fail("INTERRUPTED_RESTORE_REQUIRES_ROLLBACK");
    if (entry(join(paths.root, RESTORE_REVIEW_FILE))) {
      if (readRestoreReview(paths.root)?.status !== "reviewed") fail("RESTORE_ALREADY_REQUIRES_REVIEW");
      assertRestoreReviewed(paths.root);
    }
    // Encrypted restores stay beneath the private root and keep its ACL through same-volume moves.
    if (options.projection && !options.preparationParent) fail("INVALID_PRIVATE_RESTORE_PARENT");
    const preparationParent = options.preparationParent === undefined ? dirname(paths.root) : dataDirLeasePaths(options.preparationParent).canonicalDataDir;
    if (options.preparationParent !== undefined && (!options.requireNew || preparationParent !== dataDirLeasePaths(dirname(archive)).canonicalDataDir || dirname(preparationParent) !== dirname(paths.root))) fail("INVALID_PRIVATE_RESTORE_PARENT");
    const prepared = await prepareInstallationRestore(archive, preparationParent, { projection: options.projection, expectedSha256 });
    inspection = prepared.directory;
    if (prepared.sha256 !== expectedSha256) fail("ARCHIVE_HASH_CHANGED");
    const id = randomUUID();
    const tx = transactionPaths(paths.root, id);
    const markerPath = join(prepared.stateDirectory, RESTORE_REVIEW_FILE);
    checkTarget();
    const marksRetained = mergeDestinationHighLevelMarks(paths.root, prepared.stateDirectory);
    const sharedMark = carrySharedMark(paths.root, prepared.stateDirectory);
    const memoryRestore = mergeDestinationMemoryDeletions(paths.root, prepared.stateDirectory);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    if (marksRetained) marker.modifications.push({ component: "messages.db", action: `${marksRetained} permanent HighLevel conversation marks retained` });
    if (sharedMark) marker.modifications.push({ component: "messages.db", action: "The record that a bot was shared on this computer retained" });
    marker.modifications.push({component:"messages.db",action:`Memory restore: ${memoryRestore.history}; ${memoryRestore.merged} destination tombstones retained`});
    // The memory core's forgets (memcore/restore-forgets.ts): a note, phrase or call row the installation being replaced forgot through the
    // core is forgotten in the restored copy too; a carry that cannot finish refuses this restore before anything moves.
    let coreForgets: ReturnType<typeof carryCoreForgets>;
    const skippedDatabases = new Set<string>();
    if (memoryRestore.history === "backup-only") skippedDatabases.add(join(paths.root, "messages.db"));
    try { coreForgets = carryCoreForgets(paths.root, prepared.stateDirectory, undefined, skippedDatabases); }
    catch (cause) { throw coreForgetsRefusal(cause, "restore"); }
    if (coreForgets.phrases || coreForgets.owed || coreForgets.notes || coreForgets.records) marker.modifications.push({component:"memcore.db",action:`Memory core: ${coreForgets.phrases} forgotten phrases, ${coreForgets.owed} unfinished forgets, ${coreForgets.notes} forgotten notes and ${coreForgets.records} forgotten older memories from the installation being replaced kept forgotten`});
    // Unknown-outcome app actions of the installation being replaced keep blocking their repeats.
    const ledgerRestore = mergeDestinationConnectedLedger(paths.root, prepared.stateDirectory);
    if (ledgerRestore.merged) marker.modifications.push({component:"connected-app-ledger.db",action:`${ledgerRestore.merged} connected app records from the installation being replaced kept, still marked as not known to have finished`});
    // New credentials are made on restore, so these records follow the bot until the same action is resolved.
    detachRestoredLedgerAccounts(prepared.stateDirectory);
    writeFileAtomic(markerPath, JSON.stringify({ ...marker, transactionId: id }) + "\n", { mode: 0o600 });
    moveRestoreDirectory(prepared.stateDirectory, tx.candidate);
    candidate = tx.candidate;
    checkTarget();
    // The same drive can return after the carry saw no database.
    for (const file of skippedDatabases) if (entry(file)) fail("RESTORE_DATA_FOLDER_MISSING");
    const journal: Journal = { version: 1, id, archiveSha256: expectedSha256, snapshotId: prepared.manifest.snapshotId, hadOriginal: originalIdentity !== null, originalIdentity, phase: "prepared" };
    publishJournal(paths.journal, journal);
    journalCreated = true;
    await options.checkpoint?.("prepared");
    if (journal.hadOriginal) moveRestoreDirectory(paths.root, tx.previous, true, checkTarget);
    await options.checkpoint?.("original-renamed");
    journal.phase = "original-moved";
    writeFileAtomic(paths.journal, JSON.stringify(journal) + "\n", { mode: 0o600 }); syncParent(paths.journal);
    await options.checkpoint?.("original-moved");
    // The exclusive installation lease excludes live writers; keep the previous directory intact.
    removeMessageSearchFiles(tx.candidate);
    moveRestoreDirectory(tx.candidate, paths.root, true);
    await options.checkpoint?.("candidate-renamed");
    journal.phase = "candidate-installed";
    writeFileAtomic(paths.journal, JSON.stringify(journal) + "\n", { mode: 0o600 }); syncParent(paths.journal);
    await options.checkpoint?.("candidate-installed");
    if (entry(tx.receipt)) fail("RESTORE_PATH_ALREADY_EXISTS");
    renameWithRetry(paths.journal, tx.receipt); syncParent(tx.receipt);
    return { status: "restored-review-required" as const, snapshotId: journal.snapshotId, archiveSha256: expectedSha256, previousDataDir: journal.hadOriginal ? tx.previous : null, receipt: tx.receipt, activationAvailable: false as const };
  } catch (error) {
    if (error instanceof InstallationSnapshotError && (error.code === "RESTORE_FOLDER_BUSY" || error.code === "RESTORE_FOLDER_BUSY_UNDO")) busy = error;
    // Publishing may succeed before its directory fsync fails. Never remove
    // candidate data while an externally visible journal can refer to it.
    if (!journalCreated && !entry(paths.journal) && candidate && entry(candidate)) rmSync(candidate, { recursive: true, force: true });
    throw error instanceof InstallationSnapshotError ? error : new InstallationSnapshotError(journalCreated ? "RESTORE_INTERRUPTED_REQUIRES_ROLLBACK" : "RESTORE_PREPARATION_FAILED");
  } finally {
    try { if (inspection) rmSync(inspection, { recursive: true, force: true }); }
    catch (cleanupError) {
      // A held file can block cleanup too. Keep the recovery instructions and report the leftover private folder.
      if (!busy) throw cleanupError;
      Object.assign(busy, { retainedDirectory: inspection, cleanupError });
    } finally { lease.release(); }
  }
}

/** Remove the completed installation's prior notice before moving its receipt. An original whose conversations file is damaged cannot
 * take it, and trying again cannot help: RESTORE_UNDO_ORIGINAL_DAMAGED (MC63 notes round 2 task 5), whose sentence says so and names
 * the way on (the restored copy, still waiting for review, can be approved), never "try again". */
function dropUndoNotice(previous: string, journal: Journal): void {
  let db: DatabaseSync | undefined;
  try {
    if (!journal.hadOriginal || !isOriginal(previous, journal)) return;
    const path = join(previous, "messages.db"), st = entry(path);
    if (!st?.isFile() || st.isSymbolicLink()) return;
    db = openSqlite(path, {timeout:1000});
    db.exec("DROP TABLE IF EXISTS restore_boot_wait");
    clearAlarmConsent(db);
  } catch (cause) {throw new InstallationSnapshotError(ledgerDamaged(cause) ? "RESTORE_UNDO_ORIGINAL_DAMAGED" : "RESTORE_ROLLBACK_FAILED", {path: "messages.db", cause});}
  finally {db?.close();}
}

/** The packaged recovery command's sentence for SEPARATE_RESTORE_UNDO_IN_MURAGE. */
export const SEPARATE_RESTORE_UNDO_LINE = "This restore went into a separate installation, so it can only be undone inside Murage: open Murage and choose Undo a restore there. Nothing was changed.";

/** A completed restore's receipt once the original it set aside was removed (MC63 notes round 2 task 4): no Undo is offered for it. */
const originalRemovedReceipt = (receipt: string) => `${receipt}.original-removed`;
const refusedForGood = (error: unknown) => (error as { code?: unknown } | null)?.code === "RESTORE_UNDO_MEMORY_DAMAGED";
/** The copy's own records are damaged (MC63 restore lane final round, item 1): the original is the person's intact data and is kept. */
const copyDamaged = (error: unknown) => (error as { code?: unknown } | null)?.code === "RESTORE_UNDO_COPY_DAMAGED";
/** The copy's forget ledger as last settled into its set-aside original, per data folder and restore (item 3): the ledger carry at the
 * Forget worker's idle runs only when the ledger changed since; the core carry runs each time. Each start settles once (the map is empty). */
const settledLedger = new Map<string, string>();

/** The restored copy's memory ledger, then the memory core's forgets (memcore/restore-forgets.ts), into the original. A copy never approved
 * never started, so no Forget was made in it: over an original whose records are damaged it skips the core carry, by the ledger carry's own
 * rule, and the steps after it give the sentence, never a "try again". `ledger: false` skips a ledger carry already in step. */
function carryUndoMemory(restored: string, original: string, activated: boolean, ledger = true): void {
  if (ledger) carryRestoredMemoryDeletions(restored, original, { activated });
  try { carryCoreForgets(restored, original); }
  catch (cause) { if (activated || !ledgerDamaged(cause)) throw coreForgetsRefusal(cause, "undo"); }
}

/** MC63 notes round 2 task 4: the original a restore set aside holds every word forgotten in the approved copy since. When those Forgets
 * can never be carried into it (RESTORE_UNDO_MEMORY_DAMAGED: refused for good), it is removed, so they never stay at rest. The receipt is
 * retired first (`.original-removed`), so no later Undo makes a startup barrier with nothing to put back; a removal that fails is finished
 * by the next start (settleSetAsideOriginal) or the next Undo. `previous` is proven the original by its identity before this is called. */
function removeSetAsideOriginal(tx: ReturnType<typeof transactionPaths>): boolean {
  const retired = originalRemovedReceipt(tx.receipt);
  if (entry(tx.receipt)) {
    if (entry(retired)) fail("RESTORE_PATH_ALREADY_EXISTS");
    renameWithRetry(tx.receipt, retired); syncParent(retired);
  }
  try { rmSync(tx.previous, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); return true; }
  catch (error) {
    console.warn(`[restore] the original set aside by the restore is removed at the next start (${(error as { code?: unknown })?.code ?? "error"})`);
    return false;
  }
}
/** A retired receipt's original, if part of it is still there: removed, under the same ownership check used for the retained copy. */
function finishOriginalRemoval(tx: ReturnType<typeof transactionPaths>): boolean {
  if (!entry(tx.previous)) return true;
  const retired = originalRemovedReceipt(tx.receipt);
  const journal = readJournal(retired);
  if (!isOriginal(tx.previous, journal)) return false;
  const original = acquireDataDirLease(tx.previous);
  try { return isOriginal(tx.previous, journal) && removeSetAsideOriginal(tx); }
  finally { original.release(); }
}

/** MC63 notes round 2 task 4 (design: the set-aside original is kept in step, not timed out). An approved restore that is never undone
 * keeps its original set aside, which still holds every word forgotten in the restored copy after the restore. Each start of the copy,
 * each time its Forget worker runs out of work and the core Forget routes (server/index.ts) carry both deletion histories into the
 * set-aside original while its lease is held: the Undo's own carries (memory/restore.ts carryRestoredMemoryDeletions, then
 * memcore/restore-forgets.ts), so a later Undo is unchanged, and when a Forget was carried the original's memory search index goes too
 * (no Forget worker runs there; MC63 restore lane final round, item 2). The copy's ledger is read whole only when its watermark moved
 * since the last settle (item 3). A carry refused for good removes the original and retires its Undo (removeSetAsideOriginal). Damage in
 * the copy never does (item 1): the original is the person's intact data, so it stays set aside as it is and the Undo says to contact
 * support. A passing failure (a file busy) is tried again at the next run; a newer Murage's original is left for the Undo's update
 * sentence. Never throws. */
export function settleSetAsideOriginal(dataDir: string): "none" | "in-step" | "removed" | "pending" {
  try {
    const review = readRestoreReview(dataDir);
    if (review?.status !== "reviewed" || typeof review.transactionId !== "string") return "none";
    const paths = rootPaths(dataDir), tx = transactionPaths(paths.root, review.transactionId);
    if (entry(originalRemovedReceipt(tx.receipt))) return finishOriginalRemoval(tx) ? "removed" : "pending";
    if (entry(paths.journal) || !entry(tx.receipt) || !entry(tx.previous)) return "none";
    const journal = readJournal(tx.receipt);
    if (!journal.hadOriginal || !isOriginal(tx.previous, journal)) return "none";
    const original = acquireDataDirLease(tx.previous);
    try {
      if (!isOriginal(tx.previous, journal)) return "none";
      const key = `${paths.root}\u0000${review.transactionId}`, mark = memoryLedgerWatermark(paths.root) ?? "none";
      try { carryUndoMemory(paths.root, tx.previous, true, settledLedger.get(key) !== mark); settledLedger.set(key, mark); }
      catch (error) {
        if (copyDamaged(error)) {
          // a verdict on this ledger: read again only once it changes; the original is kept
          settledLedger.set(key, mark);
          console.warn("[restore] the restored copy's records are damaged, so its Forgets can't be carried into the original it set aside; that original is kept as it is");
          return "pending";
        }
        if (!refusedForGood(error)) throw error;
        const removed = removeSetAsideOriginal(tx);
        console.warn("[restore] the Forgets made in the restored copy can never be carried into the original it set aside; Undo a restore is no longer offered for it");
        return removed ? "removed" : "pending";
      }
      return "in-step";
    } finally { original.release(); }
  } catch (error) {
    console.warn(`[restore] the original set aside by the restore was not brought in step yet; tried again later (${(error as { code?: unknown })?.code ?? "error"})`);
    return "pending";
  }
}

/** Roll back an interrupted switch, or undo a completed restore still held
 * behind its review marker. Restored candidate data is retained, not deleted.
 * A restore into a folder that held no installation (hadOriginal=false) is a separate installation: undoing it hands the next start back to
 * the original folder, which this journal cannot name, and a Forget made in the restored copy is in its ledger alone. Only a caller that has
 * already carried those Forgets into the original (electron/main.mjs runDesktopRecovery, carryUndoneSelectionForgets) passes
 * `forgetsCarried`; every other caller, the packaged recovery command included, is refused before anything moves (MC63). Finishing an
 * Undo already past its startup barrier needs no proof: only a proven Undo can have published it. */
export function rollbackInstallationRestore(dataDir: string, options: { checkpoint?: (phase: "rollback-started" | "candidate-retained" | "original-restored") => void; forgetsCarried?: true } = {}) {
  const paths = rootPaths(dataDir);
  const lease = acquireDataDirLeaseForProcess(paths.root);
  try {
    let journalFile = paths.journal;
    if (!entry(journalFile)) {
      const markerFile = join(paths.root, RESTORE_REVIEW_FILE);
      const stat = entry(markerFile);
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) fail("NO_RESTORE_TO_ROLL_BACK");
      let marker: { transactionId?: unknown };
      try { marker = JSON.parse(readFileSync(markerFile, "utf8")); } catch { fail("INVALID_RESTORE_JOURNAL"); }
      if (typeof marker.transactionId !== "string") fail("NO_RESTORE_TO_ROLL_BACK");
      journalFile = transactionPaths(paths.root, marker.transactionId).receipt;
      // the original this restore set aside was removed (MC63 notes round 2 task 4): nothing to put back
      if (!entry(journalFile) && entry(originalRemovedReceipt(journalFile))) {
        const removed = finishOriginalRemoval(transactionPaths(paths.root, marker.transactionId));
        fail(removed ? "RESTORE_UNDO_ORIGINAL_REMOVED" : "RESTORE_UNDO_ORIGINAL_REMOVAL_PENDING");
      }
    }
    const journal = readJournal(journalFile);
    // Only a fresh Undo (from the receipt) is refused. A hadOriginal=false journal already at paths.journal was left either by a restore that
    // never reached its receipt (never selected, never started: the journal is a startup barrier) or by an Undo that had the proof and
    // stopped before its receipt rename; finishing either carries no Forget past the original (MC63 n1c).
    if (!journal.hadOriginal && journalFile !== paths.journal && options.forgetsCarried !== true) fail("SEPARATE_RESTORE_UNDO_IN_MURAGE");
    const tx = transactionPaths(paths.root, journal.id);
    // rv-memgate1o item 5: the restored copy may have been approved and used, and a Forget made there is in its ledger alone. Its ledger,
    // then the memory core's forgets (carryUndoMemory), go into the original before anything moves, or the Undo is refused with both
    // folders as they are: the original never comes back holding words the owner forgot after the restore. Both carries must succeed
    // before publishing the rollback barrier or moving either folder.
    if (journal.hadOriginal && entry(tx.previous) && isOriginal(tx.previous, journal) && entry(paths.root)) {
      assertCandidate(paths.root, journal.id);
      const activated = readRestoreReview(paths.root)?.status !== "review-required";
      try { carryUndoMemory(paths.root, tx.previous, activated); }
      catch (error) {
        // refused for good (MC63 notes round 2 task 4): the original would keep the words forgotten in the copy at rest, so it is removed
        // and the person told plainly; an interrupted restore's journal (a startup barrier) is never left with nothing to put back. Damage
        // in the copy (RESTORE_UNDO_COPY_DAMAGED) is not refused for good this way: the original is kept as it is (item 1)
        if (!activated || !refusedForGood(error) || journalFile === paths.journal) throw error;
        const removed = removeSetAsideOriginal(tx);
        throw new InstallationSnapshotError(removed ? "RESTORE_UNDO_ORIGINAL_REMOVED" : "RESTORE_UNDO_ORIGINAL_REMOVAL_PENDING", {
          path: (error as { path?: string }).path,
          cause: error,
        });
      }
    }
    // A completed restore's receipt must become a startup barrier BEFORE
    // any rollback rename. The root (and its review marker) may disappear.
    if (journalFile !== paths.journal) {
      dropUndoNotice(tx.previous, journal);
      renameWithRetry(journalFile, paths.journal); syncParent(paths.journal);
      journalFile = paths.journal;
    }
    options.checkpoint?.("rollback-started");
    if (journal.hadOriginal) {
      if (entry(tx.previous)) {
        if (!isOriginal(tx.previous, journal)) fail("RESTORE_ORIGINAL_IDENTITY_CHANGED");
        if (entry(paths.root)) {
          assertCandidate(paths.root, journal.id);
          moveRestoreDirectory(paths.root, tx.retainedCandidate, true);
        }
        options.checkpoint?.("candidate-retained");
        removeMessageSearchFiles(tx.previous);
        moveRestoreDirectory(tx.previous, paths.root, true);
        options.checkpoint?.("original-restored");
      // The rename may have completed before the process died. Prove the
      // actual original directory is back instead of trusting journal phase.
      } else if (!isOriginal(paths.root, journal)) fail("RESTORE_ORIGINAL_UNAVAILABLE");
    } else if (entry(paths.root)) {
      assertCandidate(paths.root, journal.id);
      moveRestoreDirectory(paths.root, tx.retainedCandidate, true);
      options.checkpoint?.("candidate-retained");
    }
    const receipt = `${tx.receipt}.rolled-back`;
    if (entry(receipt)) fail("RESTORE_PATH_ALREADY_EXISTS");
    renameWithRetry(journalFile, receipt); syncParent(receipt);
    return { status: "rolled-back" as const, receipt, retainedCandidate: entry(tx.retainedCandidate) ? tx.retainedCandidate : entry(tx.candidate) ? tx.candidate : null };
  } catch (error) { throw error instanceof InstallationSnapshotError ? error : new InstallationSnapshotError("RESTORE_ROLLBACK_FAILED"); }
  finally { lease.release(); }
}
