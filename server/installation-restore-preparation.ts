import { OWNER_STREAM, packedOwnerPaths } from "./installation-owner-files.ts";
import { EFFORT_LEVELS } from "./contracts.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "./counted-fs.ts";
import { constants, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { openSqlite, type DatabaseSync } from "./sqlite-open.ts";
import { inspectArchiveEntries, inspectInstallationArchive, type ArchiveLimits, type InstallationArchiveManifest } from "./installation-archive.ts";
import { MAX_BACKUP_FILES } from "../shared/backup-limits.ts";
import { InstallationSnapshotError, inspectInstallationDatabase } from "./installation-database-snapshot.ts";
import { projectOwnerPreferences, projectWebReadPermission, projectWebSearchPermission } from "./installation-state-snapshot.ts";
import { DEFAULT_INSTANCES } from "./default-instances.ts";
import { RESTORED_CONNECTIONS_FILE } from "../electron/restored-connections.mjs";
import { RESTORE_REVIEW_FILE } from "../electron/restore-review.mjs";
import { isRestorableDataDirName } from "./data-dir-inventory.ts";
import { fileDisplayOf } from "../shared/file-display.ts";
/** Said in the restore review for a name that is not an exact inventory row. */
export const RESTORE_UNRECOGNISED = "Not something Murage restores, so the restore leaves it out";
import { notificationPreferencesSchema } from "../shared/notification-preferences.ts";
import { hermesProfileCarry } from "../shared/hermes-profile-name.ts";
import { settleFtsCopy } from "./settle-copy.ts";
import { refreshApprovalTriggers } from "./decision/records.ts";
import legacyTriggers from "./decision/approval-triggers-legacy.json" with { type: "json" };
import { discardInboxProjection } from "./inbox.ts";
import { validateSharingPaused } from "./sharing-restore.ts";
import { prepareRestoredDatabase, prepareRestoredRecords, readRestoreJson, writeRestoreJsonAtomic, type RestoreIo } from "./restore-prep-core.ts";

type RecordValue = Record<string, unknown>;

/** Older backups omitted answered cards but retained the branch index. Only bridge a listed omission
 * when the approval receipt, storage sequence and both links through the empty slot agree. */
function linkOmittedApprovals(db: DatabaseSync, omitted: Set<string>) {
  if (!omitted.size || !db.prepare("PRAGMA table_info(messages)").all().some(row => row.name === "seq") ||
    db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('approval_records','msg_branch','thread_key')").all().length !== 3) return;
  const links = db.prepare(`SELECT c.rowid AS child, c.thread_id AS thread, a.chat_message_id AS lost, p.id AS parent
    FROM messages p JOIN msg_branch b ON b.mrow=p.rowid JOIN msg_branch gap ON gap.mrow=b.next
    JOIN messages c ON c.rowid=gap.next AND c.thread_id=p.thread_id AND c.seq=p.seq+2
    JOIN thread_key k ON k.thread_id=c.thread_id AND k.state=2
    JOIN approval_records a ON a.thread_id=c.thread_id AND a.chat_message_id=json_extract(c.json,'$.parentId')
    WHERE a.source_kind='engine' AND a.state='answered' AND p.rowid<gap.mrow AND gap.mrow<c.rowid
      AND NOT EXISTS (SELECT 1 FROM messages WHERE rowid=gap.mrow)
      AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id=c.thread_id AND id=a.chat_message_id)
    GROUP BY c.rowid HAVING count(*)=1`).all();
  // An out-of-order branch could close a loop. Leave it alone.
  const forward = db.prepare(`SELECT 1 FROM messages m JOIN messages p ON p.thread_id=m.thread_id
    AND p.id=json_extract(m.json,'$.parentId') WHERE m.thread_id=? AND p.rowid>m.rowid LIMIT 1`);
  const splice = db.prepare("UPDATE messages SET json=json_set(json,'$.parentId',?) WHERE rowid=?");
  for (const link of links) {
    if (omitted.has(`messages.db/conversation ${link.thread}/message ${link.lost}`) && !forward.get(link.thread)) splice.run(link.parent, link.child);
  }
}
const object = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value);
function fail(code: string): never { throw new InstallationSnapshotError(code); }
const id = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,160}$/.test(value);
// The one real refusal (1.0.6): a name the restore writes itself, its review
// notes, its fresh connection profile and its quarantine folder. An archive that
// carries one could overwrite or pre-seed the restore's own record, so it stops
// with RESERVED_RESTORE_COMPONENT and nothing changes. Every other name a restore
// does not install (credentials, device pairings, script-access grants, runtime
// state, unknown leftovers) is left out and listed below instead: never
// installed, never a reason to fail the whole restore, and still in the backup file.
const RESTORE_MARKERS = new Set<string>([RESTORE_REVIEW_FILE, RESTORED_CONNECTIONS_FILE, "restore-provenance.json", "recovery-quarantine"]);
const restoreMarker = (path: string): boolean => RESTORE_MARKERS.has(path.split("/")[0]!.toLowerCase());

/** A name this system can hold as it is. */
function localName(name: string): boolean {
  if (!name || name === "." || name === ".." || /[/\0]/.test(name)) return false;
  if (process.platform !== "win32") return true;
  return !/[\\:<>"|?*\x00-\x1f]/.test(name) && !/[ .]$/.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
function exists(path: string) { try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } }

/** Review notes for one kind of left-out entry. Up to REVIEW_NOTES_EACH entries get a line each; more become one counted line
 * naming the first REVIEW_NOTE_EXAMPLES. A data copy with 10,184 skill shortcuts wrote a 4.5 MB restore-review.json, over the
 * reader's 1 MiB cap (electron/restore-review.mjs), so the restore finished and its review refused every time. */
export const REVIEW_NOTES_EACH = 20, REVIEW_NOTE_EXAMPLES = 5;
function noteEach(modifications: Array<{ component: string; action: string }>, items: Array<{ component: string; action: string }>, folded: (count: number) => string) {
  if (items.length <= REVIEW_NOTES_EACH) { modifications.push(...items); return; }
  const examples = items.slice(0, REVIEW_NOTE_EXAMPLES).map(item => item.component.length > 200 ? `${item.component.slice(0, 200)}...` : item.component);
  modifications.push({ component: examples.join(", "), action: folded(items.length) });
}
/** The marker stays well under the 1 MiB its reader accepts, leaving room for the lines restore and activation add later. */
export const MAX_RESTORE_REVIEW_BYTES = 512 * 1024;
/** Every other kind of note (sharing repairs name one conversation or room each, left-out top-level names one name each) folds
 * the same way: lines whose words match once names, numbers and paths are set aside keep their first examples, and the rest
 * become one counted line. A line naming the deletion ledger is never folded (deletionLedgerNotice reads it). */
export function foldReviewNotes(modifications: Array<{ component: string; action: string }>): Array<{ component: string; action: string }> {
  const shape = (line: { action: string }) => line.action.split(/\s+/).map(word => /[\d/\\]|^.{25,}$/.test(word) ? "*" : word).join(" ");
  const counts = new Map<string, number>();
  for (const line of modifications) counts.set(shape(line), (counts.get(shape(line)) ?? 0) + 1);
  const kept: Array<{ component: string; action: string }> = [], seen = new Map<string, number>();
  for (const line of modifications) {
    const key = shape(line), total = counts.get(key)!;
    if (total <= REVIEW_NOTES_EACH || line.action.includes("ledger")) { kept.push(line); continue; }
    const at = (seen.get(key) ?? 0) + 1; seen.set(key, at);
    if (at <= REVIEW_NOTE_EXAMPLES) kept.push(line);
    if (at === REVIEW_NOTE_EXAMPLES) kept.push({ component: line.component, action: `${total - REVIEW_NOTE_EXAMPLES} more changes like the ${REVIEW_NOTE_EXAMPLES} above` });
  }
  return kept;
}
/** Files moved to recovery-quarantine are all kept there; the marker names the first of them. */
export const REVIEW_QUARANTINE_NAMED = 200;

/** Put back what a bot's folder held besides plain files (audit A-01): each
 * extra name of a hard-linked file as its own copy, each shortcut as a
 * shortcut (never followed), and each real name that had to be stored under
 * a safe spelling, where this system allows it. What can't be put back is
 * kept under its stored name and listed in the restore's review notes. */
function materializeOwnerEntries(state: string, manifest: InstallationArchiveManifest, modifications: Array<{ component: string; action: string }>) {
  const inside = (path: string) => join(state, ...path.split("/"));
  const linkPaths = new Set((manifest.links ?? []).map(link => link.path.toLowerCase()));
  const underLink = (path: string) => { const parts = path.toLowerCase().split("/"); for (let index = 1; index < parts.length; index++) if (linkPaths.has(parts.slice(0, index).join("/"))) return true; return false; };
  for (const copy of manifest.copies ?? []) {
    if (underLink(copy.path) || underLink(copy.from)) fail("UNSAFE_ARCHIVE_PATH");
    mkdirSync(dirname(inside(copy.path)), { recursive: true, mode: 0o700 });
    copyFileSync(inside(copy.from), inside(copy.path), constants.COPYFILE_EXCL);
  }
  const outside: Array<{ component: string; action: string }> = [], notMade: Array<{ component: string; action: string }> = [], renamed: Array<{ component: string; action: string }> = [];
  for (const link of manifest.links ?? []) {
    if (underLink(link.path)) fail("UNSAFE_ARCHIVE_PATH");
    // Only a shortcut that stays inside the restored data folder comes back
    // (Kimi audit #2): a relative target that resolves there. Anything else
    // (an absolute target, one leading out) is left out and listed.
    const resolved = resolve(dirname(inside(link.path)), link.target);
    if (isAbsolute(link.target) || /^[A-Za-z]:|^[\\/]/.test(link.target) || !(resolved === state || resolved.startsWith(state + sep))) {
      outside.push({ component: link.path, action: `Shortcut to ${link.target} left out: it pointed outside Murage's data folder` });
      continue;
    }
    mkdirSync(dirname(inside(link.path)), { recursive: true, mode: 0o700 });
    try { symlinkSync(link.target, inside(link.path), process.platform === "win32" ? link.type : undefined); }
    catch (error) {
      // Windows lets only some accounts make shortcuts of this kind.
      if (!["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
      notMade.push({ component: link.path, action: `Shortcut to ${link.target} could not be re-created on this computer` });
    }
  }
  // Deepest first, so each rename changes only the last part of a path whose
  // folders still have their stored spelling.
  const names = [...(manifest.names ?? [])].sort((a, b) => b.path.split("/").length - a.path.split("/").length || (a.path < b.path ? -1 : 1));
  for (const entry of names) {
    if (underLink(entry.path)) fail("UNSAFE_ARCHIVE_PATH");
    const from = inside(entry.path), to = join(dirname(from), entry.name);
    if (!exists(from)) continue;
    if (!localName(entry.name) || exists(to)) {
      renamed.push({ component: entry.path, action: `Restored as ${entry.path.split("/").pop()} because this computer can't hold the name ${entry.name} there` });
      continue;
    }
    renameSync(from, to);
  }
  noteEach(modifications, outside, count => `${count} shortcuts left out: they pointed outside Murage's data folder`);
  noteEach(modifications, notMade, count => `${count} shortcuts could not be re-created on this computer`);
  noteEach(modifications, renamed, count => `${count} files were restored with different names because this computer does not allow their original names there`);
}

export interface RecoveryProjection {
  files: InstallationArchiveManifest["files"];
  recovery: InstallationArchiveManifest;
  signal?: AbortSignal;
  onRead: (bytes: number) => void;
}

/** Prepare a private review-only candidate. It never replaces an installation
 * and does not clear the startup barrier. The original archive is unchanged;
 * pending queue/cleanup/skill writes are retained separately as evidence. */
export async function prepareInstallationRestore(archive: string, outputParent: string, options: ArchiveLimits & { projection?: RecoveryProjection; expectedSha256?: string } = {}) {
  const projection = options.projection;
  const inspected = projection
    ? await inspectArchiveEntries(archive, outputParent, () => ({ files: projection.files, recovery: projection.recovery }), {
        recoveryOnly: true, maxEntries: 2 * MAX_BACKUP_FILES, signal: projection.signal, onRead: projection.onRead,
      }).then(result => ({ ...result, manifest: projection.recovery }))
    : await inspectInstallationArchive(archive, outputParent, options);
  if (projection && inspected.sha256 !== options.expectedSha256) {
    rmSync(inspected.directory, { recursive: true, force: true });
    fail("ARCHIVE_HASH_CHANGED");
  }
  const state = join(inspected.directory, "state");
  const files = new Set(inspected.manifest.files.map(file => file.path));
  if (inspected.manifest.packedFiles) files.delete(OWNER_STREAM);
  const modifications: Array<{ component: string; action: string }> = [];
  const quarantined: string[] = [];
  let disposition: "delete-on-failure" | "retained-preparing" | "ready-for-review" = "delete-on-failure";
  // One token for this restore: every held row, JSON or SQL, carries it, and only an owner action after the restore releases them.
  const generation = randomUUID();
  function* ownerFiles() {
    yield* files;
    if (!inspected.manifest.packedFiles) return;
    for (const path of packedOwnerPaths(inspected.directory)) {
      files.add(path);
      yield path;
      files.delete(path);
    }
  }
  const io: RestoreIo = {
    state, files, ownerFiles: ownerFiles(),
    read: path => readRestoreJson(state, files, path),
    write: (path, value) => {
      const absolute = join(state, ...path.split("/"));
      mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
      writeFileSync(absolute, JSON.stringify(value) + "\n", { mode: 0o600, flush: true });
    },
    quarantine: path => {
      const destination = join(state, "recovery-quarantine", inspected.manifest.snapshotId, ...path.split("/"));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      renameSync(join(state, ...path.split("/")), destination);
    },
  };
  const { read, write } = io;
  try {
    // No future archive may place its own marker/quarantine over ours.
    const stored = [...files, ...(inspected.manifest.links ?? []).map(link => link.path), ...(inspected.manifest.copies ?? []).map(copy => copy.path)];
    if (stored.some(restoreMarker)) fail("RESERVED_RESTORE_COMPONENT");
    // A restore installs only what a backup stores (isRestorableDataDirName), whatever archive it
    // came from. Any other top-level name (an unknown one such as myconfig.json, or a row a backup
    // never holds such as env, providers, companion or mcp-grants.json, in any spelling) is taken
    // out of this private extraction, never out of the backup file or the live data folder, after
    // the marker refusal above and before the first record is read, and listed once in the restore
    // review. Shortcuts and second names live only inside owner folders (installation-archive.ts),
    // which are restorable, so nothing else can bring a left-out name back.
    const topNames = [...new Set([...files].map(path => path.split("/")[0]!))].sort();
    // Two spellings of one top-level name (workspaces and Workspaces) are one folder on a
    // case-insensitive disk, so leaving one out would take the other's files with it. No backup
    // Murage makes holds both, so the restore stops before anything is removed or installed.
    if (new Set(topNames.map(name => name.toLowerCase())).size !== topNames.length) fail("UNSAFE_ARCHIVE_PATH");
    for (const name of topNames) {
      if (isRestorableDataDirName(name)) continue;
      rmSync(join(state, name), { recursive: true, force: true });
      for (const path of [...files]) if (path === name || path.startsWith(`${name}/`)) files.delete(path);
      modifications.push({ component: name, action: RESTORE_UNRECOGNISED });
    }
    // The config.json rewrite is the desktop's own step (a Cloud reset keeps its sign-ins and engines): the shared core runs it
    // between the record validation and the roster steps, where it always ran.
    const rewriteConfig = () => {
      const storedConfig = read("config.json");
      const config = storedConfig === undefined ? {} : storedConfig;
      if (config !== undefined) {
        if (!object(config)) fail("INVALID_RESTORE_CONFIG");
        if (config.notifications !== undefined && !notificationPreferencesSchema.safeParse(config.notifications).success) fail("INVALID_RESTORE_CONFIG");
        const safe = projectOwnerPreferences(config, "INVALID_RESTORE_CONFIG");
        safe.engineDiscovery = "explicit";
        if (config.settingsDefaultMode === "simple" || config.settingsDefaultMode === "advanced") safe.settingsDefaultMode = config.settingsDefaultMode;
        const instances: RecordValue = Object.fromEntries(Object.entries(DEFAULT_INSTANCES).map(([key, value]) => [key, { driver: value.driver, enabled: false }]));
        for (const key of ["profile", "language", "rooms", "localVm", "browserProfiles", "notifications"]) if (Object.hasOwn(config, key)) safe[key] = config[key];
        const webSearch = projectWebSearchPermission(config.webSearch, "INVALID_RESTORE_CONFIG");
        if (webSearch) safe.webSearch = webSearch;
        const webRead = projectWebReadPermission(config.webSearch, config.webRead, "INVALID_RESTORE_CONFIG");
        if (webRead) safe.webRead = webRead;
        // Once 0.1.61 has pinned Hermes profiles, a restore must not pin them
        // again from whatever Hermes' sticky default is on this computer.
        if (config.hermesProfilesPinned === true) safe.hermesProfilesPinned = true;
        // The new-bot effort default comes back only when it is a level this
        // version knows: an unknown one would fail the whole stored config.
        if (object(config.newBots) && typeof config.newBots.effort === "string" && (EFFORT_LEVELS as readonly string[]).includes(config.newBots.effort)) safe.newBots = { effort: config.newBots.effort };
        const features = object(config.features) ? config.features : {};
        const fileDisplay = fileDisplayOf(features.fileDisplay);
        safe.features = { browser: false, skillRecorder: false, showToolCalls: features.showToolCalls === true, ...(fileDisplay ? { fileDisplay } : {}) };
        if (config.instances !== undefined) {
          if (!object(config.instances)) fail("INVALID_RESTORE_CONFIG");
          Object.assign(instances, Object.fromEntries(Object.entries(config.instances).map(([key, value]) => {
            if (!id(key) || !object(value) || typeof value.driver !== "string") fail("INVALID_RESTORE_CONFIG");
            // The Hermes profile an engine runs is its identity, not a grant.
            const hermes = hermesProfileCarry(value.driver, value.config);
            return [key, { driver: value.driver, ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}), enabled: false, ...(hermes ? { config: hermes } : {}) }];
          })));
        }
        safe.instances = instances;
        write("config.json", safe);
        modifications.push({ component: "config.json", action: "Provider/MCP credentials excluded; engine and experimental execution disabled" });
      }
    };
    const { sharingBots, sharingGroups, botIds } = prepareRestoredRecords(io, { generation, profile: "archive", quarantineId: inspected.manifest.snapshotId, modifications, quarantined, afterValidate: rewriteConfig });
    const persistRosters = () => {
      for (const [path, roster] of [["bots.json", sharingBots], ["groups.json", sharingGroups]] as const) writeRestoreJsonAtomic(join(state, path), roster);
    };
    const skipped = inspected.manifest.skipped ?? [];
    const selections = new Set(inspected.manifest.omitted.filter(item => item.reason === "INVALID_ACTIVE_BRANCH").map(item => item.path));
    const messages = skipped.filter(item => item.reason === "unreadable" && item.path.startsWith("messages.db/conversation ") && !selections.has(item.path));
    if (files.has("messages.db")) {
      const db = openSqlite(join(state, "messages.db"));
      try {
        // Derived data from an untrusted archive: gone before anything reads
        // or writes its messages (dropped with foreign keys off, so no cascade,
        // trigger or archive expression runs: H56 (2)), rebuilt on first open.
        discardInboxProjection(db);
        // 1.0.24 and 1.0.25 stored these unversioned triggers. Match the entire set before replacing any of it.
        const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='messages' AND name=?");
        if (Object.entries(legacyTriggers).every(([name, sql]) => trigger.get(name)?.sql === sql)) refreshApprovalTriggers(db);
        const counts = inspectInstallationDatabase(db);
        if (inspected.manifest.database.status !== "copied" || counts.messages !== inspected.manifest.database.messages || counts.threads !== inspected.manifest.database.threads) fail("INVALID_DATABASE_MANIFEST");
        const reviewPath = join(state, RESTORE_REVIEW_FILE);
        const preparingPath = `${reviewPath}.preparing`;
        writeFileSync(preparingPath, JSON.stringify({ version: 1, status: "preparing", snapshotId: inspected.manifest.snapshotId, archiveSha256: inspected.sha256 }) + "\n", { mode: 0o600, flush: true });
        renameSync(preparingPath, reviewPath);
        disposition = "retained-preparing";
        linkOmittedApprovals(db, new Set(messages.map(item => item.path)));
        prepareRestoredDatabase(db, { generation, profile: "archive", quarantineId: inspected.manifest.snapshotId, modifications, state, files, sharingBots, sharingGroups, botIds,
          beforeCommit: db => db.exec("DROP TABLE IF EXISTS restore_pending"),
          persistRosters });
      } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
      finally { db.close(); }
      // The candidate settles itself before it can be activated (SMOOTH-FTS-MERGE R6 section 3): an archive from a build before the
      // copy rule can carry deleted conversations in its search index. inspectInstallationDatabase proved every row above, so no
      // quick_check here. A throw fails the restore. Nothing after this inserts or deletes messages_fts rows; the candidate leaves
      // in journal_mode=DELETE, so a read-only open by activation creates no side files.
      try { settleFtsCopy(join(state, "messages.db"), { check: false }); }
      catch (error) {
        // A failed settle can leave deleted text in the candidate's index.
        // It is not a remint recovery candidate and must not be retained.
        disposition = "delete-on-failure";
        throw new InstallationSnapshotError("RESTORE_PREPARATION_FAILED", { cause: error });
      }
      const finished = openSqlite(join(state, "messages.db"), { readOnly: true });
      try { inspectInstallationDatabase(finished); } finally { finished.close(); }
    } else persistRosters();
    validateSharingPaused(sharingBots, sharingGroups);
    materializeOwnerEntries(state, inspected.manifest, modifications);
    // q1024-memtruth row 8: memory the backup could not read and left out is named in the restore result, never silently missing
    const memoryLeftOut = (inspected.manifest.skipped ?? []).filter(item => item.path.startsWith("messages.db/memory/")).length;
    if (memoryLeftOut) modifications.push({ component: "messages.db", action: `Memory omitted: ${memoryLeftOut} memory item(s) could not be read when this backup was made and are not in this restore; chats and files are restored` });
    write(RESTORED_CONNECTIONS_FILE, { version: 1, id: randomUUID() });
    modifications.push({ component: RESTORED_CONNECTIONS_FILE, action: "Fresh Murage credentials and companion/device state; native engine globals remain untouched" });
    const notes = foldReviewNotes(modifications);
    if (quarantined.length > REVIEW_QUARANTINE_NAMED) notes.push({ component: "recovery-quarantine", action: `${quarantined.length - REVIEW_QUARANTINE_NAMED} more files were moved to the recovery-quarantine folder` });
    modifications.splice(0, modifications.length, ...notes);
    // Only the local review gets names. The manifest may list fewer items than it counted.
    const restoreMessages = { count: messages.length, incomplete: (inspected.manifest.skippedCount ?? 0) > skipped.length };
    const omittedMessages = messages.slice(0, 50).map(({ path }) => /^messages\.db\/conversation [\w-]{1,160}\/message [\w-]{1,160}$/.test(path) ? path : "?");
    const review = { restoreMessages, omittedMessages, version: 1, status: "review-required", snapshotId: inspected.manifest.snapshotId, archiveSha256: inspected.sha256, quarantined: quarantined.slice(0, REVIEW_QUARANTINE_NAMED), modifications };
    // A marker its reader refuses would make a restore that can never be reviewed: stop here, before anything is replaced.
    if (Buffer.byteLength(JSON.stringify(review)) > MAX_RESTORE_REVIEW_BYTES) fail("RESTORE_COMPONENT_TOO_LARGE");
    write(RESTORE_REVIEW_FILE, review);
    disposition = "ready-for-review";
    return { ...inspected, stateDirectory: state, modifications, quarantined, activationAvailable: false as const };
  } catch (error) {
    if (disposition === "retained-preparing") throw new RetainedRestorePreparationError(state, error);
    throw error instanceof InstallationSnapshotError ? error : new InstallationSnapshotError("RESTORE_PREPARATION_FAILED", { cause: error });
  }
  finally { if (disposition === "delete-on-failure") rmSync(inspected.directory, { recursive: true, force: true }); }
}

export class RetainedRestorePreparationError extends InstallationSnapshotError {
  readonly activationAvailable = false;
  readonly stateDirectory: string;
  constructor(stateDirectory: string, cause: unknown) {
    super("RESTORE_PREPARATION_RETAINED", { cause, path: stateDirectory });
    this.stateDirectory = stateDirectory;
    this.name = "RetainedRestorePreparationError";
  }
}
