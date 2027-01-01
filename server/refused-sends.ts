// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owner sends the server answered "not sent" while messages.db could not take that refusal (a full disk, or a lock another program held). Their
// queue ids are kept here until the database has the refusal, and only then let go, so nothing but the owner's Send again of the chip runs them.
// The next start holds each as a chip instead of running it (send-store.ts recover).
// The file is written full size on a normal start, when there is room, and its slots are overwritten in place: a refusal needs no new disk space.
// It lies beside the data dir, like the low-disk reserve, so backups do not carry it. It holds random ids only, never words. A build that does not
// know it (1.0.26) leaves it alone, so a step back to one holds the chips first (settleRefusedSendsForStepBack).
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isLowDisk } from "./db-busy.ts";
import { reservePath } from "./read-only-start.ts";

const SLOT_BYTES = 64;
const SLOTS = 1024;
// Keep the card id verbatim and pack the random suffix. Older readers see one opaque, valid id.
const PACKED_ANSWER = /^a1-([\w-]{36})-([\w-]{21}[AQgw])$/;
function slotId(id: string): string {
  const answer = /^answer-([\w-]{36})-([a-f0-9]{32})$/.exec(id);
  if (answer) return `a1-${answer[1]}-${Buffer.from(answer[2]!, "hex").toString("base64url")}`;
  if (!/^[\w-]+$/.test(id) || id.length >= SLOT_BYTES || PACKED_ANSWER.test(id)) throw new Error("invalid or oversized refused send id");
  return id;
}

const EMPTY = " ".repeat(SLOT_BYTES - 1) + "\n";
let file: string | undefined, reserve: string | undefined;
const slots = new Map<string, number>();
/** Refused in this run, but no write of the file succeeded: known until Murage closes, not after. */
const unwritten = new Set<string>();
let readable = true;

export function refusedSendsPath(dataDir: string): string { return join(dirname(dataDir), `.${basename(dataDir)}-refused-sends`); }

/** Normal start only: read what the last run left and make sure the file is there. Never fails the start. False: something is there that
 * cannot be read, so which unanswered sends were refused is not known (send-store.ts recover then runs none of them on a guess). */
export function openRefusedSends(dataDir: string): boolean {
  file = refusedSendsPath(dataDir); reserve = reservePath(dataDir);
  slots.clear(); unwritten.clear();
  readable = true;
  try {
    if (!existsSync(file)) { create(file); return true; }
    readFileSync(file, "utf8").split("\n").forEach((line, slot) => {
      const id = line.trim();
      const packed = PACKED_ANSWER.exec(id);
      if (packed) slots.set(`answer-${packed[1]}-${Buffer.from(packed[2]!, "base64url").toString("hex")}`, slot);
      else if (/^[\w-]{1,63}$/.test(id)) slots.set(id, slot);
      else if (id) readable = false;
    });
  } catch (error) { if (existsSync(file)) readable = false; console.warn(`[sends] the refused-sends file is not available: ${(error as Error)?.message ?? error}`); }
  return readable;
}
/** A step back, before an older release that does not know this file opens the data: `hold` puts the chips in the database. It throws, with the
 * file as it was, when the file cannot be read (which messages were refused is not known then) or when `hold` throws. */
export function settleRefusedSendsForStepBack(dataDir: string, hold: (ids: string[]) => void): void {
  const noted = existsSync(refusedSendsPath(dataDir)); // no file: nothing was ever noted
  if (noted && !openRefusedSends(dataDir)) throw new Error("the refused-sends file cannot be read");
  const ids = noted ? refusedSends().ids : [];
  hold(ids);
  for (const id of ids) clearRefusedSend(id);
}
/** A full disk can take only part of a write without an error. */
function writeAll(fd: number, text: string, at: number): void {
  if (writeSync(fd, text, at) !== text.length) throw new Error("only part of it was written");
}
function create(path: string): void {
  const fd = openSync(path, "wx", 0o600);
  let whole = false;
  try { writeAll(fd, EMPTY.repeat(SLOTS), 0); fsyncSync(fd); whole = true; }
  // a file only partly made would read as a list that cannot be read, and hold sends nobody was told about: the next start makes it again
  finally { closeSync(fd); if (!whole) rmSync(path, { force: true }); }
}
function writeSlot(slot: number, text: string): void {
  if (!existsSync(file!)) create(file!);
  const fd = openSync(file!, "r+");
  try { writeAll(fd, text.padEnd(SLOT_BYTES - 1) + "\n", slot * SLOT_BYTES); fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** The owner is about to read that this send did not go out, and the database could not record it. On disk before the answer leaves.
 * False: it is known in this run only, so the answer must not say "not sent". */
export function noteRefusedSend(queueId: string): boolean {
  if (slots.has(queueId)) return true;
  unwritten.add(queueId);
  if (!file) return false;
  const used = new Set(slots.values());
  let slot = 0;
  while (used.has(slot)) slot++;
  try {
    const id = slotId(queueId);
    try { writeSlot(slot, id); }
    catch (error) {
      // a copy-on-write volume can need a block even here: Murage's own filler gives it (the next normal start writes the filler again)
      if (!isLowDisk(error)) throw error;
      unlinkSync(reserve!);
      writeSlot(slot, id);
    }
    slots.set(queueId, slot); unwritten.delete(queueId);
    return true;
  } catch (error) { console.error(`[sends] a refused send could not be noted: ${(error as Error)?.message ?? error}`); return false; }
}
/** The owner was answered that this send did not go out, and the database does not have that yet: nothing may run it. */
export function refusalNoted(queueId: string): boolean { return slots.has(queueId) || unwritten.has(queueId); }
/** A note for approved work a Stop held (index.ts readyWorkKey). It ends once the roster has the hold, not with the sends. */
export function isReadyWorkNote(id: string): boolean { return id.startsWith("held-"); }
/** The start has held every send the unreadable file could have named: a new one takes its place, with the notes still owed. */
export function renewRefusedSends(): void {
  if (readable || !file) return;
  const owed = [...slots.keys()].filter(isReadyWorkNote);
  try { rmSync(file, { force: true }); create(file); slots.clear(); readable = true; owed.forEach(noteRefusedSend); }
  catch (error) { console.warn(`[sends] the refused-sends file could not be renewed: ${(error as Error)?.message ?? error}`); }
}
/** The queue ids still noted, and whether that is all of them (openRefusedSends). */
export function refusedSends(): { ids: string[]; complete: boolean } { return { ids: [...slots.keys()], complete: readable }; }
/** Only once the database has the outcome. */
export function clearRefusedSend(queueId: string): void {
  unwritten.delete(queueId);
  const slot = slots.get(queueId);
  if (slot === undefined) return;
  slots.delete(queueId);
  try { writeSlot(slot, ""); } catch (error) { console.error(`[sends] a refused send's note could not be cleared: ${(error as Error)?.message ?? error}`); }
}
