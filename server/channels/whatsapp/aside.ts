// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Messages that wait in an ingress journal without proof that the bound number received them, or that a new link would
// remove. They are kept in a file of their own that no version of Murage runs from; its name starts with the connection
// id, so Unlink deletes it with the rest (wipe.ts). Settings says for a while that they can be sent again.
import { constants as fs, closeSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { writeSync } from "../../counted-fs.ts";
import { foldJournal, journalLine, parseJournal, type JournalRow } from "./core/journal.ts";

/** As long as the service would still have accepted such a message (service.ts ADMISSION_WINDOW_MS). */
const TOLD_FOR_MS = 7 * 86_400_000;
export const journalFile = (bridgeDir: string, connectionId: string): string => join(bridgeDir, "ingress", `${connectionId}.ndjson`);
export const asideFile = (bridgeDir: string, connectionId: string): string => join(bridgeDir, "ingress", `${connectionId}.aside.ndjson`);

/** Nothing may join on to half a line, and a write that is tried again leaves no pile of copies. */
function takeBack(fd: number, size: number, file?: string): void {
  try { ftruncateSync(fd, size); }
  // Windows does not shorten a file through a descriptor opened for appending: there it is done by name.
  catch { if (file) try { truncateSync(file, size); } catch { /* a reader skips a torn line */ } }
}

/** Appends all of `data`: one write may take only a part of it. Returns the length; when the disk refuses, takes the part back and throws.
 * `file` is the name of a file opened for appending. */
export function writeWhole(fd: number, data: string | Uint8Array, file?: string): number {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  const start = fstatSync(fd).size;
  try {
    for (let at = 0; at < bytes.length;) {
      const n = writeSync(fd, bytes, at, bytes.length - at);
      if (n <= 0) throw new Error("The disk took no more bytes");
      at += n;
    }
  } catch (error) { takeBack(fd, start, file); throw error; }
  return bytes.length;
}

/** On disk and read back when this returns; the caller removes the rows from the journal only afterwards. */
export function keepAside(file: string, rows: readonly JournalRow[]): void {
  if (!rows.length) return;
  const fd = openSync(file, fs.O_RDWR | fs.O_APPEND | fs.O_CREAT | (fs.O_NOFOLLOW ?? 0), 0o600);
  // A new line first, in case a crash or a full disk cut the last write short.
  try {
    const start = fstatSync(fd).size, text = (start ? "\n" : "") + rows.map(journalLine).join("");
    try {
      const kept = Buffer.alloc(writeWhole(fd, text, file));
      fsyncSync(fd);
      for (let at = 0, n = 1; n > 0 && at < kept.length; at += n) n = readSync(fd, kept, at, kept.length - at, start + at);
      if (!kept.equals(Buffer.from(text))) throw new Error("WhatsApp messages could not be kept aside");
    } catch (error) { takeBack(fd, start, file); throw error; }
  } finally { closeSync(fd); }
}

/** Before a new link removes the journal: what still waits in it is kept. A journal that is not a plain file holds nothing of ours. */
export function keepWaiting(bridgeDir: string, connectionId: string): void {
  const file = journalFile(bridgeDir, connectionId);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return;
  keepAside(asideFile(bridgeDir, connectionId), foldJournal(parseJournal(readFileSync(file, "utf8")).rows).filter(row => !row.done));
}

export function hasRecentAside(bridgeDir: string, connectionId: string, nowMs: number): boolean {
  const stat = lstatSync(asideFile(bridgeDir, connectionId), { throwIfNoEntry: false });
  return !!stat?.isFile() && nowMs - stat.mtimeMs < TOLD_FOR_MS;
}
