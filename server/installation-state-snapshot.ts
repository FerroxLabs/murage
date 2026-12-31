// Private directory-stage builder for the versioned archive/restore workflow.
// This is not a portable archive or an activated restored installation.
import { INLINE_FILES, OWNER_STREAM, ownerInventory, ownerStream } from "./installation-owner-files.ts";
import { BotTurnState, type CheckpointBot } from "./bot-turn-state.ts";
import { fileDisplayOf } from "../shared/file-display.ts";
import { hermesProfileCarry } from "../shared/hermes-profile-name.ts";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, writeSync } from "./counted-fs.ts";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync, statSync, type ReadStream, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { MAX_BACKUP_BYTES, MAX_BACKUP_FILES, MAX_LISTED_SKIPS, MAX_RESTORABLE_PATH_BYTES, type BackupSkipReason } from "../shared/backup-limits.ts";
import { RECOVERED_ROWS_NOTICE } from "../shared/backup-skipped.mjs";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { InstallationSnapshotError, mkdtempLongSync, withOfflineInstallation, type OfflineInstallation, type SetAsideRow } from "./installation-database-snapshot.ts";
import { assertInstallationRecords } from "./installation-record-validation.ts";
import { claimCopyScratch } from "./settle-copy.ts";
import { safeBackupProgress, type BackupProgressReport } from "../shared/backup-progress.mjs";
import { notificationPreferencesSchema } from "../shared/notification-preferences.ts";
import { classifyDataDirEntryForBackup, DATA_DIR_RECORDS, classifyDataDirEntry } from "./data-dir-inventory.ts";

// What is copied is decided by data-dir-inventory.ts, the one list of every
// top-level name Murage writes: required records are validated and
// projected, optional owner files and owner folders are copied as written,
// and everything else is left out here (the fidelity inventory refuses a
// name that list does not know).
const JSON_COMPONENTS = new Set(DATA_DIR_RECORDS);
const isProjectedRecord = (path: string) => JSON_COMPONENTS.has(path) || classifyDataDirEntry(path)?.backup === "record";
const SAFE_CONFIG_FIELDS = ["settingsDefaultMode", "automationsPaused", "spend", "profile", "language", "rooms", "localVm", "features", "browserProfiles", "notifications", "hermesProfilesPinned", "newBots", "webSearch", "webRead"] as const;
type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject { return value !== null && typeof value === "object" && !Array.isArray(value); }
function fail(code: string, path?: string): never { throw new InstallationSnapshotError(code, path ? { path } : undefined); }
const portable = (path: string) => path.split(sep).join("/");

export interface StateSnapshotManifest {
  format: "murage.installation-stage";
  version: 1;
  snapshotId: string;
  createdAt: string;
  restorePolicy: "paused-review-required";
  files: Array<{ path: string; bytes: number; sha256: string }>;
  omitted: Array<{ path: string; reason: string }>;
  missing: string[];
  database: { status: "absent" } | { status: "copied"; messages: number; threads: number; bytes: number; sha256: string };
  links?: Array<{ path: string; target: string; type: "file" | "dir" }>;
  copies?: Array<{ path: string; from: string }>;
  names?: Array<{ path: string; name: string }>;
  skipped?: Array<{ path: string; reason: BackupSkipReason }>;
  skippedCount?: number;
  ownerSkipped?: number;
  packedFiles?: number;
}

// skills.ts and procedure-bundles.ts link every enabled skill into each bot
// workspace's .claude/skills, .agents/skills and .grok/skills so the bot's
// engine finds it. Those links point back at the skill inside the same
// workspaces tree, which is captured anyway, and Murage re-creates them from
// the skill manifest, so they are left out rather than stored.
export const NATIVE_SKILL_LINK_OMITTED = "Skill shortcut Murage re-creates for the bot's engine; not restored";
function nativeSkillLink(root: string, relative: string): boolean {
  const portable = relative.split(sep).join("/");
  if (!/^workspaces\/(?:[^/]+\/)+\.(?:claude|agents|grok)\/skills\/[^/]+$/.test(portable)) return false;
  try {
    // Compare real paths: the link text keeps whatever spelling DATA_DIR had
    // (on macOS /var and /private/var name the same folder).
    const link = join(root, relative), workspaces = realpathSync.native(join(root, "workspaces")) + sep;
    const target = realpathSync.native(resolve(dirname(link), readlinkSync(link)));
    return target.startsWith(workspaces) && target.split(sep).includes("skills");
  } catch { return false; }
}

function safePart(name: string): boolean {
  return !!name && name !== "." && name !== ".." && Buffer.byteLength(name) <= 255 && name === name.normalize("NFC") &&
    !/[\\/:<>"|?*\x00-\x1f\x7f]/.test(name) && !/[ .]$/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
const percent = (text: string) => [...Buffer.from(text)].map(byte => "%" + byte.toString(16).toUpperCase().padStart(2, "0")).join("");
/** A spelling of `name` every supported system can hold, for the archive:
 * characters Windows refuses (and "%" itself) as %XX, trailing dots and
 * spaces too, a device name's first letter, canonical Unicode. The real name
 * is kept in the manifest and put back wherever the restoring system allows. */
export function portableSpelling(name: string): string {
  let out = "";
  for (const character of name.normalize("NFC")) out += /[\\/:<>"|?*%\x00-\x1f\x7f]/.test(character) ? percent(character) : character;
  out = out.replace(/[ .]+$/, tail => percent(tail));
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = percent(out[0]) + out.slice(1);
  if (!out) out = "%2E";
  if (Buffer.byteLength(out) > 255) out = "murage-long-name-" + createHash("sha256").update(name).digest("hex").slice(0, 32);
  return out;
}

/** A name alone says nothing about who made a folder. Walk Python
 * environments too, keeping the files their installers cannot account for. */
export function rebuildableFolder(absolute: string, stored: string): boolean {
  if (WORK_ROOT.test(stored) || isFile(join(absolute, "pyvenv.cfg"))) return false;
  if (isCacheTag(join(absolute, "CACHEDIR.TAG"))) return true;
  if (basename(absolute) !== "node_modules") return false;
  const manifest = join(dirname(absolute), "package.json");
  try {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const project = JSON.parse(readFileSync(manifest, "utf8"));
    return ["dependencies", "devDependencies", "optionalDependencies"].some(field => {
      const list = project?.[field];
      return list && typeof list === "object" && !Array.isArray(list) &&
        Object.entries(list).some(([name, version]) => name && typeof version === "string" && version.trim());
    });
  } catch { return false; }
}
/** https://bford.info/cachedir/: only a tag that begins with this marks a cache; an owner's file of that name does not. */
const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
/** A bot's folder, one team's, project's or room's folder, `threads`, or one task's folder, by its stored path. */
const WORK_ROOT = /^workspaces\/[^/]+(?:(?<=\.(?:teams|projects|rooms))\/[^/]+)?(?:\/(?:project-)?threads(?:\/[^/]+)?)?$/;
const isFile = (path: string): boolean => { try { return lstatSync(path).isFile(); } catch { return false; } };
function isCacheTag(path: string): boolean {
  if (!isFile(path)) return false;
  let input: number | undefined;
  try {
    input = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    const prefix = Buffer.alloc(CACHE_SIGNATURE.length);
    return readSync(input, prefix, 0, prefix.length, 0) === prefix.length && prefix.toString("latin1") === CACHE_SIGNATURE;
  } catch { return false; } finally { if (input !== undefined) closeSync(input); }
}
const listed = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
/** The files an environment's packages list as theirs, by path, with the sum each had when it was installed (every installer writes a
 * package's list, `*.dist-info/RECORD`: path,sha256=sum,size), and the package folders that hold such a list. */
function environmentFiles(environment: string): { sums: Map<string, string>; folders: string[] } {
  const sums = new Map<string, string>(), folders: string[] = [];
  for (const lib of listed(environment).filter(name => /^lib(?:64)?$/i.test(name) && !lstatSync(join(environment, name)).isSymbolicLink()).map(name => join(environment, name))) {
    for (const site of [join(lib, "site-packages"), ...listed(lib).map(name => join(lib, name, "site-packages"))]) {
      const records = listed(site).filter(name => name.endsWith(".dist-info")).map(name => join(site, name, "RECORD")).filter(isFile);
      if (records.length) folders.push(site);
      for (const record of records) {
        let text: Buffer;
        try { text = readFileSync(record); } catch { continue; }
        sums.set(record, createHash("sha256").update(text).digest("base64url"));
        for (const line of text.toString("utf8").split(/\r?\n/)) {
          const [, name, sum] = /^("(?:[^"]|"")*"|[^",]*),sha256=([\w-]+),\d*$/.exec(line) ?? [];
          if (name && sum) sums.set(resolve(site, name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name), sum);
        }
      }
    }
  }
  return { sums, folders };
}
/** Whether a file still has the sum its installer wrote down. One that cannot be read is not known to. */
function hasSum(path: string, sum: string): boolean {
  let input: number | undefined;
  try {
    input = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
    for (let length: number; (length = readSync(input, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, length));
    return hash.digest("base64url") === sum;
  } catch { return false; } finally { if (input !== undefined) closeSync(input); }
}

/** The live estimate and the stage must agree about caches and installed packages. */
export function workspaceExclusions(root: string, omitted?: (path: string) => void) {
  const installed = new Map<string, string>(), packageFolders: string[] = [];
  return {
    skipFolder(absolute: string, source: string) {
      if (!source.startsWith("workspaces" + sep)) return false;
      const workRoot = WORK_ROOT.test(portable(source));
      if (rebuildableFolder(absolute, portable(source))) {
        if (!packageFolders.some(folder => absolute.startsWith(folder + sep))) omitted?.(source);
        return true;
      }
      if (isFile(join(absolute, "pyvenv.cfg"))) {
        const { sums, folders } = environmentFiles(absolute);
        for (const [path, sum] of sums) if (path.startsWith(absolute + sep)) installed.set(path, sum);
        packageFolders.push(...folders);
        // A bot's or task's own folder still holds work. Only its package folders are listed.
        for (const folder of workRoot ? folders : [absolute]) omitted?.(relative(root, folder));
      }
      return false;
    },
    skipFile(absolute: string) {
      const sum = installed.get(absolute);
      return sum !== undefined && hasSum(absolute, sum);
    },
  };
}

// EBUSY: on Windows a file another program holds open (a sharing violation;
// Kimi audit #5) is left out and listed like an unreadable one.
const deniedRead = (error: unknown) => ["EACCES", "EPERM", "EBUSY"].includes(String((error as NodeJS.ErrnoException)?.code));

// Search connections require setup again. Carry Search Off through recovery. The page-reading preference travels as top-level webRead.enabled
// (projectWebReadPermission), never inside webSearch: v1.0.20's strict webSearch section would reject the key and fail the whole config.
export function projectWebSearchPermission(value: unknown, invalidConfig: "INVALID_CONFIG_COMPONENT" | "INVALID_RESTORE_CONFIG") {
  if (value === undefined) return;
  if (!object(value) || (value.readEnabled !== undefined && typeof value.readEnabled !== "boolean")) fail(invalidConfig, "config.json/webSearch");
  const permission: { provider?: "off" } = {};
  if (value.provider === "off") permission.provider = "off";
  if (Object.keys(permission).length) return permission;
}
/** The owner's page-reading switch from either place it may have been stored (webRead.enabled, or a dev build's webSearch.readEnabled): Off wins. */
export function projectWebReadPermission(webSearch: unknown, webRead: unknown, invalidConfig: "INVALID_CONFIG_COMPONENT" | "INVALID_RESTORE_CONFIG"): { enabled: boolean } | undefined {
  if (webRead !== undefined && (!object(webRead) || (webRead.enabled !== undefined && typeof webRead.enabled !== "boolean"))) fail(invalidConfig, "config.json/webRead");
  const stored = object(webRead) ? webRead.enabled : undefined;
  const legacy = object(webSearch) && typeof webSearch.readEnabled === "boolean" ? webSearch.readEnabled : undefined;
  if (stored === undefined && legacy === undefined) return;
  return { enabled: stored !== false && legacy !== false };
}

// The monthly reminder is an owner choice. Account identities and provider refusals belong to the old sign-in.
export function projectOwnerPreferences(config: JsonObject, invalid: "INVALID_CONFIG_COMPONENT" | "INVALID_RESTORE_CONFIG"): JsonObject {
  const { settingsDefaultMode, automationsPaused, spend } = config;
  const prefs: JsonObject = {};
  if (settingsDefaultMode !== undefined) {
    if (settingsDefaultMode !== "simple" && settingsDefaultMode !== "advanced") fail(invalid);
    prefs.settingsDefaultMode = settingsDefaultMode;
  }
  if (automationsPaused !== undefined) {
    if (typeof automationsPaused !== "boolean") fail(invalid);
    prefs.automationsPaused = automationsPaused;
  }
  if (object(spend) && spend.monthlyLimitUsd !== undefined) {
    const limit = spend.monthlyLimitUsd;
    if (limit !== null && !(typeof limit === "number" && limit > 0 && limit <= 1_000_000)) fail(invalid);
    prefs.spend = { monthlyLimitUsd: limit };
  }
  return prefs;
}

function projectConfig(value: unknown, omit: (path: string, reason: string) => void): JsonObject {
  if (!object(value)) fail("INVALID_CONFIG_COMPONENT");
  const projected = projectOwnerPreferences(value, "INVALID_CONFIG_COMPONENT");
  if (object(value.spend)) for (const key of Object.keys(value.spend)) {
    if (key !== "monthlyLimitUsd") omit(`config.json/spend/${key}`, "Account or runtime state excluded");
  }
  const webSearch = projectWebSearchPermission(value.webSearch, "INVALID_CONFIG_COMPONENT");
  if (webSearch) projected.webSearch = webSearch;
  const webRead = projectWebReadPermission(value.webSearch, value.webRead, "INVALID_CONFIG_COMPONENT");
  if (webRead) projected.webRead = webRead;
  if (object(value.webSearch)) {
    for (const key of Object.keys(value.webSearch)) {
      if (key === "readEnabled" || (webSearch && Object.hasOwn(webSearch, key))) continue;
      omit(`config.json/webSearch/${key}`, "Search connection or unknown configuration excluded");
    }
  }
  const fields: Record<string, Record<string, string>> = {
    profile: { name: "string", email: "string", timeZone: "string", subject: "string" },
    rooms: { turnTimeoutMinutes: "number" },
    localVm: { mode: "string", maxInstances: "number" },
    features: { browser: "boolean", skillRecorder: "boolean", showToolCalls: "boolean", fileDisplay: "string" },
    newBots: { effort: "string" },
  };
  for (const [name, allowed] of Object.entries(fields)) {
    const raw = value[name];
    if (raw === undefined) continue;
    if (!object(raw)) fail("INVALID_CONFIG_COMPONENT");
    const copy: JsonObject = {};
    for (const [key, member] of Object.entries(raw)) {
      if (!Object.hasOwn(allowed, key)) { omit(`config.json/${name}/${key}`, "Unknown nested configuration excluded"); continue; }
      if (name === "features" && key === "fileDisplay" && fileDisplayOf(member) === undefined) continue;
      if (typeof member !== allowed[key]) fail("INVALID_CONFIG_COMPONENT");
      copy[key] = member;
    }
    projected[name] = copy;
  }
  if (value.hermesProfilesPinned !== undefined) {
    if (typeof value.hermesProfilesPinned !== "boolean") fail("INVALID_CONFIG_COMPONENT");
    projected.hermesProfilesPinned = value.hermesProfilesPinned;
  }
  if (value.language !== undefined) {
    if (typeof value.language !== "string") fail("INVALID_CONFIG_COMPONENT");
    projected.language = value.language;
  }
  if (value.notifications !== undefined) {
    if (!notificationPreferencesSchema.safeParse(value.notifications).success) fail("INVALID_CONFIG_COMPONENT");
    projected.notifications = value.notifications;
  }
  if (value.browserProfiles !== undefined) {
    if (!Array.isArray(value.browserProfiles)) fail("INVALID_CONFIG_COMPONENT");
    projected.browserProfiles = value.browserProfiles.map((raw, index) => {
      if (!object(raw)) fail("INVALID_CONFIG_COMPONENT");
      const copy: JsonObject = {};
      for (const [key, member] of Object.entries(raw)) {
        if (!["id", "name", "partitionId"].includes(key)) { omit(`config.json/browserProfiles/${index}/${key}`, "Browser credential state excluded"); continue; }
        if (typeof member !== "string") fail("INVALID_CONFIG_COMPONENT");
        copy[key] = member;
      }
      return copy;
    });
  }
  if (value.instances !== undefined) {
    if (!object(value.instances)) fail("INVALID_CONFIG_COMPONENT");
    const instances: JsonObject = Object.create(null);
    for (const [id, raw] of Object.entries(value.instances)) {
      if (!object(raw) || typeof raw.driver !== "string") fail("INVALID_CONFIG_COMPONENT");
      // A Hermes engine keeps the profile it runs, or a restored bot would
      // answer as a different Hermes agent (0.1.61, hermes-profiles.ts).
      const hermes = hermesProfileCarry(raw.driver, raw.config);
      instances[id] = { driver: raw.driver, ...(typeof raw.displayName === "string" ? { displayName: raw.displayName } : {}), enabled: false, ...(hermes ? { config: hermes } : {}) };
      for (const key of Object.keys(raw)) {
        if (["driver", "displayName", "enabled"].includes(key)) continue;
        // The carried profile is not excluded, so only the rest is listed
        // (audit round 1, Kimi 3).
        if (key === "config" && hermes && object(raw.config)) {
          for (const inner of Object.keys(raw.config)) if (!["profile", "profileOrigin"].includes(inner)) omit(`config.json/instances/${id}/config/${inner}`, "Execution configuration requires review and credential re-entry");
          continue;
        }
        omit(`config.json/instances/${id}/${key}`, "Execution configuration requires review and credential re-entry");
      }
    }
    projected.instances = instances;
  }
  for (const key of Object.keys(value)) if (![...SAFE_CONFIG_FIELDS, "instances"].includes(key)) omit(`config.json/${key}`, "Credential-bearing or unknown configuration excluded");
  return projected;
}

function projectComponent(name: string, value: unknown, omit: (path: string, reason: string) => void): unknown {
  assertInstallationRecords(name, value);
  if (name === "config.json") return projectConfig(value, omit);
  if (name === "bots.json") {
    if (!Array.isArray(value)) fail("INVALID_ROSTER_COMPONENT");
    return value.map((entry, index) => {
      if (!object(entry) || typeof entry.id !== "string" || typeof entry.threadId !== "string") fail("INVALID_ROSTER_COMPONENT");
      const bot = { ...entry };
      delete bot.resumePolicies; delete bot.replayPending; delete bot.effortTouch; // Fuigo provenance and replay marker belong to the cursor dropped below
      if (Object.hasOwn(bot, "resumeCursors")) { delete bot.resumeCursors; omit(`${name}/${index}/resumeCursors`, "Native provider cursors require fresh sessions"); }
      if (Array.isArray(bot.tasks)) bot.tasks = bot.tasks.map((task, taskIndex) => {
        if (!object(task)) fail("INVALID_ROSTER_COMPONENT");
        const copy = { ...task };
        delete copy.resumePolicies; delete copy.replayPending; delete copy.effortTouch;
        if (Object.hasOwn(copy, "resumeCursors")) { delete copy.resumeCursors; omit(`${name}/${index}/tasks/${taskIndex}/resumeCursors`, "Native provider cursors require fresh sessions"); }
        if (Object.hasOwn(copy, "resumeSeals")) { delete copy.resumeSeals; omit(`${name}/${index}/tasks/${taskIndex}/resumeSeals`, "Native provider cursors require fresh sessions"); }
        return copy;
      });
      return bot;
    });
  }
  if (name === "webhooks.json") {
    if (!object(value) || !Array.isArray(value.webhooks) || !Array.isArray(value.deliveries)) fail("INVALID_WEBHOOK_COMPONENT");
    return { ...value, webhooks: value.webhooks.map((entry, index) => {
      if (!object(entry)) fail("INVALID_WEBHOOK_COMPONENT");
      const copy = { ...entry, enabled: false };
      for (const key of ["secret", "secretHash"]) if (Object.hasOwn(copy, key)) {
        delete (copy as JsonObject)[key];
        omit(`${name}/webhooks/${index}/${key}`, "Webhook verification must be re-established");
      }
      return copy;
    }) };
  }
  if (value === null || typeof value !== "object") fail("INVALID_JSON_COMPONENT");
  return value;
}

/** Build a private snapshot directory at a NEW path. It intentionally has a
 * distinct format from the eventual archive: projected webhook credentials
 * and inactive engine config require explicit restore reconstruction. Plain
 * transcript/file content can itself contain secrets; this is private data,
 * never a shareable diagnostics bundle. External project paths are not read. */
/** The stage's contents list and its projected records, for inspection.
 * Owner files are read in place (see openFile), so they are not in
 * `directory`; anything that writes an archive stays inside the offline
 * epoch and uses stageInstallationStateWhileOwned. */
export async function stageInstallationState(dataDir: string, outputParent: string, options: { signal?: AbortSignal; maxBytes?: number; maxFiles?: number } = {}): Promise<{ directory: string; manifest: StateSnapshotManifest }> {
  return withOfflineInstallation(dataDir, async installation => {
    const { directory, manifest } = await stageInstallationStateWhileOwned(installation, outputParent, options);
    return { directory, manifest };
  });
}

/** Internal composition seam: a caller keeps fidelity and recovery in one epoch.
 *
 * Every top-level name is checked against data-dir-inventory.ts HERE, so every
 * consumer of the stage (the encrypted backup and the older-style .zip file
 * alike, audit K-02) refuses a name Murage does not know or a state it must
 * not capture, instead of quietly leaving it out.
 *
 * Inside folders of owner work (a bot's own folder above all), nothing a bot
 * ordinarily makes stops the backup (audit A-01):
 *  - a shortcut (symbolic link) is stored as a shortcut and never followed;
 *  - a file with several names (a hard link: pnpm, git) is stored once, and
 *    each further name is restored as its own copy;
 *  - a name another system can't hold (a colon, a trailing dot, CON.txt, two
 *    names differing only in case) is stored under a safe spelling and put
 *    back under its real name wherever the restoring system allows it;
 *  - rebuildable folders (node_modules, virtual environments, caches) are left
 *    out and listed;
 *  - past the file limit, or where a file can't be read, the item is left out
 *    and listed. The backup still completes.
 * Murage's own records at the top of the folder are still all-or-nothing. */
export interface InstallationStage { directory: string; manifest: StateSnapshotManifest; assertSourceUnchanged: () => void; openFile: (stored: string) => ReadStream }
export async function stageInstallationStateWhileOwned(installation: OfflineInstallation, outputParent: string, options: { signal?: AbortSignal; maxBytes?: number; maxFiles?: number; onProgress?: BackupProgressReport } = {}): Promise<InstallationStage> {
  const root = installation.dataDir;
  const parent = dataDirLeasePaths(outputParent).canonicalDataDir;
  if (parent === root || parent.startsWith(root + sep)) fail("DESTINATION_INSIDE_INSTALLATION");
  const maxBytes = options.maxBytes ?? MAX_BACKUP_BYTES;
  const maxFiles = options.maxFiles ?? MAX_BACKUP_FILES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BACKUP_BYTES || !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_BACKUP_FILES) fail("INVALID_SNAPSHOT_LIMITS");
    if (!lstatSync(root).isDirectory()) fail("INSTALLATION_MISSING");
    const stage = mkdtempLongSync(join(parent, ".murage-state-snapshot-"));
    // the stage lives on in the caller until the archive is written: claimed, so that write's own scratch sweep leaves it alone
    claimCopyScratch(stage);
    let published = false;
    let bytes = 0;
    // Reserve all the databases before owner folders spend the remaining slots.
    let items = 0;
    const observed = new Map<string, Stats>();
    let index: ReturnType<typeof ownerInventory> | undefined;
    let packed: ReturnType<typeof ownerStream> | undefined;
    const inventory = () => index ??= ownerInventory(stage, root);
    const seal = () => {
      try { index?.close(); } finally { packed?.close(); }
    };
    const buffer = Buffer.alloc(64 * 1024);
    let inline = 0;
    /** Only the bounded ZIP prefix needs individual source handles. */
    const inPlace = new Map<string, { absolute: string; identity: Stats; frozen?: string }>();
    const manifest: StateSnapshotManifest = {
      format: "murage.installation-stage", version: 1, snapshotId: randomUUID(), createdAt: new Date().toISOString(), restorePolicy: "paused-review-required",
      files: [], omitted: [], missing: [], database: { status: "absent" },
    };
    const links: NonNullable<StateSnapshotManifest["links"]> = [], copies: NonNullable<StateSnapshotManifest["copies"]> = [], names = new Map<string, string>();
    const skipped: NonNullable<StateSnapshotManifest["skipped"]> = [];
    let skippedCount = 0, ownerSkipped = 0;
    // Shown to the person, so a name with a control character or of absurd
    // length is made printable here rather than refused later.
    const shown = (path: string) => { const text = portable(path).replace(/[\x00-\x1f\x7f]/g, "?"); return text.length > 1000 ? text.slice(0, 999) + "…" : text; };
    const skip = (path: string, reason: BackupSkipReason) => {
      skippedCount++;
      if (reason !== "rebuildable") ownerSkipped++;
      if (skipped.length < MAX_LISTED_SKIPS) skipped.push({ path: shown(path), reason });
      else if (reason !== "rebuildable") {
        const replace = skipped.findIndex(item => item.reason === "rebuildable");
        if (replace >= 0) skipped[replace] = { path: shown(path), reason };
      }
    };
    const workspace = workspaceExclusions(root, path => skip(path, "rebuildable"));
    /** First stored name of each multiply-linked file, by device and inode. */
    const firstName = new Map<string, string>();
    const omission = (path: string, reason: string) => manifest.omitted.push({ path, reason });
    const check = () => { if (options.signal?.aborted) fail("SNAPSHOT_CANCELLED"); };
    const add = (path: string, size: number, sha256: string, source: string) => {
      bytes += size;
      if (bytes > maxBytes) fail("SNAPSHOT_LIMIT_EXCEEDED", source);
      manifest.files.push({ path, bytes: size, sha256 });
    };
    /** Copy one regular file from `source` (real, relative) to `stored` (archive spelling). */
    const copy = (source: string, stored: string, owner = false) => {
      check();
      const absolute = join(root, source);
      const before = lstatSync(absolute);
      if (!owner) observed.set(absolute, before);
      if (!before.isFile()) fail("UNSAFE_SNAPSHOT_ENTRY", source);
      if (before.size > maxBytes - bytes) fail("SNAPSHOT_LIMIT_EXCEEDED", source);
      const stream = owner && inline >= INLINE_FILES && before.nlink === 1 && portable(source) === stored;
      const projected = !stored.includes("/") && isProjectedRecord(stored);
      const to = join(stage, "state", ...stored.split("/"));
      if (projected) mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      const hash = createHash("sha256");
      let size = 0;
      const input = openSync(absolute, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
      let output: number | undefined;
      try {
        const opened = fstatSync(input);
        if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile()) fail("SOURCE_CHANGED", source);
        if (projected) {
          output = openSync(to, "wx", 0o600);
          if (before.size > 64 * 1024 ** 2) fail("JSON_COMPONENT_TOO_LARGE", source);
          let value: unknown;
          try { value = JSON.parse(readFileSync(input, "utf8")); } catch { fail("INVALID_JSON_COMPONENT", source); }
          if(stored === "bots.json") {
            assertInstallationRecords(stored,value);
            if(!Array.isArray(value))fail("INVALID_ROSTER_COMPONENT");
            const taskRoot=join(root,"bot-task-state");
            try {const info=lstatSync(taskRoot);if(!info.isDirectory()||info.isSymbolicLink())fail("INVALID_ROSTER_COMPONENT");observed.set(taskRoot,info);}
            catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
            new BotTurnState(root).load(value as CheckpointBot[],path=>{
              try {const info=lstatSync(path);if(!info.isFile()||info.isSymbolicLink())fail("INVALID_ROSTER_COMPONENT");observed.set(path,info);}
              catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
              const deltaInput=openSync(path,constants.O_RDONLY|(process.platform === "win32"?0:constants.O_NOFOLLOW));
              try {
                const opened=fstatSync(deltaInput),expected=observed.get(path)!;
                if(opened.ino!==expected.ino||opened.dev!==expected.dev||!opened.isFile())fail("SOURCE_CHANGED",relative(root,path));
                if(opened.size>64*1024**2)fail("JSON_COMPONENT_TOO_LARGE",relative(root,path));
                try{return JSON.parse(readFileSync(deltaInput,"utf8"));}catch{fail("INVALID_JSON_COMPONENT",relative(root,path));}
              }finally{closeSync(deltaInput);}
            });
          }
          const buffer = Buffer.from(JSON.stringify(projectComponent(stored, value, omission)) + "\n");
          hash.update(buffer); size = buffer.length;
          let offset = 0;
          while (offset < buffer.length) offset += writeSync(output, buffer, offset, buffer.length - offset);
        } else {
          const read = (write: (chunk: Buffer) => void) => {
            for (;;) {
              check();
              const length = readSync(input, buffer, 0, buffer.length, null);
              if (!length) break;
              size += length;
              if (size > maxBytes - bytes) fail("SNAPSHOT_LIMIT_EXCEEDED", source);
              write(buffer.subarray(0, length));
            }
            if (size !== before.size) fail("SOURCE_CHANGED", source);
          };
          if (stream) {
            packed ??= ownerStream(join(stage, OWNER_STREAM));
            packed.append(stored, before.size, read);
          } else if (owner) {
            const frozen = join(stage, "owner-" + inline);
            output = openSync(frozen, "wx", 0o600);
            read(chunk => {
              hash.update(chunk);
              let offset = 0;
              while (offset < chunk.length) offset += writeSync(output!, chunk, offset, chunk.length - offset);
            });
            inPlace.set(stored, { absolute, identity: before, frozen });
            inline++;
          } else {
            read(chunk => hash.update(chunk));
            inPlace.set(stored, { absolute, identity: before });
          }
        }
      } catch (error) {
        if (owner && output !== undefined) {
          closeSync(output); output = undefined;
          rmSync(join(stage, "owner-" + inline), {force:true});
        }
        if (error instanceof InstallationSnapshotError && !error.path) throw new InstallationSnapshotError(error.code, { path: source });
        throw error;
      } finally { try { if (output !== undefined) closeSync(output); } finally { closeSync(input); } }
      const after = lstatSync(absolute);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) fail("SOURCE_CHANGED", source);
      if (owner) inventory().observe(absolute, before);
      if (stream) bytes += size;
      else add(stored, size, hash.digest("hex"), source);
    };
    /** One item inside a folder of owner work. `source` is its real relative
     * path, `stored` its archive spelling. */
    const walk = (source: string, stored: string, depth: number) => {
      check();
      const absolute = join(root, source);
      let before: Stats;
      try { before = lstatSync(absolute); }
      catch (error) {
        if (!deniedRead(error)) throw error;
        if (depth && items < maxFiles) { inventory().defer(source, stored); items++; }
        else skip(source, "unreadable");
        return;
      }
      // A path another computer can't hold is left out and listed, so a
      // restore never meets one (second audit #2; MAX_RESTORABLE_PATH_BYTES).
      if (Buffer.byteLength(stored) > MAX_RESTORABLE_PATH_BYTES) { skip(source, "path-too-long"); return; }
      if (before.isSymbolicLink()) {
        if (depth === 0) { skip(source, "linked-folder"); observed.set(absolute, before); return; }
        if (nativeSkillLink(root, source)) { omission(portable(source), NATIVE_SKILL_LINK_OMITTED); return; }
        if (items >= maxFiles) { skip(source, "file-limit"); return; }
        let target: string;
        try { target = readlinkSync(absolute); } catch (error) { if (deniedRead(error)) { skip(source, "unreadable"); return; } throw error; }
        // Windows stores a relative shortcut with "\\"; the backup keeps "/", which
        // every OS reads, so it restores on a Mac or Linux computer too.
        if (process.platform === "win32" && !isAbsolute(target) && !/^[\\/]/.test(target)) target = target.replaceAll("\\", "/");
        let type: "file" | "dir" = "file";
        try { if (statSync(absolute).isDirectory()) type = "dir"; } catch { /* A dangling shortcut is kept as one. */ }
        inventory().observe(absolute, before);
        links.push({ path: stored, target, type }); items++;
        // A shortcut to a folder outside the data folder is kept, and listed:
        // what it points at is not in the backup.
        if (type === "dir") {
          let outside = true;
          try { const real = realpathSync.native(absolute), home = realpathSync.native(root); outside = real !== home && !real.startsWith(home + sep); } catch { /* treated as outside */ }
          if (outside) skip(source, "linked-folder");
        }
        return;
      }
      if (before.isDirectory()) {
        if (workspace.skipFolder(absolute, source)) return;
        if (depth > 64) { skip(source, "too-deep"); return; }
        let folder;
        try { folder = inventory().folder(absolute, check); }
        catch (error) { if (deniedRead(error)) { skip(source, "unreadable"); return; } throw error; }
        for (const row of folder.entries) {
          const name = String(row.name);
          let spelled = safePart(name) ? name : portableSpelling(name);
          for (let attempt = 2; !folder.take(spelled); attempt++) spelled = portableSpelling(name) + "%23" + attempt;
          const childStored = stored + "/" + spelled;
          const before = manifest.files.length + links.length + copies.length;
          walk(join(source, name), childStored, depth + 1);
          // Only an entry the archive holds (or a folder above one) keeps its
          // real name here; an empty folder is not stored at all.
          if (spelled !== name && manifest.files.length + links.length + copies.length > before) names.set(childStored, name);
        }
        return;
      }
      if (!before.isFile()) { skip(source, "special"); return; }
      if (workspace.skipFile(absolute)) return;
      if (items >= maxFiles) { skip(source, "file-limit"); return; }
      if (before.nlink > 1) {
        const key = `${before.dev}:${before.ino}`, first = firstName.get(key);
        if (first) { inventory().observe(absolute, before); copies.push({ path: stored, from: first }); items++; return; }
      }
      try { copy(source, stored, true); }
      catch (error) {
        if (!deniedRead(error) || ((error as NodeJS.ErrnoException).path && (error as NodeJS.ErrnoException).path !== absolute)) throw error;
        inventory().defer(source, stored);
        items++;
        return;
      }
      if (before.nlink > 1) firstName.set(`${before.dev}:${before.ino}`, stored);
      items++;
    };
    try {
      check();
      const rootNames = readdirSync(root).sort();
      // SQLite may create/remove these exact auxiliary files while taking its
      // own consistent backup. All other membership and file checks remain.
      const rootMembership=(entries:string[])=>entries.filter(name=>name!=="search.db"&&name!=="search.db-wal"&&name!=="search.db-shm"&&name!=="messages.db-wal"&&name!=="messages.db-shm"&&name!=="connected-app-ledger.db-wal"&&name!=="connected-app-ledger.db-shm"&&!/^morning-brief\.db-(wal|shm|journal)$/.test(name)&&name!=="phone-calls.db-wal"&&name!=="phone-calls.db-shm"&&name!=="phone-calls.db-journal"&&name!=="memcore.db-wal"&&name!=="memcore.db-shm"&&name!=="memcore.db-journal"&&name!=="memory-set-aside.db-wal"&&name!=="memory-set-aside.db-shm"&&name!=="memory-set-aside.db-journal");
      if (rootNames.length > maxFiles) fail("SNAPSHOT_LIMIT_EXCEEDED");
      // One list decides every top-level name (data-dir-inventory.ts).
      const kinds = new Map<string, NonNullable<ReturnType<typeof classifyDataDirEntry>>>();
      for (const name of rootNames) {
        const entry = classifyDataDirEntryForBackup(name);
        if (entry.backup === "refused") fail(entry.code ?? "BACKUP_UNCLASSIFIED_COMPONENT", name);
        kinds.set(name, entry);
        if (entry.backup === "database") items++;
      }
      // Records and single owner files first, so the owner's folders can
      // never crowd them out of the file limit.
      for (const name of rootNames) {
        const kind = kinds.get(name)!.backup;
        if (kind === "record" || kind === "owner-file") {
          if (!safePart(name)) fail("NONPORTABLE_SNAPSHOT_PATH", name);
          copy(name, name); items++;
        }
      }
      for (const name of rootNames) {
        const kind = kinds.get(name)!.backup;
        if (kind === "owner-folder") walk(name, name, 0);
        else if (kind !== "record" && kind !== "owner-file" && kind !== "database" && kind !== "sidecar") {
          omission(name, kinds.get(name)!.why);
          const skipReason = kinds.get(name)!.skip;
          if (skipReason) skip(name, skipReason);
        }
      }
      if (index) {
        for (const row of index.retries()) {
          const source = String(row.source), stored = String(row.stored);
          try { copy(source, stored, true); }
          catch (error) {
            if (!deniedRead(error) || ((error as NodeJS.ErrnoException).path && (error as NodeJS.ErrnoException).path !== join(root,source))) throw error;
            skip(source, "unreadable");
            continue;
          }
          // A deferred child can be the first stored entry under several renamed folders.
          const parts = portable(source).split("/");
          let path = stored;
          while (parts.length > 1) {
            const name = parts.pop()!;
            const slash = path.lastIndexOf("/");
            if (path.slice(slash + 1) !== name) names.set(path, name);
            path = path.slice(0, slash);
          }
        }
      }
      if (packed) {
        const { count, bytes: packedBytes, sha256 } = packed.finish();
        if (count) {
          manifest.packedFiles = count;
          manifest.files.push({ path: OWNER_STREAM, bytes: packedBytes, sha256 });
        }
      }
      for (const name of JSON_COMPONENTS) if (!rootNames.includes(name)) manifest.missing.push(name);
      if (links.length) manifest.links = links;
      if (copies.length) manifest.copies = copies;
      if (names.size) manifest.names = Array.from(names, ([path, name]) => ({ path, name }));
      if (skippedCount) { manifest.skipped = skipped; manifest.skippedCount = skippedCount; }
      mkdirSync(join(stage, "state"), { recursive: true, mode: 0o700 });
      // A conversation row the backup could not read is left out and listed with the other items a backup leaves out (1.0.22): the
      // manifest's database entry keeps its exact shape, and the list names the conversation and the message.
      const { setAside, memoryAside, recovered, foreign, ...database } = await installation.snapshotDatabase(join(stage, "state", "messages.db"), options.onProgress) as Awaited<ReturnType<OfflineInstallation["snapshotDatabase"]>> & { setAside?: SetAsideRow[]; memoryAside?: string[]; recovered?: string[]; foreign?: string[] };
      manifest.database = database;
      // What the database left out is listed before the owner's skipped files, which can be more than a list shows.
      const files = skipped.splice(0);
      // GitHub #50: a table, index, view or trigger Murage did not make, named; it stays in the live file. First, so that unreadable rows
      // never crowd its name out of the list and the log.
      for (const name of foreign ?? []) skip(`messages.db/${name}`, "unrecognised");
      // A memory row that failed memory's own proof is left out of the copy and named; every other memory row is kept.
      for (const item of memoryAside ?? []) skip(`messages.db/memory/${item}`, "unreadable");
      for (const row of setAside ?? []) {
        const path = `messages.db/conversation ${row.thread || "?"}/message ${row.id || "?"}`;
        // Keep the 1.0.26 skip entry, but distinguish a repaired selection from an omitted message.
        if (row.reason === "INVALID_ACTIVE_BRANCH" && skipped.length < MAX_LISTED_SKIPS) omission(shown(path), row.reason);
        skip(path, "unreadable");
      }
      skipped.push(...files.slice(0, MAX_LISTED_SKIPS - skipped.length));
      // GitHub #50: said here in full, not as a skip reason: 1.0.26 refuses a manifest with a reason it does not know.
      for (const name of recovered ?? []) omission(`messages.db/${name}`, RECOVERED_ROWS_NOTICE);
      if (skippedCount) { manifest.skipped = skipped; manifest.skippedCount = skippedCount; }
      if (skippedCount > MAX_LISTED_SKIPS) manifest.ownerSkipped = ownerSkipped;
      if (manifest.database.status === "copied") add("messages.db", manifest.database.bytes, manifest.database.sha256, "messages.db");
      else manifest.missing.push("messages.db");
      safeBackupProgress(options.onProgress)("ledger");
      // A consistent copy of the connected-app ledger, so unknown-outcome
      // records keep blocking duplicate actions on a restored computer.
      const ledger = await installation.snapshotConnectedLedger(join(stage, "state", "connected-app-ledger.db"));
      if (ledger.status === "copied") add("connected-app-ledger.db", ledger.bytes, ledger.sha256, "connected-app-ledger.db");
      // Bot phone calls: call history, owner-only transcripts and caller settings (BOT-CALLS-1020).
      for (const component of ["phone-calls.db", "morning-brief.db"] as const) {
        const copy = await installation.snapshotChecked(join(stage, "state", component), component);
        if (copy.status === "copied") add(component, copy.bytes, copy.sha256, component);
      }
      // The memory core, whole: its notes with its bring-over row, so a restore brings the 1.0.24 records over at most once (MAIN-RULING :12105).
      const memcore = await installation.snapshotMemcore(join(stage, "state", "memcore.db"));
      if (memcore.status === "copied") add("memcore.db", memcore.bytes, memcore.sha256, "memcore.db");
      // SR07: the rows the owner set aside, whole (memory/set-aside.ts): after a press the backup holds their only copy.
      const asidePlace = await installation.snapshotSetAside(join(stage, "state", "memory-set-aside.db"));
      if (asidePlace.status === "copied") add("memory-set-aside.db", asidePlace.bytes, asidePlace.sha256, "memory-set-aside.db");
      check();
      const assertSourceUnchanged = () => {
        check();
        if (JSON.stringify(rootMembership(readdirSync(root).sort())) !== JSON.stringify(rootMembership(rootNames))) fail("SOURCE_CHANGED");
        for (const [path, before] of observed) {
          const after = lstatSync(path);
          if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail("SOURCE_CHANGED", relative(root, path));
        }
        index?.verify(check);
      };
      seal();
      assertSourceUnchanged();
      writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
      // Return an owned private stage, not a published archive. This avoids
      // a directory rename-to-user-name race: portable file publication will
      // use no-replace linking when archive serialization is implemented.
      published = true;
      /** Frozen project bytes, projected records and databases live only in scratch. */
      const openFile = (stored: string) => {
        const held = inPlace.get(stored);
        if (!held) {
          const path = stored === OWNER_STREAM ? join(stage, OWNER_STREAM) : join(stage, "state", ...stored.split("/"));
          const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
          return createReadStream(path, { fd, autoClose: true });
        }
        if (held.frozen) {
          const now = lstatSync(held.absolute), was = held.identity;
          if (now.dev !== was.dev || now.ino !== was.ino || now.size !== was.size || now.mtimeMs !== was.mtimeMs || !now.isFile()) fail("SOURCE_CHANGED", portable(relative(root, held.absolute)));
          const fd = openSync(held.frozen, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
          return createReadStream(held.frozen,{fd,autoClose:true});
        }
        const fd = openSync(held.absolute, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
        const now = fstatSync(fd), was = held.identity;
        if (now.dev !== was.dev || now.ino !== was.ino || now.size !== was.size || now.mtimeMs !== was.mtimeMs || !now.isFile()) { closeSync(fd); fail("SOURCE_CHANGED", relative(root, held.absolute)); }
        return createReadStream(held.absolute, { fd, autoClose: true });
      };
      return { directory: stage, manifest, assertSourceUnchanged, openFile };
    } catch (error) {
      if (error instanceof InstallationSnapshotError) throw error;
      // The drive holding the backup folder filled up while the stage was
      // written: say so, as the rest of the capture does.
      if (["ENOSPC", "EDQUOT"].includes(String((error as NodeJS.ErrnoException)?.code))) throw new InstallationSnapshotError("BACKUP_DISK_FULL", { cause: error });
      // A plain filesystem error still names the item it was about.
      const path = (error as NodeJS.ErrnoException)?.path;
      throw new InstallationSnapshotError("STATE_SNAPSHOT_FAILED", { cause: error, ...(typeof path === "string" && path.startsWith(root + sep) ? { path: relative(root, path) } : {}) });
    } finally {
      if (!published) {
        try { seal(); } finally { rmSync(stage, { recursive: true, force: true }); }
      }
    }
}
