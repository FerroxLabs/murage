// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// A PUT streams to the project root and publishes only the finished file. Only this process knows which copies are eligible for Undo.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { DISK_FULL_MESSAGE } from "../shared/attachment-storage.ts";
import { addOutstandingBytes, availableForNewBytes, isNoSpaceError } from "./disk-space.ts";
import { publishNoReplace } from "./publish-file.ts";

export const DROP_FILE_MAX_BYTES = 200 * 1024 * 1024;

export class FileRefused extends Error {
  readonly status: number;
  sources?: string[];
  readonly code?: "file_exists" | "drop_ended";
  constructor(status: number, message: string, code?: "file_exists" | "drop_ended") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A folder as it is on the disk, whatever its name; `born` tells it from a later folder that got its number. */
export interface DropRoot { path: string; dev: string; ino: string; born: string }

type Copy = { path: string; folders: DropRoot[]; stamp: BigIntStats };
type Drop = {
  owner: string; root: DropRoot; copies: Copy[]; sources: boolean; ended: boolean;
  stop?: () => void; expiry?: ReturnType<typeof setTimeout>;
};

const OUTSIDE = "Choose a file inside the project folder.";
const CHANGED = "The project's folder was changed meanwhile, so copying stopped.";
const DELETED = "The project was deleted, so copying stopped.";
const CANT_WRITE = "Murage couldn't write into this folder.";
const UNKNOWN = "Murage no longer knows this drop, so copying stopped.";
const errno = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;
const stat = (path: string) => lstatSync(path, { bigint: true });

/** The folder at `path` (its real path) as it is on the disk now. */
export function dropRoot(path: string): DropRoot {
  const at = stat(path);
  if (!at.isDirectory()) throw new FileRefused(409, "The project folder is missing. Pick it again.");
  return { path, dev: String(at.dev), ino: String(at.ino), born: String(at.birthtimeNs) };
}
const sameRoot = (a: DropRoot, b: DropRoot) => a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.born === b.born;

/** The relative path a drop carries ("notes.md", "Research/2024/a.pdf"), split into safe segments. */
export function fileSegments(relative: unknown): string[] {
  if (typeof relative !== "string" || !relative || relative.length > 1024 || relative.includes("\0") || relative.includes("\\") || relative.startsWith("/")) throw new FileRefused(400, OUTSIDE);
  const parts = relative.split("/");
  if (parts.length > 32 || parts.some(part => !part || part === "." || part === ".." || part.includes(":") || part.length > 255)) throw new FileRefused(400, OUTSIDE);
  return parts;
}

const sameFile = (a: BigIntStats, b: BigIntStats) => a.isFile() && b.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameFileAndSize = (a: BigIntStats, b: BigIntStats) => sameFile(a, b) && a.size === b.size;
const unchanged = (a: BigIntStats, b: BigIntStats) => sameFileAndSize(a, b) && a.ctimeNs !== 0n && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;

function checkFolders(folders: DropRoot[]) {
  const [root, ...nested] = folders;
  try {
    if (realpathSync.native(root!.path) !== root!.path || !sameRoot(root!, dropRoot(root!.path))) throw new Error();
  } catch { throw new FileRefused(409, CHANGED, "drop_ended"); }
  try {
    for (const dir of nested) if (!sameRoot(dir, dropRoot(dir.path))) throw new Error();
  } catch { throw new FileRefused(400, OUTSIDE); }
}

function checkedPath(copy: Copy) {
  checkFolders(copy.folders);
  const target = join(copy.folders[0]!.path, copy.path);
  if (!unchanged(copy.stamp, stat(target))) throw new FileRefused(409, CHANGED);
  return target;
}

export class ProjectDrops {
  private readonly held = new Map<string, Drop>();
  private readonly deleting = new Set<string>();
  private readonly rootOf: (owner: string) => DropRoot;
  constructor(rootOf: (owner: string) => DropRoot) { this.rootOf = rootOf; }

  async put(owner: string, id: string | null, relative: unknown, body: Readable, options: { bytes?: number; left?: number; sources?: boolean } = {}) {
    if (this.deleting.has(owner)) throw new FileRefused(409, DELETED, "drop_ended");
    const fresh = id === null || id === "new";
    const key = fresh ? randomUUID() : id;
    const drop: Drop | undefined = fresh
      ? { owner, root: this.rootOf(owner), copies: [], sources: !!options.sources, ended: false }
      : this.held.get(key);
    if (!drop || drop.owner !== owner || drop.stop || drop.ended || drop.sources !== !!options.sources) throw new FileRefused(409, UNKNOWN, "drop_ended");
    clearTimeout(drop.expiry);
    drop.ended = true;
    const expected = options.bytes ?? 0;
    let promised = 0, bytes = 0, stopped = false, flushing = false;
    let fd: number | undefined, hidden: string | undefined, scratch: BigIntStats | undefined;
    const folders = [drop.root];
    const current = () => {
      if (stopped) throw new FileRefused(409, DELETED, "drop_ended");
      if (!sameRoot(drop.root, this.rootOf(owner))) throw new FileRefused(409, CHANGED, "drop_ended");
      checkFolders(folders);
    };
    const handles: number[] = [];
    const pin = (picked: DropRoot) => {
      if (process.platform !== "linux") return picked.path;
      const handle = openSync(picked.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(handle);
      const dir = fstatSync(handle, { bigint: true });
      if (String(dir.dev) !== picked.dev || String(dir.ino) !== picked.ino) throw new FileRefused(400, OUTSIDE);
      return `/proc/self/fd/${handle}`;
    };
    const close = () => {
      if (fd !== undefined) {
        try {
          if (hidden && scratch && unchanged(scratch, fstatSync(fd, { bigint: true }))) {
            if (!handles.length) {
              // Without a directory handle, a moved folder can be reached safely only through our open file.
              try { checkFolders([drop.root]); } catch { ftruncateSync(fd, 0); return; }
            }
            if (unchanged(scratch, stat(hidden))) unlinkSync(hidden);
          }
        } catch { /* leave anything we cannot verify */ }
        finally { const file = fd; fd = undefined; closeSync(file); }
      }
      while (handles.length) closeSync(handles.pop()!);
    };
    const reserve = (amount: number) => {
      if (availableForNewBytes(drop.root.path) < amount) throw new FileRefused(507, DISK_FULL_MESSAGE);
      promised += amount;
      addOutstandingBytes(amount);
    };
    const tooLarge = () => new FileRefused(413, "That file is too large to copy in.");
    try {
      const parts = fileSegments(relative), name = parts.pop()!;
      if (expected > DROP_FILE_MAX_BYTES) throw tooLarge();
      current();
      let parent = drop.root.path;
      for (const part of parts) {
        parent = join(parent, part);
        try { mkdirSync(parent); } catch (cause) { if (errno(cause) !== "EEXIST") throw cause; }
        if (!stat(parent).isDirectory()) throw new FileRefused(400, OUTSIDE);
        const nested = dropRoot(parent);
        if (nested.dev !== drop.root.dev) throw new FileRefused(409, CANT_WRITE);
        folders.push(nested);
      }
      reserve(expected);
      const root = pin(drop.root);
      hidden = join(root, `.murage-drop-${randomUUID()}`);
      fd = openSync(hidden, "wx", 0o644);
      scratch = fstatSync(fd, { bigint: true });
      drop.stop = () => { stopped = true; if (!flushing) close(); };
      this.held.set(key, drop);
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        if (stopped) continue;
        checkFolders(folders);
        if (!unchanged(scratch, stat(hidden))) throw new FileRefused(409, CHANGED);
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        bytes += buffer.length;
        if (bytes > DROP_FILE_MAX_BYTES) throw tooLarge();
        if (bytes > promised) reserve(bytes - promised);
        try {
          for (let done = 0; done < buffer.length;) done += writeSync(fd, buffer, done, buffer.length - done);
        } finally { scratch = fstatSync(fd, { bigint: true }); }
      }
      if (stopped) throw new FileRefused(409, DELETED, "drop_ended");
      flushing = true;
      await promisify(fsync)(fd);
      current();
      // Windows can finalize write times at flush and again when the last writer closes.
      const flushed = stat(hidden);
      if (Number(scratch.size) !== bytes || !sameFileAndSize(scratch, flushed)) throw new FileRefused(409, CHANGED);
      scratch = flushed;
      const beside = parts.length ? pin(folders.at(-1)!) : root;
      if (drop.sources && !options.left) drop.copies.forEach(checkedPath);
      const dot = name.lastIndexOf("."), cut = dot > 0 ? dot : name.length;
      for (let attempt = 1; ; attempt++) {
        const free = attempt === 1 ? name : `${name.slice(0, cut)} (${attempt})${name.slice(cut)}`;
        const target = join(beside, free);
        try { publishNoReplace(hidden, target, { atomic: true }); }
        catch (cause) {
          if (errno(cause) !== "EEXIST") throw cause;
          if (id === null || attempt >= 100) throw new FileRefused(409, `${parts.concat(name).join("/")} is already in the project folder.`, "file_exists");
          continue;
        }
        // Linking and unlinking change ctime. Record the final stamp only after the temporary name is gone.
        try {
          const temp = lstatSync(hidden, { bigint: true, throwIfNoEntry: false });
          if (temp && sameFile(scratch, temp)) unlinkSync(hidden);
        } catch { /* the final name is already in place, leave an inaccessible temporary name alone */ }
        hidden = undefined;
        close();
        checkFolders(folders);
        const path = [...parts, free].join("/"), stamp = stat(join(parent, free));
        if (!sameFileAndSize(scratch, stamp)) throw new FileRefused(409, CHANGED);
        drop.copies.push({ path, folders, stamp });
        drop.ended = !options.left;
        const sources = drop.sources && drop.ended ? drop.copies.map(copy => copy.path) : undefined;
        return { drop: key, path, bytes, sources };
      }
    } catch (cause) {
      const refusal = cause instanceof FileRefused ? cause
        : isNoSpaceError(cause) || (cause as { status?: number }).status === 507 ? new FileRefused(507, DISK_FULL_MESSAGE)
        : errno(cause) === "EFBIG" ? tooLarge() : new FileRefused(409, CANT_WRITE);
      if (drop.sources && drop.copies.length && !stopped && sameRoot(drop.root, this.rootOf(owner))) {
        refusal.sources = drop.copies.flatMap(copy => {
          try { checkedPath(copy); return [copy.path]; } catch { return []; }
        });
      }
      throw refusal;
    } finally {
      addOutstandingBytes(-promised);
      delete drop.stop;
      close();
      if (!drop.copies.length || id === null || (drop.sources && drop.ended)) this.held.delete(key);
      else if (!stopped) {
        drop.expiry = setTimeout(() => this.held.delete(key), 15 * 60_000);
        drop.expiry.unref?.();
      }
    }
  }

  undo(owner: string, id: string) {
    const drop = this.held.get(id);
    if (!drop || drop.owner !== owner || drop.stop || drop.sources) throw new FileRefused(409, "Murage can't take this drop back any more. Check the project folder.");
    clearTimeout(drop.expiry);
    this.held.delete(id);
    let current = false;
    try { current = sameRoot(drop.root, this.rootOf(owner)); } catch { /* report every inaccessible file */ }
    const left: string[] = [];
    for (const copy of drop.copies) {
      if (current) try { unlinkSync(checkedPath(copy)); continue; } catch { /* keep and report it */ }
      left.push(copy.path);
    }
    return { removed: drop.copies.length - left.length, ...(left.length ? { left } : {}) };
  }

  async deletingOwner<T>(owner: string, remove: () => Promise<T>): Promise<T> {
    if (this.deleting.has(owner)) throw new FileRefused(409, DELETED, "drop_ended");
    this.deleting.add(owner);
    try {
      for (const [id, drop] of this.held) if (drop.owner === owner) {
        this.held.delete(id);
        clearTimeout(drop.expiry);
        drop.stop?.();
      }
      return await remove();
    } finally { this.deleting.delete(owner); }
  }
}
