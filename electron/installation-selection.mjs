import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireDataDirLease, dataDirLeasePaths, inspectDataDirLease } from "./data-dir-lease.mjs";
import { interruptedRestoreWords } from "./update-recovery-copy.mjs";
import { assertRestoreReviewed, readRestoreReview } from "./restore-review.mjs";
import { restoredConnectionProfile } from "./restored-connections.mjs";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const fail = () => { throw Object.assign(new Error("The saved installation selection requires recovery. Retained data was not changed."), { code: "INSTALLATION_SELECTION_INVALID" }); };
const canonical = value => dataDirLeasePaths(value).canonicalDataDir;
const digest = value => createHash("sha256").update(value).digest("hex");
function entry(file) { try { return lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; } }
function directory(file) { const stat = entry(file); if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(); return stat; }
function identity(file) { const stat = directory(file); return { dev: String(stat.dev), ino: String(stat.ino) }; }
const sameIdentity = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
function overlap(a, b) {
  // Match the lease's conservative Darwin path identity.
  if (process.platform === "darwin") { a = a.normalize("NFC").toLowerCase(); b = b.normalize("NFC").toLowerCase(); }
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}
function locations(userData, requestedRoot, id) {
  directory(userData);
  const profile = canonical(userData), requested = canonical(requestedRoot);
  const storage = path.join(profile, "recovered-installations");
  if (entry(storage)) directory(storage);
  if (canonical(storage) !== storage) fail();
  const selector = path.join(profile, `installation-selection-${digest(dataDirLeasePaths(requested).leasePath)}.json`);
  const container = id ? path.join(storage, id) : null;
  return { requested, storage, selector, container, dataDirectory: container ? path.join(container, "data") : null };
}
function bytes(file) {
  const stat = entry(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384) fail();
  return readFileSync(file, "utf8");
}
function parse(raw) {
  let value; try { value = JSON.parse(raw); } catch { fail(); }
  if (!value || Object.keys(value).sort().join() !== ["version", "id", "requestedRoot", "originalRoot", "containerIdentity", "snapshotId", "archiveSha256", "transactionId"].sort().join() ||
      value.version !== 1 || !uuid.test(value.id) || !uuid.test(value.snapshotId) || !uuid.test(value.transactionId) || !hash.test(value.archiveSha256) ||
      typeof value.requestedRoot !== "string" || typeof value.originalRoot !== "string" || !value.containerIdentity ||
      Object.keys(value.containerIdentity).sort().join() !== "dev,ino" || !/^\d+$/.test(value.containerIdentity.dev) || !/^\d+$/.test(value.containerIdentity.ino)) fail();
  return value;
}
function validRestoredTarget(dataDirectory) {
  directory(dataDirectory);
  if (canonical(dataDirectory) !== dataDirectory) fail();
  const review = readRestoreReview(dataDirectory), connections = restoredConnectionProfile(dataDirectory);
  if (!review || !connections || review.version !== 1 || !["review-required", "reviewed"].includes(review.status) ||
      !uuid.test(review.transactionId) || !uuid.test(review.snapshotId) || !hash.test(review.archiveSha256)) fail();
  return review;
}
function syncParent(file) {
  if (process.platform === "win32") return;
  const fd = openSync(path.dirname(file), "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The selector's record, checked against its own container. */
function selectedRecord(userData, requestedRoot) {
  const initial = locations(userData, requestedRoot), raw = bytes(initial.selector);
  if (raw === null) return null;
  const record = parse(raw), places = locations(userData, requestedRoot, record.id);
  if (record.requestedRoot !== places.requested || overlap(places.storage, canonical(record.originalRoot)) ||
      !sameIdentity(identity(places.container), record.containerIdentity) || canonical(places.container) !== places.container ||
      bytes(path.join(places.container, "selection-record.json")) !== raw) fail();
  return { raw, record, places };
}
/** "Undo a restore" of a separate installation moves its data aside and
 * writes `<receipt>.rolled-back`. The selection then has nothing to open, and
 * every start failed with STARTUP_FAILED (0.1.60 Windows re-test 3 D2). Only
 * that exact, completed undo retires it: the selector is renamed (kept, never
 * deleted) and the original installation opens again. */
function undone(selected) {
  const { record, places } = selected;
  if (entry(places.dataDirectory)) return false;
  const receipt = entry(path.join(places.container, `.data.restore-${record.transactionId}.receipt.json.rolled-back`));
  return Boolean(receipt?.isFile() && !receipt.isSymbolicLink());
}
/** The Undo of the selected restore (only the desktop's, after it carried the copy's Forgets into the original: server/installation-restore.ts
 * rollbackInstallationRestore) may stop after the copy was moved aside and before its receipt rename. The restore's own journal is then still
 * the startup barrier beside the missing copy, which is kept as `.retained`, and the selection had nothing to open (MC63 n1c). Only that last
 * rename was left: it is finished here, under the copy's lease, as the recovery command's rollback would, and the original opens. */
function finishInterruptedUndo(selected) {
  const { record, places } = selected;
  if (entry(places.dataDirectory)) return;
  const journal = `${dataDirLeasePaths(places.dataDirectory).leasePath}.restore.json`;
  const base = path.join(places.container, `.data.restore-${record.transactionId}`), receipt = `${base}.receipt.json.rolled-back`, retained = entry(`${base}.retained`);
  if (entry(receipt) || !retained?.isDirectory() || retained.isSymbolicLink()) return;
  const raw = bytes(journal);
  let transaction; try { transaction = JSON.parse(raw); } catch { return; }
  if (transaction?.version !== 1 || transaction.id !== record.transactionId || transaction.hadOriginal !== false ||
      transaction.snapshotId !== record.snapshotId || transaction.archiveSha256 !== record.archiveSha256) return;
  const lease = acquireDataDirLease(places.dataDirectory);
  try {
    if (entry(places.dataDirectory) || entry(receipt) || bytes(journal) !== raw) fail();
    renameSync(journal, receipt); syncParent(receipt);
  } finally { lease.release(); }
}
function retire(selected) {
  const retired = `${selected.places.selector}.${selected.record.id}.retired`;
  if (entry(retired)) fail();
  renameSync(selected.places.selector, retired); syncParent(retired);
}
/** Called after a successful undo in the selected installation, with that undo's receipt. Returns "kept", the selection kept, when the undo
 * was of a later restore made inside the selected copy: its receipt is another transaction's, the copy is back as it was and its own
 * restore's receipt is still there (MC63 n1c). */
export function retireUndoneInstallationSelection(userData, requestedRoot, dataDirectory, undoneReceipt) {
  const selected = selectedRecord(userData, requestedRoot);
  if (!selected) return false;
  const { record, places } = selected;
  if (canonical(dataDirectory) !== places.dataDirectory) fail();
  if (!undone(selected)) {
    const inner = typeof undoneReceipt === "string" && path.dirname(undoneReceipt) === places.container &&
      /^\.data\.restore-([a-f0-9-]{36})\.receipt\.json\.rolled-back$/.exec(path.basename(undoneReceipt));
    const innerReceipt = inner && uuid.test(inner[1]) && inner[1] !== record.transactionId ? entry(undoneReceipt) : null;
    const own = entry(path.join(places.container, `.data.restore-${record.transactionId}.receipt.json`));
    if (innerReceipt?.isFile() && !innerReceipt.isSymbolicLink() && own?.isFile() && !own.isSymbolicLink() && entry(places.dataDirectory)) return "kept";
    fail();
  }
  retire(selected);
  return true;
}

/** MC63 (rv-restoreforget1 note 5): a restore into a separate installation that was refused or stopped before its selection was published
 * leaves a half-made copy holding the backup's words, among them words forgotten since; nothing will ever open it. It is removed. A
 * marker beside it (`.discard-<id>.json`) is written when the container is allocated (MC63 notes round 2 task 2: a crash or power loss
 * before the restore finishes leaves it too) and removed only when the selection is published or the copy is gone, so a removal that
 * fails (a file held open on Windows, a crash) is tried again at the next start (sweepDiscardedSeparateInstallations, from
 * resolveInstallationSelection). Never removed: a copy the selector names, one whose data a live owner still holds (a restore under
 * way), or one whose container is no longer the one this start made. "removed", "pending" (the next start goes on) or "kept"; never
 * throws. */
export function discardSeparateInstallation(allocated) {
  try {
    const current = locations(allocated.userData, allocated.requested, allocated.id);
    if (current.container !== allocated.container || bytes(current.selector) !== allocated.previous) return "kept";
    const stat = entry(current.container);
    if (!stat) return "removed";
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameIdentity({ dev: String(stat.dev), ino: String(stat.ino) }, allocated.containerIdentity)) return "kept";
    const marker = discardMarker(current.storage, allocated.id);
    if (!entry(marker)) writeDiscardMarker(marker, allocated.id, allocated.containerIdentity, current.selector);
    return removeDiscarded(current.container, marker) ? "removed" : "pending";
  } catch (error) {
    console.warn(`[recovery] a refused separate restore could not be set to be removed (${error?.code ?? "error"})`);
    return "kept";
  }
}
const discardMarker = (storage, id) => path.join(storage, `.discard-${id}.json`);
/** The installation a marker belongs to: its selector's file name (one per requested data folder; recovered-installations is shared by
 * every installation of the profile). MC63 restore lane final round, item 4. */
const markerOwner = selector => path.basename(selector);
function writeDiscardMarker(marker, id, containerIdentity, selector) {
  writeFileSync(marker, JSON.stringify({ version: 1, id, containerIdentity, owner: markerOwner(selector) }) + "\n", { flag: "wx", mode: 0o600, flush: true }); syncParent(marker);
}
function removeDiscarded(container, marker) {
  try {
    rmSync(container, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    unlinkSync(marker); syncParent(marker);
    return true;
  } catch (error) {
    console.warn(`[recovery] a refused separate restore's folder is removed at the next start (${error?.code ?? "error"})`);
    return false;
  }
}
/** The removals discardSeparateInstallation could not finish, and the copies a crash left before their selection was published, removed;
 * `selectedId` (the copy the selector names) is never touched, only a marker its publication could not remove. A copy whose data a live
 * owner holds (a restore under way, in this process or another) is left for a later start. Only this installation's markers (`selector`,
 * markerOwner) are looked at: another installation's copy, published or not, waits for that installation's own start, and a marker that
 * names no owner (written before the owner was recorded) is never swept (MC63 restore lane final round, item 4). */
function sweepDiscardedSeparateInstallations(storage, selector, selectedId) {
  let names;
  try { names = entry(storage) ? readdirSync(storage) : []; } catch { return; }
  for (const name of names) {
    const id = /^\.discard-(.+)\.json$/.exec(name)?.[1];
    if (!id || !uuid.test(id)) continue;
    const marker = path.join(storage, name), container = path.join(storage, id);
    if (id === selectedId) { try { unlinkSync(marker); syncParent(marker); } catch { /* tried again at the next start */ } continue; }
    try {
      const record = JSON.parse(bytes(marker));
      if (record?.id !== id || record.owner !== markerOwner(selector)) continue;
      const stat = entry(container);
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || !sameIdentity({ dev: String(stat.dev), ino: String(stat.ino) }, record.containerIdentity))) continue;
      if (stat && inspectDataDirLease(path.join(container, "data")).status !== "available") continue;
      removeDiscarded(container, marker);
    } catch { /* tried again at the next start */ }
  }
}

/** The folder a separately restored copy was made for, from the copy's own record (also once the copy was undone); null for any other folder. */
export function requestedRootOfCopy(userData, dataDirectory) {
  try {
    const container = path.dirname(dataDirectory), id = path.basename(container);
    if (path.basename(dataDirectory) !== "data" || !uuid.test(id) || canonical(path.dirname(container)) !== path.join(canonical(userData), "recovered-installations")) return null;
    const record = parse(bytes(path.join(container, "selection-record.json")));
    return record.id === id && path.isAbsolute(record.requestedRoot) ? record.requestedRoot : null;
  } catch { return null; }
}

function originalDataStamp(root) {
  try {
    const folder = directory(root);
    const db = lstatSync(path.join(root, "messages.db"), { bigint: true });
    if (db.isFile() && db.size && db.ino && folder.ino) {
      return digest([root, folder.dev, folder.ino, folder.birthtimeMs, db.dev, db.ino, db.birthtimeNs, db.size, db.mtimeNs].join(":"));
    }
  } catch { /* No assurance about data we could not identify. */ }
  return null;
}

function clearOpening(file, raw) {
  try {
    if (bytes(file) === raw) { unlinkSync(file); syncParent(file); }
  } catch { /* A notice cannot change the outcome of a restore. */ }
}

/** The worker has no journal yet while opening the archive. Keep only a generation and a local fingerprint. */
export function beginRestoreOpening({ userData, dataDirectory, requestedRoot = dataDirectory }) {
  if (!userData || !dataDirectory) return;
  const file = locations(userData, requestedRoot).selector + ".opening";
  const id = randomUUID(), pending = file + "." + id;
  const raw = JSON.stringify({ id, stamp: originalDataStamp(dataDirectory) });
  writeFileSync(pending, raw, { flag: "wx", mode: 0o600, flush: true });
  try { renameSync(pending, file); syncParent(file); }
  finally { if (entry(pending)) unlinkSync(pending); }
  return () => clearOpening(file, raw);
}

function openingNotice(file) {
  try {
    const raw = bytes(file);
    if (!raw) return {};
    const record = JSON.parse(raw);
    if (!uuid.test(record?.id)) return {};
    return { interrupted(root, language, show) {
      // A published switch or a pending rollback has its own recovery page.
      try { assertRestoreReviewed(root); } catch { clearOpening(file, raw); return; }
      const kept = hash.test(record.stamp) && record.stamp === originalDataStamp(root);
      show(interruptedRestoreWords(language, kept));
      clearOpening(file, raw);
    } };
  } catch { return {}; }
}

/** Selection is scoped to the exact requested root. Never falls back when a
 * selected installation is missing, redirected or lacks its restore barrier,
 * except after that installation's restore was undone (see undone()). */
export function resolveInstallationSelection(userData, requestedRoot) {
  const initial = locations(userData, requestedRoot);
  const selected = selectedRecord(userData, requestedRoot);
  sweepDiscardedSeparateInstallations(initial.storage, initial.selector, selected?.record.id ?? null);
  const notice = openingNotice(initial.selector + ".opening");
  if (!selected) return { dataDirectory: initial.requested, selected: false, ...notice };
  const { record, places } = selected;
  finishInterruptedUndo(selected);
  if (undone(selected)) { retire(selected); return { dataDirectory: initial.requested, selected: false }; }
  validRestoredTarget(places.dataDirectory);
  return { dataDirectory: places.dataDirectory, selected: true, originalRoot: record.originalRoot, ...notice };
}

/** A main-owned plan names a new leaf but performs no write before consent. */
export function planSeparateInstallation(userData, requestedRoot, originalRoot) {
  const id = randomUUID(), places = locations(userData, requestedRoot, id), original = canonical(originalRoot);
  if (overlap(places.storage, original) || overlap(places.storage, places.requested) || entry(places.container)) fail();
  // Existing selector is validated before it can be deliberately replaced.
  resolveInstallationSelection(userData, requestedRoot);
  return Object.freeze({ ...places, userData, originalRoot: original, id, previous: bytes(places.selector) });
}

export function allocateSeparateInstallation(plan) {
  const current = locations(plan.userData, plan.requested, plan.id);
  if (current.dataDirectory !== plan.dataDirectory || bytes(current.selector) !== plan.previous || overlap(current.storage, plan.originalRoot)) fail();
  mkdirSync(current.storage, { recursive: true, mode: 0o700 });
  directory(current.storage);
  if (canonical(current.storage) !== current.storage) fail();
  mkdirSync(current.container, { mode: 0o700 }); // Exclusive; never adopts an existing destination.
  const containerIdentity = identity(current.container);
  // before the worker writes a byte of the backup into it: until its selection is published, the copy is owed a removal (MC63 notes
  // round 2 task 2), so a crash before the restore finishes leaves nothing at rest after the next start
  try { writeDiscardMarker(discardMarker(current.storage, plan.id), plan.id, containerIdentity, current.selector); }
  catch (error) { rmSync(current.container, { recursive: true, force: true }); throw error; }
  return Object.freeze({ ...plan, containerIdentity });
}

/** Publish only after a successful hash-bound restore and actual worker exit.
 * The new container/receipt remains retained if publication fails. */
export function publishInstallationSelection(plan, result) {
  const current = locations(plan.userData, plan.requested, plan.id);
  if (!sameIdentity(identity(current.container), plan.containerIdentity) || canonical(current.container) !== current.container ||
      bytes(current.selector) !== plan.previous || overlap(current.storage, plan.originalRoot)) fail();
  const review = validRestoredTarget(current.dataDirectory);
  if (result?.ok !== true || result.operation !== "restore" || result.status !== "restored-review-required" || result.activationAvailable !== false ||
      result.previousDataDir !== null || result.snapshotId !== review.snapshotId || (result.sha256 ?? result.archiveSha256) !== review.archiveSha256) fail();
  const receipt = path.join(current.container, `.data.restore-${review.transactionId}.receipt.json`);
  if (result.receipt !== receipt) fail();
  let transaction; try { transaction = JSON.parse(bytes(receipt)); } catch { fail(); }
  if (transaction?.version !== 1 || transaction.id !== review.transactionId || transaction.hadOriginal !== false || transaction.phase !== "candidate-installed" ||
      transaction.snapshotId !== review.snapshotId || transaction.archiveSha256 !== review.archiveSha256) fail();
  const record = { version: 1, id: plan.id, requestedRoot: plan.requested, originalRoot: plan.originalRoot, containerIdentity: plan.containerIdentity,
    snapshotId: review.snapshotId, archiveSha256: review.archiveSha256, transactionId: review.transactionId };
  const raw = JSON.stringify(record) + "\n";
  writeFileSync(path.join(current.container, "selection-record.json"), raw, { flag: "wx", mode: 0o600, flush: true });
  const pending = `${current.selector}.${plan.id}.pending`;
  writeFileSync(pending, raw, { flag: "wx", mode: 0o600, flush: true });
  try {
    if (bytes(current.selector) !== plan.previous) fail();
    renameSync(pending, current.selector); syncParent(current.selector);
  } finally { if (entry(pending)) unlinkSync(pending); }
  // selected: the copy is no longer owed a removal; a marker left here is dropped by the next start's sweep, which never removes the
  // selected copy
  const marker = discardMarker(current.storage, plan.id);
  try { unlinkSync(marker); syncParent(marker); } catch { /* the next start drops it */ }
  return { dataDirectory: current.dataDirectory, originalRoot: plan.originalRoot };
}
