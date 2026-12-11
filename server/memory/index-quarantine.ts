// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMINDEX-BUSY-109. The memory search index is a projection of messages.db: a damaged one is set aside and rebuilt from messages.db
// (index.ts), so the set-aside copy is never read again. It still holds the words of every conversation it indexed, including ones the
// owner deleted after it was set aside, and nothing scrubs it. So it is removed as soon as the new index is open, and so is any copy an
// earlier build left. Only the index's own directory is looked at (never recursively), only names `<index file>.corrupt-<digits>` and
// their `-wal`/`-shm`, only regular files (never a link or a directory). No other quarantine (messages.db's included) is touched.
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { traceSlowStep } from "./claim-trace.ts";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";

/** SQLITE_CORRUPT and SQLITE_NOTADB: the only errors that say the file itself is damaged. */
const DAMAGED_CODES: ReadonlySet<number> = new Set([11, 26]);

/** Thrown when quick_check runs and answers something other than "ok". */
export class IndexDamagedError extends Error { constructor(answer: unknown) { super(`MEMORY_INDEX_DAMAGED:${String(answer).slice(0, 200)}`); } }

/** Whether an error from the integrity check means the file is damaged (set it aside), as against busy, locked, out of memory or an
 * I/O fault, which say nothing about the file: those are thrown, the helper's start fails and the controller starts it again later. */
export function indexDamaged(error: unknown): boolean {
  if (error instanceof IndexDamagedError) return true;
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && DAMAGED_CODES.has(code & 0xff);
}

/** quick_check on an open handle: returns normally for "ok", throws IndexDamagedError for any other answer, and lets a SQLite error through. */
export function checkIndex(db: DatabaseSync): void {
  const answer = db.prepare("PRAGMA quick_check").get()?.quick_check;
  if (answer !== "ok") throw new IndexDamagedError(answer);
}

/** The index file set beside the index file (MEMW spec 1.10): SQLite's log files, which it opens by name and follows a link, and the
 * MEMW sidecars (stop, seal ok, attempt marker). Every member is checked as one set (UNSAFE) and swept as one set. */
export const LOG_SUFFIXES = ["-wal", "-shm", "-walstop", "-walok", "-walattempt"] as const;
/** MEMW r3.2.8 point 1: `-walstop` is a presence-only marker. Nothing on the open path moves, unlinks or rewrites it: it stays at its live
 * name through quarantineIndex and prepareIndexOpen, and only removeStopMarker (the reset's completion) removes it. */
export const STOP_MARKER_SUFFIX = "-walstop";
/** The members that quarantineIndex moves and prepareIndexOpen unlinks: LOG_SUFFIXES minus the stop marker. */
export const MOVED_SUFFIXES: readonly string[] = LOG_SUFFIXES.filter(suffix => suffix !== STOP_MARKER_SUFFIX);
const UNSAFE = "UNSAFE_MEMORY_INDEX";

/** lstat that answers null for a name that is not there; any other fault is thrown (fail closed). */
function entry(path: string): Stats | null {
  try { return lstatSync(path); } catch (error) { if ((error as { code?: unknown })?.code === "ENOENT") return null; throw error; }
}

/** Run before every open of the index. A log file that is a link, a directory or anything but a regular file stops the start
 * (UNSAFE_MEMORY_INDEX): SQLite would read and write through it. With no index file, a log file at the live name belongs to no database
 * (a set-aside that failed half way, a crash): opened beside the new empty file, a WAL would bring the old words back into it. It is
 * removed, and if it cannot be the start fails and is retried, so a fresh index is never opened beside it. The stop marker is checked
 * (UNSAFE) but never removed here, with or without an index file (r3.2.8 point 1). */
export function prepareIndexOpen(path: string, unlink: (file: string) => void = unlinkSync): void {
  const indexFile = entry(path);
  if (indexFile && (!indexFile.isFile() || indexFile.isSymbolicLink())) throw new Error(UNSAFE);
  for (const suffix of LOG_SUFFIXES) {
    const file = `${path}${suffix}`, stat = entry(file);
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(UNSAFE);
    if (indexFile || !MOVED_SUFFIXES.includes(suffix)) continue;
    try { unlink(file); } catch (error) { if ((error as { code?: unknown })?.code !== "ENOENT") throw error; }
  }
}

/** For read-only connections (index-reader.ts), which must not write either: true only when the index file and any log file are regular
 * files (no link, no directory) and could be looked at. A read-only open still maps and can write the -shm, so a link there is refused. */
export function indexFilesRegular(path: string): boolean {
  try {
    for (const file of [path, ...LOG_SUFFIXES.map(suffix => `${path}${suffix}`)]) {
      const stat = entry(file);
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) return false;
    }
    return true;
  } catch { return false; }
}

/** Moves a damaged index and its log files aside under one name, as one set: if any rename fails, the ones already done are moved back
 * and the error is thrown (the start fails and is retried). Left at the live name, a log would be read into the new empty file. A log
 * that is not a regular file is refused (UNSAFE_MEMORY_INDEX). The stop marker is not moved: it stays at its live name, so the set
 * stays stopped until the reset completes (r3.2.8 point 1). Returns the main file's new name. `rename` is for tests only. */
export function quarantineIndex(path: string, now = Date.now(), rename: (from: string, to: string) => void = renameSync): string {
  const aside = `${path}.corrupt-${now}`, moved: Array<[from: string, to: string]> = [];
  try {
    for (const suffix of ["", ...MOVED_SUFFIXES]) {
      const from = `${path}${suffix}`, to = `${aside}${suffix}`;
      if (suffix) { const stat = entry(from); if (!stat) continue; if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(UNSAFE); }
      rename(from, to);
      moved.push([from, to]);
    }
  } catch (error) {
    // Logs first, the index file last. If a log cannot be put back, the index file stays aside: restored without its log it could pass
    // the check while missing the log's writes (deletions among them). With no index file the next start removes any log at the live
    // name (prepareIndexOpen) and rebuilds; the sweep removes the set-aside copies.
    let whole = true;
    for (const [from, to] of moved.reverse()) {
      if (from === path && !whole) break;
      try { rename(to, from); } catch { whole = false; }
    }
    throw error;
  }
  return aside;
}

/** r3.2.8-H.1 7: like quarantineIndex, but every present member (main, then MOVED_SUFFIXES) is moved whatever its type: rename moves a link
 * or a directory itself, never its target. No prepareIndexOpen, no UNSAFE refusal. The stop marker still never moves (residual, stated:
 * a link at `-walstop` reads `unsafe` and is not moved by this; the start keeps failing UNSAFE until the link is removed). Same rollback
 * as quarantineIndex (logs first, main last). */
export function quarantineIndexAny(path: string, now = Date.now(), rename: (from: string, to: string) => void = renameSync): string {
  const aside = `${path}.corrupt-${now}`, moved: Array<[from: string, to: string]> = [];
  try {
    for (const suffix of ["", ...MOVED_SUFFIXES]) {
      const from = `${path}${suffix}`, to = `${aside}${suffix}`;
      if (!entry(from)) continue;
      rename(from, to);
      moved.push([from, to]);
    }
  } catch (error) {
    let whole = true;
    for (const [from, to] of moved.reverse()) {
      if (from === path && !whole) break;
      try { rename(to, from); } catch { whole = false; }
    }
    throw error;
  }
  return aside;
}

/** r3.2.8-H.1 5 / H.2 2: a read-only, never-waiting look at the index file set. lstat of main and every LOG_SUFFIXES member first (a present
 * link or non-regular member: `unsafe`; an lstat error other than ENOENT: `busy`, never `unsafe`); main ENOENT: `absent`; else a read-only
 * open with timeout 0 reads index_meta reset_done: primary errcode 26 or 11: `damaged`; a value equal to `resetId`: `holds-R`; no such
 * table or row (SQLITE_ERROR 1, or no row): `healthy`; every other result (BUSY, LOCKED, CANTOPEN, IOERR, PERM, READONLY, fs EBUSY/EPERM/
 * EACCES): `busy`. The handle is closed before return. Synchronous. */
export type IndexProbe = "absent" | "healthy" | "damaged" | "unsafe" | "holds-R" | "busy";
/** probeIndexFile is for the memory index file only: a path whose name is messages.db (or its -wal/-shm) is refused before anything is looked at. */
export class IndexProbeRefusedError extends Error { constructor(name: string) { super(`MEMORY_INDEX_PROBE_REFUSED:${name}`); } }
export function probeIndexFile(path: string, resetId?: number): IndexProbe {
  if (/^messages\.db(-wal|-shm)?$/.test(basename(path))) throw new IndexProbeRefusedError(basename(path));
  const started = performance.now();
  try { return probeCore(path, resetId); } finally { traceSlowStep("memory.index-probe", performance.now() - started); }
}
function probeCore(path: string, resetId: number | undefined): IndexProbe {
  let main: Stats | null = null;
  try {
    for (const file of [path, ...LOG_SUFFIXES.map(suffix => `${path}${suffix}`)]) {
      const stat = entry(file);
      if (file === path) main = stat;
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) return "unsafe";
    }
  } catch { return "busy"; }
  if (!main) return "absent";
  let db: DatabaseSync | null = null;
  try {
    db = openSqlite(path, { readOnly: true, timeout: 0 });
    const row = db.prepare("SELECT value FROM index_meta WHERE key='reset_done'").get();
    if (row === undefined) return "healthy";
    return resetId !== undefined && String(row.value) === String(resetId) ? "holds-R" : "healthy";
  } catch (error) {
    const code = (error as { errcode?: unknown } | null)?.errcode;
    if (typeof code === "number") {
      const primary = code & 0xff;
      if (primary === 26 || primary === 11) return "damaged";
      if (primary === 1) return "healthy"; // no such table
    }
    return "busy";
  } finally { try { db?.close(); } catch { /* read-only handle */ } }
}

/** Whether `<index>-walstop` is there (any content, any type). An lstat error other than ENOENT counts as present (fail closed). */
export function stopMarkerPresent(indexPath: string): boolean {
  try { lstatSync(`${indexPath}${STOP_MARKER_SUFFIX}`); return true; }
  catch (error) { return (error as { code?: unknown })?.code !== "ENOENT"; }
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return; // NTFS: a directory cannot be opened for fsync; its metadata is journaled
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** r3.2.8 3.3 step 2, the only removal of the stop marker: unlink `<index>-walstop` (ENOENT counts as done), then fsync the directory.
 * Throws on any other fault (the caller answers "failed": the marker stays and the reset is retried). `io` is for tests only. */
export function removeStopMarker(indexPath: string, io: { unlink?: (file: string) => void; fsyncDir?: (dir: string) => void } = {}): void {
  try { (io.unlink ?? unlinkSync)(`${indexPath}${STOP_MARKER_SUFFIX}`); }
  catch (error) { if ((error as { code?: unknown })?.code !== "ENOENT") throw error; }
  (io.fsyncDir ?? syncDirectory)(dirname(indexPath));
}

function quarantinePattern(indexPath: string): RegExp {
  const name = basename(indexPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${name}\\.corrupt-\\d+(?:${LOG_SUFFIXES.map(x => x.replace(".", "\\.")).join("|")})?$`);
}

/** Unlinks every set-aside copy of this index (and its log files) in the index's own directory. A file that cannot be removed now
 * (held open elsewhere, on Windows) is named in `left`; the memory controller tries again (worker-controller.ts sweepIndexQuarantines).
 * `left` is also set when the directory could not be read. */
export function removeIndexQuarantines(indexPath: string): { removed: string[]; left: string[] } {
  const directory = dirname(indexPath), pattern = quarantinePattern(indexPath), removed: string[] = [], left: string[] = [];
  let names: string[];
  try { names = readdirSync(directory); } catch (error) { return { removed, left: (error as { code?: unknown })?.code === "ENOENT" ? [] : [directory] }; }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const file = join(directory, name);
    let stat: Stats | null;
    try { stat = entry(file); } catch { left.push(name); continue; } // could not be looked at now: tried again later, never taken as gone
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    try { unlinkSync(file); removed.push(name); } catch (error) { if ((error as { code?: unknown })?.code !== "ENOENT") left.push(name); }
  }
  return { removed, left };
}
