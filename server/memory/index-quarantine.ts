// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMINDEX-BUSY-109. The memory search index is a projection of messages.db: a damaged one is set aside and rebuilt from messages.db
// (index.ts). Forget lists the set-aside files until the owner removes them.
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, type BigIntStats, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { writeSync } from "../counted-fs.ts";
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

/** M14w: a file's identity read exactly. NTFS file numbers are often above 2^53, where a number-valued stat rounds (two files can read
 * alike, one file never matches its record); it is kept as decimal text. Node's bigint stat is signed: a file number with the top bit set
 * (an NTFS sequence number from 0x8000) reads negative, and is kept as that text. */
export interface FileId { dev: string; ino: string }
function exactEntry(path: string): BigIntStats | null {
  try { return lstatSync(path, { bigint: true }); } catch (error) { if ((error as { code?: unknown })?.code === "ENOENT") return null; throw error; }
}
const idOf = (stat: BigIntStats): FileId => ({ dev: String(stat.dev), ino: String(stat.ino) });
const sameId = (stat: BigIntStats, id: FileId) => String(stat.dev) === id.dev && String(stat.ino) === id.ino;
/** A stored identity part: decimal text as idOf writes it, or a safe integer (records written before M14w); anything else (a rounded
 * number) is not exact. */
function idPart(value: unknown): string | null {
  if (typeof value === "string") return /^(0|-?[1-9]\d*)$/.test(value) ? value : null;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? String(value) : null;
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
      if (entry(to)) throw new Error("a set-aside index with this name already exists");
      rename(from, to);
      moved.push([from, to]);
    }
  } catch (error) {
    // Logs first, the index file last. If a log cannot be put back, the index file stays aside: restored without its log it could pass
    // the check while missing the log's writes (deletions among them). With no index file the next start removes any log at the live
    // name (prepareIndexOpen) and rebuilds.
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
      if (entry(to)) throw new Error("a set-aside index with this name already exists");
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

/** All names that keep H130 cleanup pending, including links and directories. */
export function indexQuarantineNames(indexPath: string): string[] {
  const pattern = quarantinePattern(indexPath);
  return readdirSync(dirname(indexPath)).filter(name => pattern.test(name));
}

export function indexQuarantines(indexPath: string): string[] {
  const dir = dirname(indexPath);
  return indexQuarantineNames(indexPath).filter(name => {
    try { return entry(join(dir, name))?.isFile() === true; } catch { return true; }
  });
}

export const RETIRED_FTS_STOP = "stale_fts_over_step";
// This build's word index never uses posting_fts. Recognize it before open changes the schema.
export const RETIRED_FTS_SQL = "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND (name='posting_fts' OR name GLOB 'stale_[0-9]*_posting_fts') LIMIT 1";

/** Record the reset's exact file identities before the first rename. A restart can then
 * prove ownership even if the helper died between moving the main file and its logs. */
export function quarantineRetiredIndex(indexPath: string, resetId: number): void {
  // A file that owes its deletion scrub holds forgotten words as a retired word table does: its copy is recorded too, so the proven
  // rebuild removes it (MAIN-RULING :44033). A file that cannot be read throws: the start fails and is retried, nothing is moved.
  if (!indexFileOwesDeletion(indexPath)) { quarantineIndex(indexPath); return; }

  const stat = lstatSync(indexPath, { bigint: true });
  const old = readResetAside(indexPath);
  if (old && old !== "torn" && old.resetId === resetId) {
    // A cut before the move retries the same name. A later partial rebuild never replaces the ownership record.
    if (!sameId(stat, old)) { quarantineIndex(indexPath); return; }
    if (!entry(join(dirname(indexPath), old.name))) {
      quarantineIndex(indexPath, Number(old.name.split(".corrupt-").at(-1)));
      return;
    }
  }
  let now = Date.now();
  while (["", ...MOVED_SUFFIXES].some(suffix => entry(`${indexPath}.corrupt-${now}${suffix}`))) now++;
  const members: NonNullable<ResetAside["members"]> = {};
  for (const suffix of MOVED_SUFFIXES) {
    const member = exactEntry(`${indexPath}${suffix}`);
    if (member?.isFile()) members[suffix] = idOf(member);
  }
  writeResetAside(indexPath, { resetId, name: `${basename(indexPath)}.corrupt-${now}`, ...idOf(stat), members });
  quarantineIndex(indexPath, now);
}

/** The stopped live file itself still holds deleted words: the retired word table, or the deletion scrub it owes. A missing or unreadable
 * file says no (the stop marker and the set-aside record are read on their own). */
export function indexFileOwesDeletion(indexPath: string): boolean {
  if (!entry(indexPath)?.isFile()) return false;
  const db = openSqlite(indexPath, { readOnly: true, timeout: 0 });
  try {
    return Boolean(db.prepare(RETIRED_FTS_SQL).get()) ||
      (Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='index_meta'").get()) &&
      Boolean(db.prepare("SELECT 1 FROM main.index_meta WHERE key IN ('delete_scrub_owed','delete_scrub_target')").get()));
  } finally { db.close(); }
}

export const RESET_ASIDE_SUFFIX = "-resetaside";
export interface ResetAside extends FileId { resetId: number; name: string; members?: Record<string, FileId>; proven?: true }

export function writeResetAside(indexPath: string, record: ResetAside): void {
  const path = `${indexPath}${RESET_ASIDE_SUFFIX}`, temp = `${path}.${randomUUID()}.tmp`, data = Buffer.from(JSON.stringify(record));
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      if (writeSync(fd, data, 0, data.length, 0) !== data.length) throw new Error("RESET_ASIDE_SHORT_WRITE");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dirname(indexPath));
  } finally { if (entry(temp)) unlinkSync(temp); }
}

/** The record, null when there is none; a record that cannot be read or does not name a set-aside copy of this index is "torn" (kept:
 * nothing is removed on its word). */
export function readResetAside(indexPath: string): ResetAside | null | "torn" {
  let raw: string;
  try {
    const path = `${indexPath}${RESET_ASIDE_SUFFIX}`, stat = entry(path);
    if (!stat) return null;
    if (!stat.isFile() || stat.size > 4096) return "torn";
    raw = readFileSync(path, "utf8");
  } catch { return "torn"; }
  try {
    const value = JSON.parse(raw) as { resetId?: unknown; name?: unknown; dev?: unknown; ino?: unknown; members?: Record<string, { dev?: unknown; ino?: unknown } | null>; proven?: unknown };
    const dev = idPart(value.dev), ino = idPart(value.ino);
    const ok = Number.isSafeInteger(value.resetId) && typeof value.name === "string" && quarantinePattern(indexPath).test(value.name) && /\.corrupt-\d+$/.test(value.name)
      && !/[\\/]/.test(value.name) && dev !== null && ino !== null;
    const members: Record<string, FileId> = {};
    for (const [suffix, id] of Object.entries(value.members ?? {})) {
      const memberDev = idPart(id?.dev), memberIno = idPart(id?.ino);
      if (MOVED_SUFFIXES.includes(suffix) && memberDev !== null && memberIno !== null) members[suffix] = { dev: memberDev, ino: memberIno };
    }
    return ok ? { resetId: value.resetId as number, name: value.name as string, dev: dev!, ino: ino!, members, ...value.proven === true ? { proven: true as const } : {} } : "torn";
  } catch { return "torn"; }
}

function dropResetAside(indexPath: string): void {
  try { unlinkSync(`${indexPath}${RESET_ASIDE_SUFFIX}`); } catch (error) { if ((error as { code?: unknown })?.code !== "ENOENT") throw error; }
  syncDirectory(dirname(indexPath));
}

/** Settles the record (worker-controller.ts settleResetAside). `proof(resetId)`: "proven" when the rebuilt index of that reset is complete
 * against the authoritative records, "open" while it may still be, "superseded" when that reset is no longer the last one (its rebuild
 * can never be proven: the record is dropped and the copy stays H130). Order: proof written durably, then the copy's log members, then
 * its main file, a directory fsync, then the record dropped. A stop anywhere before the record is dropped repeats the step at the next
 * start (the proof is not taken again once written). The main file is removed only while it is the very file the reset moved (same
 * device and inode, a regular file); otherwise nothing of it is removed and the record is dropped (H130). A member that is a link or a
 * directory is left (and named by indexQuarantineNames). Answers what is left: "none" (no record), "kept" (record kept), "removed". */
export function settleResetAside(indexPath: string, proof: (resetId: number) => "proven" | "open" | "superseded"): "none" | "kept" | "removed" {
  const record = readResetAside(indexPath);
  if (record === null) return "none";
  if (record === "torn") return "kept";
  if (!record.proven) {
    const verdict = proof(record.resetId);
    if (verdict === "superseded") { dropResetAside(indexPath); return "none"; }
    if (verdict !== "proven") return "kept";
    writeResetAside(indexPath, { ...record, proven: true });
  } else {
    // ASTRA r3 High 2: a proof found on disk may be one whose directory fsync failed: it is made durable now, before anything is removed
    syncDirectory(dirname(indexPath));
  }
  const main = join(dirname(indexPath), record.name), stat = exactEntry(main);
  if (stat && (!stat.isFile() || !sameId(stat, record))) { dropResetAside(indexPath); return "none"; }
  for (const [suffix, id] of Object.entries(record.members ?? {})) {
    const member = `${main}${suffix}`, memberStat = exactEntry(member);
    if (memberStat?.isFile() && sameId(memberStat, id)) unlinkSync(member);
  }
  if (stat) unlinkSync(main);
  syncDirectory(dirname(indexPath));
  dropResetAside(indexPath);
  return "removed";
}
