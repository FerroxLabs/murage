// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// A file gets its name only once, after all bytes arrive.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync, type BigIntStats, type Stats } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { WORKSPACE_ADD_MAX_BYTES, type WorkspaceAddResult, type WorkspaceScopeRef } from "../shared/workspace-files.ts";
import { restrictToOwnerAsync } from "../electron/backup-windows-acl.mjs";
import { writeSync } from "./counted-fs.ts";
import { isNoSpaceError } from "./disk-space.ts";
import { publishNoReplace } from "./publish-file.ts";
import { ensureTaskWorkspace, selectFileWorkspace } from "./workspace.ts";
import { WorkspaceFileError, folderIds, observeDirectoryPath, requireWritableWorkspace, requireAuthorizedRoot, requireReady, resolveWorkspaceRoot, workspaceFileParts, type WorkspaceFilesDeps } from "./workspace-files.ts";

const refuse = (code: WorkspaceFileError["code"], message: string) => new WorkspaceFileError(code, message);
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const statOf = (path: string): Stats | undefined => { try { return lstatSync(path); } catch (error) { if (errno(error) === "ENOENT") return undefined; throw error; } };
const same = (a: Stats | undefined, b: Stats | undefined) => a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

const identity = (stat: Stats) => [stat.dev, stat.ino, stat.birthtimeMs].join("/");
const stages = (dataDir: string) => join(dataDir, "tmp", "workspace-drops");
const local = (dataDir: string) => realpathSync.native(stages(dataDir)) === stages(realpathSync.native(dataDir));

// Check at batch creation, before the browser sends a body, and on direct or later PUTs.
export function requireUploadDrive(dataDir: string, device: number) {
  const dir = stages(dataDir);
  let area: Stats;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!local(dataDir)) throw refuse("root-changed", "The folder changed.");
    area = lstatSync(dir);
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    if (isNoSpaceError(error)) throw refuse("quota-exceeded", "There is no room left for this file. Nothing was left behind.");
    throw refuse("write-failed", "Murage couldn't prepare the upload.");
  }
  if (area.dev !== device) throw refuse("unsafe-drive", "Choose a folder on the same drive as Murage.");
  return area;
}

// Bind the private name to the open file before writing any bytes. No separate crash record.
function stageName(drop: string, stat: BigIntStats) {
  return drop + "." + createHash("sha256").update([drop, stat.dev, stat.ino, stat.birthtimeNs].join("/")).digest("hex");
}

function removeStage(dataDir: string, name: string) {
  const path = join(stages(dataDir), name);
  try {
    if (!local(dataDir)) return;
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat?.isFile() && name === stageName(name.slice(0, name.lastIndexOf(".")), stat)) unlinkSync(path);
  } catch { /* retry on startup */ }
}

export function cleanWorkspaceDrops(dataDir: string) {
  const dir = stages(dataDir);
  if (!statOf(dir) || !local(dataDir)) return;
  for (const name of readdirSync(dir)) {
    if (/^\.murage-drop-[0-9a-f-]{36}\.[a-f0-9]{64}$/.test(name)) removeStage(dataDir, name);
  }
}

const fileId = (path: string, expected?: BigIntStats, retained = false) => {
  const stat = lstatSync(path, { bigint: true });
  if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size !== expected.size)) return;
  return stat.isFile() && (stat.nlink === 1n || retained && stat.nlink === 2n) ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.nlink].join("/") : undefined;
};
const receipts = new Map<string, { batchId?: string; root: string; result: WorkspaceAddResult; id: string }>();
const receiptKey = (scope: WorkspaceScopeRef, path: string, id: string, batchId?: string) => JSON.stringify([scope.botId, scope.threadId, path, id, batchId]);

function matches(root: string, path: string, id: string) {
  try {
    const file = join(root, path);
    return realpathSync.native(file) === file && fileId(file, undefined, true) === id;
  } catch { return false; }
}

export function uploadReceipt(scope: WorkspaceScopeRef, path: string, id: string, root?: string, batchId?: string) {
  const receipt = receipts.get(receiptKey(scope, path, id, batchId));
  if (receipt && root === receipt.root && matches(root, path, receipt.id)) return receipt.result;
}

export function verifiedUploads(batchId: string, root?: string) {
  const uploads: [string, string][] = [];
  for (const receipt of receipts.values()) {
    if (receipt.batchId !== batchId || receipt.root !== root) continue;
    const { relativePath, uploadId } = receipt.result;
    if (matches(root, relativePath, receipt.id)) uploads.push([uploadId!, relativePath]);
  }
  return uploads;
}

export async function addWorkspaceFile(deps: WorkspaceFilesDeps, request: { scope: WorkspaceScopeRef; relativePath: string; directory?: string; folderId?: string; uploadId?: string; batchId?: string; folders?: Map<string, string> }, body: Readable, limit = WORKSPACE_ADD_MAX_BYTES): Promise<WorkspaceAddResult> {
  const { scope, relativePath, folderId, directory = "", uploadId } = request;
  requireWritableWorkspace(deps, scope);
  const changed = () => refuse("root-changed", "The folder changed.");
  if (directory && !relativePath.startsWith(directory + "/")) throw changed();
  const depth = directory ? directory.split("/").length : 0;
  const parts = workspaceFileParts(relativePath);
  let resolved = resolveWorkspaceRoot(deps, scope);
  requireReady(resolved);
  const pending = resolved.pending;
  if (folderId !== undefined && (folderId === "pending") !== pending) throw changed();
  if (pending && depth) throw changed();
  // A chat that has not run yet: its folder is made now, the one its first message would make.
  if (resolved.pending) { ensureTaskWorkspace(scope.botId, scope.threadId); resolved = resolveWorkspaceRoot(deps, scope); requireReady(resolved); }
  const root = resolved.root, rootStat = resolved.rootStat;
  if (!root || !rootStat) throw refuse("root-changed", "The folder can't be found any more.");
  requireAuthorizedRoot(deps, scope, root);

  const clash = () => refuse("already-exists", "A file with that name is already in this folder.");
  const rootHere = () => {
    const current = selectFileWorkspace(deps.dataDir, deps.store, scope.botId, scope.threadId);
    try { return !!current && realpathSync.native(current.root) === root && identity(lstatSync(root)) === identity(rootStat); }
    catch { return false; }
  };
  const target = join(root, ...parts);
  let parents: ReturnType<typeof observeDirectoryPath>;
  try { parents = observeDirectoryPath(root, rootStat, parts.slice(0, -1)); }
  catch (error) {
    if (errno(error) === "not-found") throw changed();
    throw error;
  }
  const ids = folderIds(scope, root, parents.map(parent => parent.stat), parts);
  if (!pending && folderId !== undefined && ids[depth] !== folderId) throw changed();
  const moved = (published = false) => parents.some(({ path, stat }) => {
    const now = statOf(path);
    if (!published && now?.isSymbolicLink()) throw refuse("linked-file", "Files are not added to linked folders.");
    return !now || identity(now) !== identity(stat);
  });
  const check = () => {
    requireWritableWorkspace(deps, scope);
    if (!rootHere() || moved()) throw changed();
  };
  const dir = stages(deps.dataDir), drop = ".murage-drop-" + randomUUID();
  let name = "", bytes = 0;
  try {
    const area = requireUploadDrive(deps.dataDir, parents.at(-1)!.stat.dev);
    if (process.platform === "win32") {
      try { await restrictToOwnerAsync(dir, { directory: true }); }
      catch { throw refuse("unsafe-drive", "Murage can't keep the upload private on this drive."); }
    } else if (area.mode & 0o077 || area.uid !== process.getuid!()) throw refuse("unsafe-drive", "Murage can't keep the upload private on this drive.");
    check();
    const pinned = request.folders;
    if (pinned) ids.forEach((id, i) => {
      const path = parts.slice(0, i).join("/");
      if (pinned.has(path) && pinned.get(path) !== id) throw changed();
      pinned.set(path, id);
    });
    if (statOf(target)) throw clash();
    const empty = join(dir, drop);
    const fd = openSync(empty, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    let opened: BigIntStats;
    try {
      name = stageName(drop, fstatSync(fd, { bigint: true }));
      renameSync(empty, join(dir, name));
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > limit) throw refuse("too-large", "That file is larger than 200 MB, the most one file can be.");
        check();
        for (let done = 0; done < buffer.length;) {
          const written = writeSync(fd, buffer, done, buffer.length - done);
          if (!written) throw refuse("write-failed", "Murage couldn't write this file.");
          done += written;
        }
      }
      await promisify(fsync)(fd);
      opened = fstatSync(fd, { bigint: true });
    } finally { closeSync(fd); }
    check();
    requireAuthorizedRoot(deps, scope, root);
    const staged = join(dir, name);
    if (body.readableAborted || ("socket" in body && (body.socket as { destroyed?: boolean } | null)?.destroyed)
      || !local(deps.dataDir) || !same(statOf(dir), area) || stageName(drop, lstatSync(staged, { bigint: true })) !== name) throw changed();
    try { publishNoReplace(staged, target, { atomic: true }); } catch (error) {
      if (errno(error) === "EEXIST") throw clash();
      if (errno(error) === "ENOTSUP") throw refuse("unsafe-drive", "This drive can't prevent files from being replaced.");
      throw error;
    }
    // Publication is final. Retire our private link before recording the resulting ctime.
    removeStage(deps.dataDir, name);
    name = "";
    const result = { relativePath, bytes, ...(uploadId ? { uploadId, folderIds: ids } : {}) };
    try {
      if (moved(true)) return { ...result, warning: "folder-changed" };
      const id = rootHere() && fileId(target, opened, same(statOf(staged), statOf(target)));
      if (!id) return { ...result, warning: "unverified" };
      if (uploadId) {
        receipts.set(receiptKey(scope, relativePath, uploadId, request.batchId), { result, root, id, batchId: request.batchId });
        if (receipts.size > 512) receipts.delete(receipts.keys().next().value!);
      }
      return result;
    } catch { return { ...result, warning: "unverified" }; }
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    if (!rootHere()) throw changed();
    if (isNoSpaceError(error)) throw refuse("quota-exceeded", "There is no room left for this file. Nothing was left behind.");
    throw refuse("write-failed", "Murage couldn't write into this folder. Nothing was left behind.");
  } finally {
    if (name) removeStage(deps.dataDir, name);
  }
}
