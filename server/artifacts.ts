import { readTurnPolicy } from "./decision/index.ts";
import { executionStore } from "./execution-audience.ts";
import { DATA_DIR } from "./config.ts";
import { isSecretExportFile } from "./export-secrets.ts";
import { partitionFileRefusal } from "./partition-files.ts";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "./counted-fs.ts";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { summaryLines } from "../shared/file-display.ts";
import type { Artifact, ArtifactKind, ArtifactPage, ArtifactPreview, ArtifactQuery, ArtifactRegistration } from "../shared/artifacts.ts";
import { isOutputProducer, type OutputProducer } from "../shared/output-publication.ts";
import { sanitizeDisplayTextUnit } from "./transcript-page.ts";
import { redactSecretsInText } from "./redact.ts";
import { availableForNewBytes, isNoSpaceError, type DiskSpaceError } from "./disk-space.ts";
import { DISK_FULL_MESSAGE, isDiskSpaceCode, type DiskSpaceCode } from "../shared/attachment-storage.ts";

export const ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** `managedOutput` marks a Murage-owned output root (generated images) that
 * authorizes reading saved rows only. Registration never selects it unless a
 * trusted host publisher asks for it; it is not a task working folder. */
export interface ArtifactScope { botId: string; botName: string; workspaceRoot: string; threadId?: string; runId?: string; threadAvailable?: boolean; managedOutput?: boolean }
/** Host-only provenance for trusted automatic producers. Never read from a
 * request body. `expectedSha256` names the exact bytes the caller verified
 * (a workspace revision's content digest): a source that hashes to anything
 * else is refused with `reason` "content-changed" before any copy or row is
 * written, so a refused registration leaves nothing in Files. A named write
 * can reuse a saved version once its source and saved bytes are verified. */
export interface ArtifactProvenance { producer?: OutputProducer; publicationId?: string; allowManagedOutput?: boolean; expectedSha256?: string; reuseSavedVersion?: boolean }
export interface ArtifactAccess { owner: boolean; scopes: readonly ArtifactScope[] }
export class ArtifactError extends Error {
  readonly status: number;
  /** "content-changed": the source no longer holds the bytes the caller
   * verified (`expectedSha256`). Nothing was written. */
  /** "disk-full" / "disk-unknown": no room on the disk for the copy, or its
   * free space could not be read (disk-space.ts). Nothing was written. */
  readonly reason?: "content-changed" | DiskSpaceCode;
  constructor(status: number, message: string, reason?: "content-changed" | DiskSpaceCode) { super(message); this.status = status; if (reason !== undefined) this.reason = reason; }
}
function fail(status: number, message: string): never { throw new ArtifactError(status, message); }
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const fingerprint = (stat: Stats) => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
const clean = (value: string, max: number) => redactSecretsInText(value).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
function directory(path: string) { const stat = lstatSync(path); if (!stat.isDirectory() || stat.isSymbolicLink()) fail(409, "The file location is not a plain folder or it changed."); return stat; }
function rootPath(path: string) {
  if (typeof path !== "string" || !isAbsolute(path)) fail(403, "An authorized workspace is required.");
  directory(path); const root = realpathSync.native(path);
  if (root === parse(root).root || root === realpathSync.native(homedir())) fail(403, "A dedicated workspace is required.");
  return root;
}
// Canonical aliases (notably Darwin /var) must keep matching after the
// original workspace is deleted. Resolve existing ancestors only, no scan.
export function artifactWorkspaceIdentity(path: string): string {
  let current = resolve(path); const suffix: string[] = [];
  for (let depth = 0; depth < 256; depth++) {
    try { return join(realpathSync.native(current), ...suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(current); if (parent === current) break;
    suffix.unshift(basename(current)); current = parent;
  }
  fail(403, "An authorized workspace is required.");
}
/** True when `path` is `base` or below it. Uses the platform's own separator
 * and comparison (Windows paths are case-insensitive), so a partition boundary
 * holds on every OS: a literal "/" test never matches a Windows path. */
export function workspacePathWithin(path: string, base: string): boolean {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
/** Private setup and memory names. `last` marks the final path segment,
 * where the setup file names apply as well as the private folder names. */
export function isPrivateWorkspaceName(name: string, last: boolean): boolean {
  return /^(memory|skills|credentials)$/i.test(name) || (last && /^(MEMORY|SOUL|AGENTS|CLAUDE)\.md$/i.test(name));
}
function relativePath(path: string, noLimits = false) {
  if (typeof path !== "string" || path.length > 2048 || /[\\\u0000-\u001f:]/.test(path) || isAbsolute(path)) fail(400, "Use a relative file path inside this task's workspace.");
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || (!noLimits && part.startsWith(".")) || part.length > 255)) fail(400, "Use a relative file path inside this task's workspace.");
  if (!noLimits && parts.some((part, index) => isPrivateWorkspaceName(part, index === parts.length - 1))) fail(403, "Private setup and memory files are not deliverables.");
  return parts;
}
function sourceFile(root: string, relative: string, noLimits = false) {
  const observed: Array<[string, Stats]> = [[root, directory(root)]];
  let path = root; const parts = relativePath(relative, noLimits);
  for (const [index, part] of parts.entries()) {
    path = join(path, part); const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      if (!noLimits || index < parts.length - 1) fail(409, "Linked files are not supported.");
      observed.push([path, stat]);
      path = realpathSync.native(path);
      if (!workspacePathWithin(path, root)) fail(409, "Linked files are not supported.");
      const target = lstatSync(path);
      if (!target.isFile()) fail(409, "Only ordinary files are supported.");
      observed.push([path, target]);
      continue;
    }
    if (index < parts.length - 1) { if (!stat.isDirectory()) fail(409, "The file location is not a plain folder or it changed."); }
    else if (!stat.isFile() || (!noLimits && stat.nlink !== 1)) fail(409, "Only ordinary files are supported.");
    observed.push([path, stat]);
  }
  return { path, stat: observed.at(-1)![1], observed };
}
/** Browser password and cookie stores, service accounts and saved infrastructure state, whose names export-secrets.ts does not know. */
const SIGN_IN_STORE = /^(?:logins(?:-backup)?\.json|key[34]\.db|login data.*|web data.*|local state|cookies.*|service[-_ ]?account.*\.json|.*\.tfstate(?:\..*)?|wallet\.dat|.*\.keychain(?:-db)?)$/i;
/** A finished file elsewhere on this computer, by its full path (No limits only: there the bot could copy it into its folder and hand
 * over the copy). Secret and hidden files, links to them and Murage's own data are refused; never on a Cloud home, where the server
 * can read more than the bot. */
function outsideFile(path: string) {
  const real = realpathSync.native(path);
  if (existsSync(DATA_DIR) && workspacePathWithin(real, realpathSync.native(DATA_DIR))) fail(403, "Murage's own files are not handed over.");
  if ([path, real].some(at => isSecretExportFile(at.split(sep).join("/")) || SIGN_IN_STORE.test(basename(at)))) fail(403, "This is a secret or hidden file, so it is not handed over.");
  const stat = lstatSync(real);
  if (!stat.isFile()) fail(409, "Only ordinary files are supported.");
  // Every check above goes by name and folder, and a hard link gives the same bytes a second name that passes them all.
  if (stat.nlink !== 1) fail(409, "This file has a second name elsewhere on this computer (a hard link), so it is not handed over.");
  return { path: real, stat, observed: [[real, stat]] as Array<[string, Stats]> };
}
// 0.1.52 R3-T1: workspace discovery (server/workspace-files.ts) reuses these
// exact rules instead of a second copy. Behaviour is unchanged.
export {
  rootPath as authorizedArtifactRoot,
  relativePath as artifactRelativePathParts,
  directory as safeArtifactDirectory,
  sourceFile as verifiedArtifactSource,
  fingerprint as artifactSourceFingerprint,
  // 1.0.9 bot email attachments (server/email/attachments.ts) run registerArtifact's whole verified read, not a copy of it
  readVerified as readVerifiedArtifactFile,
  same as sameArtifactStat,
};
function readVerified(path: string, limit: number, expected?: Stats, noLimits = false) {
  const before = expected ?? lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || (!noLimits && before.nlink !== 1)) fail(409, "Only ordinary files are supported.");
  if (before.size > limit) fail(413, "This file exceeds the supported size limit.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!same(before, fstatSync(fd))) fail(409, "The file changed during verification.");
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) { const count = readSync(fd, bytes, offset, bytes.length - offset, null); if (!count) fail(409, "The file changed during verification."); offset += count; }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0 || !same(before, fstatSync(fd)) || !same(before, lstatSync(path))) fail(409, "The file changed during verification.");
    return bytes;
  } finally { closeSync(fd); }
}
/** Extensions saved as kind `text`: plain documents and data, plus the source
 * and configuration formats a bot writes. A text artifact previews inline
 * (chat card, Files, workspace) within ARTIFACT_PREVIEW_MAX_BYTES and only when
 * its bytes decode as UTF-8; the preview is served as text/plain and never
 * executed, so a wider list changes what is shown, not what runs. Formats that
 * are also images (.svg) or commonly hold credentials (.env, .pem, .key) stay
 * `other` and download only. */
export const ARTIFACT_TEXT_EXTENSIONS: readonly string[] = Object.freeze([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".log", ".rst", ".adoc", ".tex", ".diff", ".patch",
  ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".xml", ".css", ".scss", ".less", ".sql", ".graphql", ".gql", ".proto",
  ".go", ".rs", ".rb", ".php", ".java", ".kt", ".kts", ".swift", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".m", ".lua", ".r",
  ".pl", ".ex", ".exs", ".erl", ".hs", ".scala", ".clj", ".dart", ".vue", ".svelte",
]);
function format(path: string): { kind: ArtifactKind; mime: string; extension: string } {
  const extension = extname(path).toLowerCase();
  if ([".html", ".htm"].includes(extension)) return { kind: "html", mime: "text/html", extension };
  const images: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
  if (images[extension]) return { kind: "image", mime: images[extension], extension };
  if (ARTIFACT_TEXT_EXTENSIONS.includes(extension)) return { kind: "text", mime: "text/plain", extension };
  return { kind: "other", mime: "application/octet-stream", extension: /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ".bin" };
}
/** Start-up only: a `.candidate-*` is a copy a save was writing when the app
 * stopped. Saves are synchronous, so none is mid-write when this runs, and
 * every one found is a leftover that would otherwise take disk forever.
 * Returns how many were removed. A missing library is nothing to sweep. */
export function sweepArtifactCandidates(storageRoot: string): number {
  let names: string[];
  try { names = readdirSync(resolve(storageRoot)); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!/^\.candidate-[0-9a-f-]{36}$/i.test(name)) continue;
    const path = join(resolve(storageRoot), name);
    try { const stat = lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink()) continue; unlinkSync(path); removed += 1; } catch { /* gone or not ours to remove */ }
  }
  return removed;
}
function storage(path: string) {
  const parent = resolve(path); directory(join(parent, ".."));
  try { mkdirSync(parent, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  directory(parent); return realpathSync.native(parent);
}
function accessScopes(access: ArtifactAccess) {
  if (access.owner !== true) fail(404, "Files are unavailable.");
  if (!Array.isArray(access.scopes) || access.scopes.length > 20_000) fail(400, "Invalid file scope.");
  return access.scopes;
}
export function initializeArtifacts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL, extension TEXT NOT NULL, created_at INTEGER NOT NULL,
    bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL, source_root TEXT NOT NULL,
    relative_path TEXT NOT NULL, source_fingerprint TEXT NOT NULL,
    UNIQUE(bot_id,thread_id,run_id,source_root,relative_path,sha256));
    CREATE INDEX IF NOT EXISTS artifacts_scope_date ON artifacts(bot_id,source_root,thread_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS artifacts_kind_date ON artifacts(kind,created_at DESC);`);
  // 0.1.52 K0 schema, frozen: no lane edits it afterwards. Both additions are
  // nullable/idempotent so existing installations upgrade in place and older
  // rows keep "unknown producer" rather than an invented one.
  const columns = new Set((db.prepare("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>).map(column => column.name));
  if (!columns.has("producer")) db.exec("ALTER TABLE artifacts ADD COLUMN producer TEXT");
  if (!columns.has("publication_id")) db.exec("ALTER TABLE artifacts ADD COLUMN publication_id TEXT");
  // a bot's newest files, newest first, read without sorting its whole history (working-context.ts recentFiles)
  db.exec("CREATE INDEX IF NOT EXISTS artifacts_bot_date ON artifacts(bot_id,created_at DESC)");
  db.exec(`CREATE TABLE IF NOT EXISTS output_publications (
    id TEXT PRIMARY KEY, producer TEXT NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
    path_token TEXT NOT NULL, sha256 TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, stage TEXT NOT NULL,
    artifact_id TEXT, attachment_id TEXT, message_id TEXT, error_category TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(producer,bot_id,thread_id,run_id,path_token,sha256));
    CREATE INDEX IF NOT EXISTS output_publications_scope ON output_publications(bot_id,thread_id,run_id);
    CREATE INDEX IF NOT EXISTS output_publications_stage ON output_publications(stage,updated_at);
    -- Shell card recovery (output-publication.ts resumeRegisteredShellCards) reads only registered, unannounced receipts that have
    -- an artifact: its work follows the runs still owing a card, never the history of published outputs. Same WHERE as that query.
    CREATE INDEX IF NOT EXISTS output_publications_unannounced ON output_publications(bot_id,thread_id,run_id,created_at) WHERE producer='shell-output' AND stage='registered' AND message_id IS NULL AND artifact_id IS NOT NULL;`);
  // the producing provider turn, kept with the receipt so a card written after a restart still names it (output-publication.ts)
  const receiptColumns = new Set((db.prepare("PRAGMA table_info(output_publications)").all() as Array<{ name: string }>).map(column => column.name));
  if (!receiptColumns.has("turn_id")) db.exec("ALTER TABLE output_publications ADD COLUMN turn_id TEXT");
}
/** "Prepare to reinstall" (installation-memory-downgrade.ts): 1.0.2 holds output_publications to the exact text it creates, so its backup refuses
 * the table with the 1.0.3 turn_id column (DATABASE_SCHEMA_UNSUPPORTED). The column leaves; the receipts stay, and a later 1.0.3 adds it back
 * empty, as on a 1.0.2 file (a card written after that names no turn, as before 1.0.3). Idempotent. */
export function downgradeOutputPublicationTurnTo102(db: DatabaseSync): { dropped: boolean } {
  if (!db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name='output_publications'").get()) return { dropped: false };
  const columns = (db.prepare("PRAGMA table_info(output_publications)").all() as Array<{ name: string }>).map(column => column.name);
  if (!columns.includes("turn_id")) return { dropped: false };
  db.exec("ALTER TABLE output_publications DROP COLUMN turn_id");
  return { dropped: true };
}
interface Row { id: string; name: string; kind: ArtifactKind; mime: string; bytes: number; sha256: string; extension: string; created_at: number; bot_id: string; thread_id: string; run_id: string; source_root: string; relative_path: string; source_fingerprint: string; producer: string | null; publication_id: string | null }
const blobName = (row: Pick<Row, "sha256" | "extension">) => {
  if (!/^[a-f0-9]{64}$/.test(row.sha256) || !/^\.[a-z0-9]{1,12}$/.test(row.extension)) fail(409, "Saved file identity is invalid.");
  return row.sha256 + row.extension;
};
function matching(row: Row, access: ArtifactAccess) {
  return accessScopes(access).find(scope => scope.botId === row.bot_id && (scope.threadId === undefined || scope.threadId === row.thread_id) && artifactWorkspaceIdentity(scope.workspaceRoot) === row.source_root);
}
function publicRow(row: Row, scope: ArtifactScope, storageRoot: string): Artifact {
  let sourceState: Artifact["sourceState"] = "unavailable", savedState: Artifact["savedState"] = "unavailable";
  try { sourceState = fingerprint(sourceFile(row.source_root, row.relative_path, true).stat) === row.source_fingerprint ? "current" : "changed"; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") sourceState = "missing"; }
  try { directory(storageRoot); const stat = lstatSync(join(storageRoot, blobName(row))); savedState = stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === row.bytes ? "available" : "unavailable"; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") savedState = "missing"; }
  const [safeName, safeBotName, safePath] = sanitizeDisplayTextUnit([row.name, scope.botName, row.relative_path]);
  const name = clean(safeName, 200);
  return { id: row.id, name, filename: name.toLowerCase().endsWith(row.extension) ? name : name + row.extension, kind: row.kind, mime: row.mime, bytes: row.bytes, sha256: row.sha256, createdAt: row.created_at,
    botId: row.bot_id, botName: clean(safeBotName, 100), threadId: row.thread_id, ...(row.run_id ? { runId: row.run_id } : {}), ...(isOutputProducer(row.producer) ? { producer: row.producer } : {}), relativePath: safePath,
    sourceState, savedState, sourceConversationAvailable: scope.threadAvailable !== false && scope.threadId !== undefined };
}

/** Trusted caller provides the exact currently authorized workspace; input
 * cannot choose an absolute root or claim another run's provenance. */
export function registerArtifact(db: DatabaseSync, storageRoot: string, input: ArtifactRegistration, access: ArtifactAccess, provenance: ArtifactProvenance = {}): Artifact {
  const scope = accessScopes(access).find(scope => scope.botId === input.botId && scope.threadId === input.threadId && scope.threadAvailable !== false
    && (scope.managedOutput === true) === (provenance.allowManagedOutput === true));
  if (!scope) fail(404, "This task's file scope is unavailable.");
  if (provenance.producer !== undefined && !isOutputProducer(provenance.producer)) fail(400, "Invalid file producer.");
  if (provenance.publicationId !== undefined && (typeof provenance.publicationId !== "string" || !/^[a-f0-9-]{36}$/.test(provenance.publicationId))) fail(400, "Invalid file publication.");
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.length > 200)) fail(400, "Use a short file title.");
  try {
    const noLimits = !!scope.runId && readTurnPolicy({ threadId: input.threadId, generation: scope.runId })?.permission.noLimits === true;
    const bot = executionStore()?.bot(input.botId);
    const denied = bot && !noLimits ? partitionFileRefusal(bot, input.threadId, [input.relativePath], scope.workspaceRoot) : null;
    if (denied) fail(403, denied);
    const root = rootPath(scope.workspaceRoot);
    let outside: ReturnType<typeof outsideFile> | undefined;
    if (noLimits && isAbsolute(input.relativePath) && input.relativePath.length <= 2048 && process.env.MURAGE_CLOUD_ROLE !== "home") {
      const inside = [root, resolve(scope.workspaceRoot)].find(base => workspacePathWithin(resolve(input.relativePath), base));
      if (!inside) outside = outsideFile(resolve(input.relativePath));
      // Outside, the path is kept from the workspace ("../reports/a.csv"): Files finds the row, and nothing reads the original again.
      input = { ...input, relativePath: relative(inside ?? root, resolve(input.relativePath)).split(sep).join("/") };
    }
    const source = outside ?? sourceFile(root, input.relativePath, noLimits);
    const limit = noLimits ? Number.POSITIVE_INFINITY : ARTIFACT_MAX_BYTES;
    const bytes = readVerified(source.path, limit, source.stat, noLimits);
    if (source.observed.some(([path, stat]) => !same(stat, lstatSync(path))) || (outside && realpathSync.native(outside.path) !== outside.path)) fail(409, "The file location changed during verification.");
    const sha256 = hash(bytes);
    // Before the blob and the row: a save-version or keep-previous copy is
    // exactly the revision the caller verified, or it is nothing at all.
    if (provenance.expectedSha256 !== undefined && sha256 !== provenance.expectedSha256) throw new ArtifactError(409, "The file changed before it could be saved.", "content-changed");
    const fileFormat = format(input.relativePath), directoryPath = storage(storageRoot), blob = join(directoryPath, sha256 + fileFormat.extension);
    let exists = false;
    try { exists = hash(readVerified(blob, limit)) === sha256; if (!exists) fail(409, "The saved copy failed verification."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!exists) {
      // Room follows the disk (disk-space.ts): no fixed total, no count, and no
      // walk of the whole library per save. A nearly full disk is the refusal.
      let available: number;
      try { available = availableForNewBytes(directoryPath); }
      catch (error) { const refusal = error as DiskSpaceError; throw new ArtifactError(507, refusal.message, isDiskSpaceCode(refusal.code) ? refusal.code : "disk-unknown"); }
      if (available < bytes.length) throw new ArtifactError(507, DISK_FULL_MESSAGE, "disk-full");
      const candidate = join(directoryPath, `.candidate-${randomUUID()}`); let fd: number | undefined, created = false;
      try {
        fd = openSync(candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600); created = true;
        writeFileSync(fd, bytes); fsyncSync(fd); closeSync(fd); fd = undefined;
        linkSync(candidate, blob);
      } finally { if (fd !== undefined) closeSync(fd); if (created) unlinkSync(candidate); }
      if (hash(readVerified(blob, limit)) !== sha256) fail(409, "The saved copy failed verification.");
    }
    if (provenance.reuseSavedVersion) {
      const prior = db.prepare("SELECT * FROM artifacts WHERE bot_id=? AND thread_id=? AND source_root=? AND relative_path=? AND sha256=? ORDER BY created_at DESC LIMIT 1")
        .get(input.botId, input.threadId, root, input.relativePath, sha256) as Row | undefined;
      if (prior) return publicRow(prior, { ...scope, workspaceRoot: root }, directoryPath);
    }
    const id = randomUUID(), name = clean(input.name?.trim() || basename(input.relativePath), 200), run = scope.runId ?? "";
    db.prepare("INSERT OR IGNORE INTO artifacts(id,name,kind,mime,bytes,sha256,extension,created_at,bot_id,thread_id,run_id,source_root,relative_path,source_fingerprint,producer,publication_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, name, fileFormat.kind, fileFormat.mime, bytes.length, sha256, fileFormat.extension, Date.now(), input.botId, input.threadId, run, root, input.relativePath, fingerprint(source.stat), provenance.producer ?? null, provenance.publicationId ?? null);
    const row = db.prepare("SELECT * FROM artifacts WHERE bot_id=? AND thread_id=? AND run_id=? AND source_root=? AND relative_path=? AND sha256=?")
      .get(input.botId, input.threadId, run, root, input.relativePath, sha256) as unknown as Row;
    return publicRow(row, { ...scope, workspaceRoot: root }, directoryPath);
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") fail(404, "That file was not found inside this task's workspace.");
    if (isNoSpaceError(error)) throw new ArtifactError(507, DISK_FULL_MESSAGE, "disk-full");
    fail(409, "The file could not be saved. The original was preserved.");
  }
}

export function listArtifacts(db: DatabaseSync, storageRoot: string, query: ArtifactQuery, access: ArtifactAccess): ArtifactPage {
  const scopes = accessScopes(access), page = query.page ?? 0, pageSize = query.pageSize ?? 25;
  if (!Number.isInteger(page) || page < 0 || page > 100_000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100
    || (query.query !== undefined && (typeof query.query !== "string" || query.query.length > 200))
    || [query.botId, query.threadId].some(value => value !== undefined && (typeof value !== "string" || value.length > 200))
    || (query.path !== undefined && (typeof query.path !== "string" || !query.path || query.path.length > 4096 || !query.botId || !query.threadId))
    || (query.kind !== undefined && !["html", "text", "image", "other"].includes(query.kind))
    || [query.since, query.until].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) fail(400, "Invalid Files filters.");
  // One exact file: the same path in the same folder. A copy saved from another chat that works in that folder is a copy of this file;
  // the same path in another folder is not. The rule below still leaves out every copy this caller may not see.
  const at = query.path === undefined ? undefined : scopes.find(scope => scope.botId === query.botId && scope.threadId === query.threadId);
  if (query.path !== undefined && !at) return { items: [], total: 0, page, pageSize };
  const threadId = at ? "" : query.threadId ?? "", folder = at ? artifactWorkspaceIdentity(at.workspaceRoot) : "";
  const predicate = `EXISTS (SELECT 1 FROM json_each(?) s WHERE json_extract(s.value,'$.botId')=bot_id AND json_extract(s.value,'$.workspaceRoot')=source_root AND (json_extract(s.value,'$.threadId') IS NULL OR json_extract(s.value,'$.threadId')=thread_id))
    AND (?='' OR bot_id=?) AND (?='' OR thread_id=?) AND (?='' OR kind=?) AND (? IS NULL OR created_at>=?) AND (? IS NULL OR created_at<=?) AND (?='' OR instr(lower(name || ' ' || relative_path),?)>0) AND (?='' OR (source_root=? AND relative_path=?))`;
  const search = (query.query ?? "").toLowerCase().trim();
  const args = [JSON.stringify(scopes.map(scope => ({ ...scope, workspaceRoot: artifactWorkspaceIdentity(scope.workspaceRoot) }))), query.botId ?? "", query.botId ?? "", threadId, threadId, query.kind ?? "", query.kind ?? "", query.since ?? null, query.since ?? null, query.until ?? null, query.until ?? null, search, search, folder, folder, query.path ?? ""];
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE ${predicate}`).get(...args)?.n ?? 0);
  const rows = db.prepare(`SELECT * FROM artifacts WHERE ${predicate} ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(...args, pageSize, page * pageSize) as unknown as Row[];
  return { items: rows.map(row => publicRow(row, matching(row, access)!, storageRoot)), total, page, pageSize };
}

/** ROUTINE-DELIVER-1010: the Files ids of the outputs published in one routine run's own conversation (images and workspace outputs,
 * by their receipts, made in [from, to] even when a file's card is written later), oldest first, at most `limit`. Read through
 * output_publications_stage from `from`: the work is the outputs saved since the run started, never the Files history. */
export function runPublishedArtifactIds(db: DatabaseSync, input: { botId: string; threadId: string; from: number; to: number; limit: number }): string[] {
  const rows = db.prepare("SELECT artifact_id AS id FROM output_publications INDEXED BY output_publications_stage WHERE stage='registered' AND updated_at>=? AND bot_id=? AND thread_id=? AND created_at>=? AND created_at<=? AND artifact_id IS NOT NULL ORDER BY created_at ASC, id LIMIT ?")
    .all(input.from, input.botId, input.threadId, input.from, input.to, input.limit) as Array<{ id: string }>;
  return rows.map(row => row.id);
}

/** ROUTINE-DELIVER-1010: true while this conversation still has an output it is saving (a receipt retained or attached, touched since
 * `since`): a routine run's result waits for it. Read through output_publications_stage: the work is the outputs still in flight. */
export function publicationUnsettled(db: DatabaseSync, input: { botId: string; threadId: string; since: number }): boolean {
  return db.prepare("SELECT 1 FROM output_publications INDEXED BY output_publications_stage WHERE stage IN ('retained','attached') AND updated_at>=? AND bot_id=? AND thread_id=? LIMIT 1")
    .get(input.since, input.botId, input.threadId) !== undefined;
}

export function describeArtifact(db: DatabaseSync, storageRoot: string, id: string, access: ArtifactAccess): Artifact {
  accessScopes(access); const row = db.prepare("SELECT * FROM artifacts WHERE id=?").get(id) as unknown as Row | undefined;
  const scope = row && matching(row, access); if (!row || !scope) fail(404, "This saved file is unavailable.");
  return publicRow(row, scope, storageRoot);
}

/** Who owns one saved file: a primary-key lookup, so the scopes that authorize
 * it can be built for that bot and conversation alone instead of for every
 * conversation Murage has ever held. */
export function artifactOwner(db: DatabaseSync, id: string): { botId: string; threadId: string; sourceRoot: string } | undefined {
  const row = db.prepare("SELECT bot_id, thread_id, source_root FROM artifacts WHERE id=?").get(id) as { bot_id: string; thread_id: string; source_root: string } | undefined;
  return row ? { botId: row.bot_id, threadId: row.thread_id, sourceRoot: row.source_root } : undefined;
}
/** Source roots a bot's saved files were taken from (served by the
 * (bot_id, source_root, ...) index). Pass `sourceRoot` to check one root. */
export function retainedSourceRoots(db: DatabaseSync, botId: string, sourceRoot?: string): string[] {
  const rows = (sourceRoot === undefined
    ? db.prepare("SELECT DISTINCT source_root FROM artifacts WHERE bot_id=?").all(botId)
    : db.prepare("SELECT DISTINCT source_root FROM artifacts WHERE bot_id=? AND source_root=?").all(botId, sourceRoot)) as Array<{ source_root: string }>;
  return rows.map(row => String(row.source_root));
}

/** SU08: the owner removes one saved file. Its stored copy goes first, unless another saved file has the same content (copies are
 * stored once by content), so a failed removal leaves the row and says so instead of leaving an unlisted copy on disk. */
export function deleteArtifact(db: DatabaseSync, storageRoot: string, id: string, access: ArtifactAccess): void {
  accessScopes(access); const row = db.prepare("SELECT * FROM artifacts WHERE id=?").get(id) as unknown as Row | undefined;
  if (!row || !matching(row, access)) fail(404, "This saved file is unavailable.");
  const shared = db.prepare("SELECT 1 FROM artifacts WHERE sha256=? AND extension=? AND id<>? LIMIT 1").get(row.sha256, row.extension, id);
  if (!shared) {
    // the storage folder must be a plain folder (as for reads), so a symlinked folder never sends the unlink somewhere else
    const blob = join(resolve(storageRoot), blobName(row));
    try { directory(storageRoot); if (!lstatSync(blob).isSymbolicLink()) unlinkSync(blob); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail(409, "The saved copy could not be removed. Check that Murage can write to its data folder, then try again."); }
  }
  db.prepare("DELETE FROM artifacts WHERE id=?").run(id);
}

export function readArtifact(db: DatabaseSync, storageRoot: string, id: string, access: ArtifactAccess, expectedPath?: string) {
  accessScopes(access); const row = db.prepare("SELECT * FROM artifacts WHERE id=?").get(id) as unknown as Row | undefined;
  const scope = row && matching(row, access); if (!row || !scope || (expectedPath !== undefined && row.relative_path !== expectedPath)) fail(404, "This saved file is unavailable.");
  try {
    directory(storageRoot); const path = join(storageRoot, blobName(row)), bytes = readVerified(path, Math.max(ARTIFACT_MAX_BYTES, row.bytes));
    if (bytes.length !== row.bytes || hash(bytes) !== row.sha256) fail(409, "The saved copy changed and cannot be opened. Register the original again if it is still available.");
    return { artifact: publicRow(row, scope, storageRoot), bytes, verifiedNativePath: path };
  } catch (error) { if (error instanceof ArtifactError) throw error; fail(410, "The saved copy is missing or unreadable. Register the original again if it is still available."); }
}

export function previewArtifact(db: DatabaseSync, storageRoot: string, id: string, access: ArtifactAccess, head = false): ArtifactPreview {
  const { artifact, bytes } = readArtifact(db, storageRoot, id, access);
  if (bytes.length > ARTIFACT_PREVIEW_MAX_BYTES || artifact.kind === "other") return { artifact, mode: "download" };
  if (artifact.kind === "image") return { artifact, mode: "image", content: `data:${artifact.mime};base64,${bytes.toString("base64")}` };
  let content: string; try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { artifact, mode: "download" }; }
  if (head && artifact.kind === "text") return { artifact, mode: "text", ...summaryLines(content) };
  return { artifact, mode: artifact.kind, content };
}

/** Owner-only initial HTTP adapter. Root authenticates internal tool calls
 * separately; clients cannot pass workspaceRoot or native paths. */
export function artifactsRequest(db: DatabaseSync, storageRoot: string, request: { method: string; path: string; query?: ArtifactQuery; body?: ArtifactRegistration }, access: ArtifactAccess) {
  try {
    accessScopes(access);
    if (request.path === "/api/artifacts" && request.method === "GET") return { status: 200, body: listArtifacts(db, storageRoot, request.query ?? {}, access) };
    if (request.path === "/api/artifacts/register" && request.method === "POST") {
      if (!request.body || Object.keys(request.body).some(key => !["botId", "threadId", "relativePath", "name"].includes(key))) fail(400, "Invalid file registration.");
      return { status: 201, body: { artifact: registerArtifact(db, storageRoot, request.body, access) } };
    }
    const metadata = /^\/api\/artifacts\/([a-f0-9-]{36})$/.exec(request.path);
    if (metadata && request.method === "GET") return { status: 200, body: { artifact: describeArtifact(db, storageRoot, metadata[1], access) } };
    if (metadata && request.method === "DELETE") { deleteArtifact(db, storageRoot, metadata[1], access); return { status: 200, body: { deleted: true } }; }
    const match = /^\/api\/artifacts\/([a-f0-9-]{36})\/(preview|download)$/.exec(request.path);
    if (match && request.method === "GET") {
      if (match[2] === "preview") return { status: 200, body: previewArtifact(db, storageRoot, match[1], access, request.query?.head), headers: { "content-type": "application/json; charset=utf-8", "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "cache-control": "no-store" } };
      const { artifact, bytes } = readArtifact(db, storageRoot, match[1], access);
      return { status: 200, bytes, headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))}`, "x-content-type-options": "nosniff", "cache-control": "no-store" } };
    }
    return { status: 404, body: { error: "Files are unavailable." } };
  } catch (error) { if (error instanceof ArtifactError) return { status: error.status, body: { error: error.message, ...(isDiskSpaceCode(error.reason) ? { code: error.reason } : {}) } }; throw error; }
}

/** Bytes the Files library holds on disk, for storage settings. Reporting
 * only: one walk when someone opens the page, never on the save path. */
export function artifactStorageBytes(storageRoot: string): number {
  let names: string[];
  try { names = readdirSync(resolve(storageRoot)); } catch { return 0; }
  let bytes = 0;
  for (const name of names) {
    try { const stat = lstatSync(join(resolve(storageRoot), name)); if (stat.isFile()) bytes += stat.size; } catch { /* vanished */ }
  }
  return bytes;
}
