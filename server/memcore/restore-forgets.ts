// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE CORE'S FORGETS ACROSS A RESTORE AND AN UNDO (rv-restoreforget1-opus note 3). A restore carries the forgets of messages.db (memory/restore.ts
// mergeDestinationMemoryDeletions), but the memory core keeps its own: the notes a forget took out of memcore.db (memory/forget-one.ts
// forgetInCore, the door's forget by id) and the words forget's phrase list and call rows (forgotten_phrases, forget_owed in messages.db).
// Without this file a restore of a backup whose memcore.db still holds X brings X back, and so does an Undo after X was forgotten in the
// restored copy. carryCoreForgets(from, to) takes what `from` (the folder left behind) forgot into `to` (the folder that becomes live), before
// anything moves; it throws when it cannot, and its caller then moves nothing (fail closed).
// Owners: this file and its three call sites (installation-restore.ts restore and Undo, memory/restore.ts mergeOriginalMemoryDeletions) = lane
// cl-memcorerestore1 (MC63); the forget side that writes the ids and marks it reads (memcore/index.ts forget, memory/forgotten-phrases.ts) =
// q1025-memcore / q1025-memraw-forget; the Undo of a restore into a separate installation (electron/main.mjs) = cl-restoreforget1 r2; its
// core carry (electron/main.mjs) = cl-restorecombo1.
// The carried phrase's cut (resetcarry3 Q1-B) and carryHiddenLines (Q1-C; DESIGN-resetcarry.md section 2 steps 3-4) = cl-port-memcorerestore1
// (MC63). The window work both hand to chat-windows.ts (hideChatLinesOffline, forgetNoteSourcesOffline: offline, no host read, as that
// design places it; a window holding a hidden line is cut again from its other lines, not only dropped) = cl-desktoprestore-src1 (MC63).
// Offline: no runtime configuration, server database or Store imports (door.ts opens the live server's files and is not imported here).
import { forgetInOwnerSends } from "../send-store.ts";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { InstallationSnapshotError } from "../installation-snapshot-error.ts";
import { openSqlite, type DatabaseSync } from "../sqlite-open.ts";
import { CORE_ID_TOMBSTONE, CORE_ID_TOMBSTONE_SQL, FORGET_CORE_IDS, FORGET_MARKS, FORGET_OWED, forgetRows, holdsDigest, maskDigests, putCoreId, putMark, putOwed, putPhrase } from "../memory/forgotten-phrases.ts";
import { RECORD_TOMBSTONE_AFFECTED, RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL } from "../memory/revocation.ts";
import { withSecureDelete } from "../secure-delete.ts";
import { BUMP_EPOCH_SQL } from "./note-store.ts";
import { MemoryIndex } from "./index.ts";
import { forgetNoteSourcesOffline, hideChatLinesOffline } from "./chat-windows.ts";
import { createHash } from "node:crypto";
import { chunksFor } from "../memory/chunks.ts";
import { forgottenLineKeys, phraseLineKey, selectedNotebookKeys, WHOLE_RECORD_TOMB } from "../memory/line-keys.ts";
import { carryFluxForgets } from "../flux-forget-carry.ts";
import { newForgetStamp } from "../memory/forget-stamp.ts";

/** door.ts MEMCORE_FILE. */
const CORE = "memcore.db";
type Row = { bot: string; digest: string; units: number };
type Phrase = Row & { mark: string | null };
/** A core note brought over from a 1.0.24 record: legacy-v14.ts bringOverLegacyV14 `record` = legacy:<id>:<version>. */
const LEGACY_RECORD = /^legacy:(.+):(\d+)$/;
/** A carry that cannot finish. `supportNeeded`: trying again cannot help (a damaged file), so the refusal says support is needed (MC63 n1). */
export class CoreForgetsCarryError extends Error {
  readonly supportNeeded: boolean;
  constructor(message: string, supportNeeded = false) { super(`MEMCORE_FORGET_CARRY_FAILED: ${message}`); this.name = "CoreForgetsCarryError"; this.supportNeeded = supportNeeded; }
}
const fail = (message: string, supportNeeded = false): never => { throw new CoreForgetsCarryError(message, supportNeeded); };
/** MC63 ruling (b): a refusal because the memory core's forgets could not be read or carried says plainly what to do. Another open Murage
 *  window holding the file is the usual cause; a file that stays unreadable needs support, never a restore that would bring a forgotten note back. */
export const CORE_FORGETS_ADVICE = "Close any other Murage windows and try again. If this keeps happening, contact support.";
/** MC63 n1: a carry that a retry cannot fix (the older 1.0.24 memory of the folder becoming live has no list of forgotten memories, a damaged
 *  file) says plainly that support is needed, never to try again. MC63 n2: the damaged file is the backup's on a restore, this installation's
 *  own on an Undo (the folder it goes back to). */
export const CORE_FORGETS_SUPPORT_ADVICE = "This installation's older memory file is damaged, so Murage cannot keep a forgotten memory forgotten in it. Contact support to fix this file.";
export const CORE_FORGETS_BACKUP_SUPPORT_ADVICE = "The backup's older memory file is damaged, so Murage cannot keep a forgotten memory forgotten in it. Contact support to fix this file.";
export function coreForgetsRefusal(cause: unknown, direction: "restore" | "undo" = "undo") {
  if (cause instanceof CoreForgetsCarryError && cause.supportNeeded) {
    const advice = direction === "restore" ? CORE_FORGETS_BACKUP_SUPPORT_ADVICE : CORE_FORGETS_SUPPORT_ADVICE;
    return new InstallationSnapshotError("RESTORE_CORE_FORGETS_SUPPORT", { path: "messages.db", cause, advice });
  }
  const code = direction === "restore" ? "RESTORE_PREPARATION_FAILED" : "RESTORE_ROLLBACK_FAILED";
  return new InstallationSnapshotError(code, { path: CORE, cause, advice: CORE_FORGETS_ADVICE });
}
/** A 1.0.24 record tombstone (memory_tombstones, target_type 'record'): `revision` null = every version. A forgotten core id kept there by a
 *  downgrade (CORE_ID_TOMBSTONE) is not one. */
type Tomb = { id: string; revision: number | null };
const readTombs = (db: DatabaseSync): Tomb[] => has(db, "memory_tombstones")
  ? (db.prepare(`SELECT target_id AS id,revision FROM memory_tombstones WHERE target_type='record' AND reason<>'${CORE_ID_TOMBSTONE}' AND ${WHOLE_RECORD_TOMB}`).all() as Array<{ id: string; revision: number | null }>).map(row => ({ id: String(row.id), revision: row.revision === null ? null : Number(row.revision) }))
  : [];
const has = (db: DatabaseSync, table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));

/** A database of a stopped installation: absent (null), or one plain file (anything else refuses, as the messages.db merge does). */
function plainFile(dir: string, name: string, skipped?: Set<string>): string | null {
  const path = join(dir, name);
  if (!existsSync(path)) { skipped?.add(path); return null; }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail(`${name} is not a plain file`);
  return path;
}
/** A core file whose check does not pass is never opened by MemoryIndex here (its constructor would set the damaged file aside as a copy). */
function checkedCore(path: string): DatabaseSync {
  const db = openSqlite(path, { timeout: 1000 });
  try { if (String((db.prepare("PRAGMA quick_check").get() as { quick_check?: unknown } | undefined)?.quick_check) !== "ok") fail(`${CORE} does not pass its check`); }
  catch (error) { db.close(); throw error; }
  return db;
}

/** What `dir` forgot through the core: its phrase list (with each phrase's mark), its unfinished call rows, the ids its core forgets took out
 *  (`words`: those a forget of words took out, index.ts forget), and the note ids its core file still holds. A hidden chat line id (kind
 *  line) is carryHiddenLines's. Any read that fails throws (fail closed). */
function readForgets(dir: string, skipped?: Set<string>) {
  const out = { selected: new Set<string>(), phrases: [] as Phrase[], owed: [] as Row[], notes: [] as string[], records: [] as string[], live: new Map<string, number>(), tombs: [] as Tomb[], words: new Set<string>(), cuts: new Map<string, number>() };
  const put = (row: { kind: string; id: string }) => { if (row.kind !== "line" && row.kind !== "notebook") (row.kind === "record" ? out.records : out.notes).push(String(row.id)); };
  const messages = plainFile(dir, "messages.db", skipped);
  if (messages) {
    const db = openSqlite(messages, { readOnly: true, timeout: 1000 });
    try {
      // (H100) every Forget store is read through its plain row source (forgotten-phrases.ts forgetRows): rows of transcript_index_state, and an
      // earlier 1.0.26 build's table where that file still holds one
      // each phrase's last cut there (created_at, the core's last note seq at its forget): its own start pass deletes only notes at or below it
      for (const row of db.prepare(`SELECT bot_id,digest,created_at FROM ${forgetRows(db, "forgotten_phrases")}`).all() as Array<{ bot_id: string; digest: string; created_at: number }>) out.cuts.set(`${row.bot_id}\n${row.digest}`, Number(row.created_at));
      out.phrases = (db.prepare(`SELECT p.bot_id AS bot,p.digest AS digest,p.units AS units,m.mark AS mark FROM ${forgetRows(db, "forgotten_phrases")} p LEFT JOIN ${forgetRows(db, FORGET_MARKS)} m ON m.bot_id=p.bot_id AND m.digest=p.digest`).all() as Phrase[])
        .map(row => ({ bot: String(row.bot), digest: String(row.digest), units: Number(row.units), mark: row.mark === null ? null : String(row.mark) }));
      // the log row ('' bot) owes a log scrub of that folder only
      out.owed = (db.prepare(`SELECT bot_id AS bot,digest,units FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id<>''`).all() as Row[]).map(row => ({ bot: String(row.bot), digest: String(row.digest), units: Number(row.units) }));
      // the ids a carry kept here while this folder had no core file (its next core copies them, but a folder never started since has only these)
      for (const row of db.prepare(`SELECT kind,id FROM ${forgetRows(db, FORGET_CORE_IDS)}`).all() as Array<{ kind: string; id: string }>) put(row);
      // the same ids after a downgrade dropped that table: it kept them as tombstones, which every older build keeps (MC63 n2)
      if (has(db, "memory_tombstones")) for (const row of db.prepare(CORE_ID_TOMBSTONE_SQL).all() as Array<{ kind: string; id: string }>) put(row);
      out.tombs = readTombs(db);
      if (has(db, "memory_tombstones")) out.selected = selectedNotebookKeys(db);
    } finally { db.close(); }
  }
  const core = plainFile(dir, CORE, skipped);
  if (core) {
    const db = checkedCore(core);
    try {
      if (has(db, "forgotten_ids")) for (const row of db.prepare("SELECT kind,id FROM forgotten_ids").all() as Array<{ kind: string; id: string }>) put(row);
      if (has(db, "forgotten_word_ids")) for (const row of db.prepare("SELECT id FROM forgotten_word_ids").all() as Array<{ id: string }>) out.words.add(String(row.id));
      if (has(db, "notes")) for (const row of db.prepare("SELECT id,seq FROM notes").all() as Array<{ id: string; seq: number }>) out.live.set(String(row.id), Number(row.seq));
    } finally { db.close(); }
  }
  out.notes = [...new Set(out.notes)]; out.records = [...new Set(out.records)];
  return out;
}

/**
 * resetcarry3 Q1-C: the chat lines `from` hid for good ("Forget these too", chat-windows.ts chatWindowsLinesForgotten, and the lines of a note
 * forgotten by id, win_hidden: message ids only, no words) are hidden in `to`'s core file too (INSERT OR IGNORE, as the live forget writes
 * them), and every window of `to` holding one is cut again without it (secure delete, one transaction). The ids are also kept in `to`'s
 * messages.db (forgotten_core_ids, kind line), and read from there and from `from`'s: a folder with no core file (a new core never indexes a
 * line said before it was made, chat-windows.ts win_since) still holds them for the next restore, so a chain of restores through such a
 * folder never brings a hidden line back (Astra desktoprestore-src1 2). Answers how many ids `to`'s core did not hold yet; throws (nothing
 * moved by the caller) when a file cannot be read or written. `claimTarget` (the separate-install Undo, electron/main.mjs) takes `to`'s
 * lease before the first write there.
 */
export function carryHiddenLines(from: string, to: string, claimTarget?: () => void, skipped?: Set<string>): number {
  const hidden = hiddenLinesOf(from, skipped);
  // the Undo of a separate installation claims the original only when a line moves (Astra r135): one it hides already is left unclaimed
  if (hidden.size && claimTarget) {
    if (readsTrue(() => hidesEveryLine(to, hidden))) return 0;
    claimTarget();
  }
  keepHiddenLines(to, hidden);
  const target = hidden.size ? plainFile(to, CORE) : null;
  if (!target) return 0;
  const db = checkedCore(target);
  let added = 0;
  try {
    db.exec("PRAGMA synchronous=FULL");
    withSecureDelete(db, () => {
      beginWrite(db, "carry_hidden_core_lines");
      try {
        const lines = plainFile(to, "messages.db");
        const read = lines ? openSqlite(lines, { timeout: 1000, readOnly: true }) : null;
        try { added = hideChatLinesOffline(db, read, hidden); } finally { read?.close(); }
        endWrite(db, "carry_hidden_core_lines");
      } catch (error) { try { undoWrite(db, "carry_hidden_core_lines"); } catch { /* the error below is the one that counts */ } throw error; }
    });
  } finally { db.close(); }
  return added;
}
/** The chat line ids `dir` hid for good: its core's win_hidden, and those its messages.db keeps (forgotten_core_ids kind line, or their
 *  tombstones after a downgrade). */
export function hiddenLinesOf(dir: string, skipped?: Set<string>): Set<string> {
  const ids = new Set<string>();
  const messages = plainFile(dir, "messages.db", skipped);
  if (messages) {
    const db = openSqlite(messages, { timeout: 1000 });
    try {
      for (const row of db.prepare(`SELECT id FROM ${forgetRows(db, FORGET_CORE_IDS)} WHERE kind='line'`).all() as Array<{ id: string }>) ids.add(String(row.id));
      if (has(db, "memory_tombstones")) for (const row of db.prepare(CORE_ID_TOMBSTONE_SQL).all() as Array<{ kind: string; id: string }>) if (row.kind === "line") ids.add(String(row.id));
    } finally { db.close(); }
  }
  const core = plainFile(dir, CORE, skipped);
  if (core) {
    const db = checkedCore(core);
    try { if (has(db, "win_hidden")) for (const row of db.prepare("SELECT id FROM win_hidden").all() as Array<{ id: string }>) ids.add(String(row.id)); }
    finally { db.close(); }
  }
  return ids;
}
/** Read only: `dir` already hides every line of `ids`, so carryHiddenLines would change nothing there that counts. With a core file: its
 *  win_hidden holds each one and no window holds one (the ids stay in the core only, as the original's own Forget left them); with none:
 *  its messages.db keeps each one (forgotten_core_ids, kind line), or it has no messages.db to write. */
function hidesEveryLine(dir: string, ids: ReadonlySet<string>): boolean {
  const list = JSON.stringify([...ids]);
  const core = plainFile(dir, CORE);
  if (core) {
    const db = checkedCore(core);
    try {
      if (!has(db, "win_hidden") || Number((db.prepare("SELECT count(*) AS n FROM win_hidden WHERE id IN (SELECT value FROM json_each(?))").get(list) as { n: number }).n) !== ids.size) return false;
      return !(has(db, "win") && db.prepare("SELECT 1 FROM win, json_each(win.ids) AS held WHERE held.value IN (SELECT value FROM json_each(?)) LIMIT 1").get(list));
    } finally { db.close(); }
  }
  const messages = plainFile(dir, "messages.db");
  if (!messages) return true;
  const db = openSqlite(messages, { readOnly: true, timeout: 1000 });
  try { return Number((db.prepare(`SELECT count(DISTINCT id) AS n FROM ${forgetRows(db, FORGET_CORE_IDS)} WHERE kind='line' AND id IN (SELECT value FROM json_each(?))`).get(list) as { n: number }).n) === ids.size; }
  finally { db.close(); }
}
/** `ids` kept as hidden chat lines in `dir`'s messages.db (one transaction; a folder with no messages.db has no chat to hide them in). */
function keepHiddenLines(dir: string, ids: ReadonlySet<string>): void {
  const path = ids.size ? plainFile(dir, "messages.db") : null;
  if (!path) return;
  const db = openSqlite(path, { timeout: 1000 });
  try {
    db.exec("PRAGMA synchronous=FULL");
    beginWrite(db, "keep_hidden_core_lines");
    try {
      for (const id of ids) putCoreId(db, "line", id);
      endWrite(db, "keep_hidden_core_lines");
    } catch (error) { try { undoWrite(db, "keep_hidden_core_lines"); } catch { /* the error below is the one that counts */ } throw error; }
  } finally { db.close(); }
}

/** The 1.0.24 record ids under the core record ids a core forget took out (legacy:<id>:<version>). */
const legacyRecordIds = (records: Iterable<string>) => [...new Set([...records].map(id => LEGACY_RECORD.exec(id)?.[1]).filter((id): id is string => id !== undefined))];
/** Inside the caller's transaction on a messages.db (secure delete on): every 1.0.24 record under `forgottenRecords` (core record ids a core
 *  forget took out) gets a record tombstone and is ended and emptied with its derived records, as a restore applies a record tombstone (step 2
 *  below; the owner email restore's staged copy too, email/restore-carry.ts). Answers the record rows ended; throws when one stays live, or
 *  when the file keeps 1.0.24 records and no tombstone ledger (fail closed). */
export function endForgottenLegacyRecords(db: DatabaseSync, forgottenRecords: Iterable<string>): number {
  const legacy = legacyRecordIds(forgottenRecords);
  let records = 0;
  // a folder with 1.0.24 records and no place to mark one forgotten is refused (fail closed); one with neither has nothing to bring over
  if (legacy.length && has(db, "memory_records")) {
    if (!has(db, "memory_tombstones") || !has(db, "memory_meta")) fail("the installation becoming live keeps 1.0.24 memory with no tombstone ledger", true);
    // revision NULL never conflicts with UNIQUE(target_type,target_id,revision): a carry run again (a retried Undo) adds no second row
    const tombstone = db.prepare("INSERT OR IGNORE INTO memory_tombstones SELECT lower(hex(randomblob(16))),'record',?1,NULL,NULL,coalesce((SELECT deletion_epoch FROM memory_meta WHERE id=1),0),'owner-forget',?2 WHERE NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?1 AND revision IS NULL)");
    const ended = db.prepare(`${RECORD_TOMBSTONE_AFFECTED} UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE (id,version) IN (SELECT id,version FROM affected)`);
    const receipts = has(db, "memory_projection_receipts") ? db.prepare(`${RECORD_TOMBSTONE_AFFECTED} UPDATE memory_projection_receipts SET lexical_status='delete-pending',embedding_status='delete-pending' WHERE lexical_status!='deleted' AND (record_id,record_version) IN (SELECT id,version FROM affected)`) : null;
    const revoked = has(db, "memory_disclosures") ? db.prepare(`${RECORD_TOMBSTONE_AFFECTED} ${RECORD_TOMBSTONE_REVOCATION_SCAN_TAIL}`) : null;
    for (const id of legacy) { tombstone.run(id, Date.now()); records += Number(ended.run(id).changes); receipts?.run(id); revoked?.run(id); }
    if (db.prepare(`SELECT 1 FROM memory_records WHERE id IN (SELECT value FROM json_each(?)) AND (state!='deleted' OR text!='')`).get(JSON.stringify(legacy))) fail("a forgotten 1.0.24 record is still live");
  }
  return records;
}
/** The note and record ids `dir`'s core forgets took out (its core file's forgotten_ids, and those a carry kept in its messages.db), read as
 *  carryCoreForgets reads them; any read that fails throws. */
export function coreForgottenIds(dir: string): { notes: string[]; records: string[] } {
  const { notes, records } = readForgets(dir);
  return { notes, records };
}

const stampingClaims = new WeakSet<() => void>();
/** H211 (b2) S4 for the Undo of a separate installation: `to` (the original) is not this start's folder and is claimed only for a write it
 *  needs (electron/main.mjs carryUndoneSelectionForgets). The claim this answers takes `to`'s lease and, the first time, writes a fresh
 *  Forget stamp on `to`'s messages.db before the write it was claimed for: a Forget carried into `to` always comes with a new stamp, and an
 *  original the Undo writes nothing into keeps its bytes, its stamp included (board :40543). Wrapping a claim it answered returns it as is. */
export function claimWithForgetStamp(to: string, claimTarget: () => void): () => void {
  if (stampingClaims.has(claimTarget)) return claimTarget;
  let stamped = false;
  const claim = () => {
    claimTarget();
    if (stamped) return;
    const stampAt = plainFile(to, "messages.db");
    if (stampAt) { const db = openSqlite(stampAt, { timeout: 1000 }); try { newForgetStamp(db); } finally { db.close(); } }
    stamped = true;
  };
  stampingClaims.add(claim);
  return claim;
}

/**
 * Carry the core's forgets of `from` into `to`, both stopped and held by their caller's leases. Before anything moves (and after
 * carryHiddenLines above):
 * 1. `to`'s core file (when it has one) loses, in MemoryIndex.forget's own transaction (secure delete, the log emptied, `left` 0): every note and
 *    record id `from`'s core forgets took out, and every note (and waiting save) holding a phrase `from` forgot and `to` has not forgotten by the
 *    same forget (its mark) or whose call row `from` still owes: that bot's notes, the workspace notes too (fail closed: a phrase list does not
 *    say a forget's reach). A note `from` still holds by its own id stays unless its phrase is still owed there: `from`'s forget did not reach it.
 *    So does every note resting on a 1.0.24 record either folder tombstoned (legacy:<id>:<v>; MC63 n1: a core restored from a backup taken
 *    before the forget). The ids `from` forgot include those a carry kept in its messages.db while it had no core file (forgotten_core_ids).
 * 2. then, ONE transaction of `to`'s messages.db (secure delete): every 1.0.24 record a core forget of `from` took out (its notes rested on
 *    legacy:<id>:<v>) gets a record tombstone there and is ended and emptied with its derived records, as a restore applies a record
 *    tombstone (memory/restore.ts applyRecordTombstone): the bring-over reads only live untombstoned records (legacy-v14.ts
 *    LEGACY_V14_LIVE_SQL), so a folder with no core file (a backup from before the upgrade) never brings the forgotten note back (MC63
 *    ruling (a)), and the tombstone travels on with any later restore (memory/restore.ts mergeDestinationMemoryDeletions). Then
 *    those phrases join its list (cut: the highest seq step 1 took out holding the phrase, 0 if none, and always below a note holding it
 *    that step 1 kept because `from` still holds it, so the start's owed pass never deletes a note saved again after the forget;
 *    resetcarry3 Q1-B), with `from`'s mark, and their call rows (and `from`'s unfinished ones) are owed, so `to`'s next start finishes the
 *    rest of each forget (the notebook copies and files, the chat windows, the notes a bring-over makes from an older copy, re-upgrade.ts
 *    resetForgetCuts) before any turn; its bots wait until it does. Every forgotten note and record id is kept in its
 *    forgotten_core_ids (MC63 n1): with no core file there, that table is the only place they live until its next core's bring-over copies
 *    them; with no messages.db either, the carry refuses. A carry run again adds no second tombstone (NOT EXISTS). The marks and ids are
 *    written in the same transaction: a carry cut off before its COMMIT runs again whole.
 * Answers what it carried; throws (nothing moved by the caller) when a file cannot be read or written, or a note could not be taken out.
 */
export function carryCoreForgets(from: string, to: string, claimTarget?: () => void, skipped?: Set<string>): { phrases: number; owed: number; notes: number; records: number; flux: number } {
  // H211 (b2) S4: a folder that becomes live never shows an old Forget stamp again: a fresh one on `to`'s messages.db, first, before any early
  // return (memory/forget-stamp.ts); with no messages.db there the first read makes one
  // The Undo of a separate installation (claimTarget) gets it with its first claim instead, before the first write (claimWithForgetStamp)
  if (claimTarget) claimTarget = claimWithForgetStamp(to, claimTarget);
  else {
    const stampAt = plainFile(to, "messages.db");
    if (stampAt) { const db = openSqlite(stampAt, { timeout: 1000 }); try { newForgetStamp(db); } finally { db.close(); } }
  }
  const core = carryCoreOwnForgets(from, to, claimTarget, skipped);
  // the Flux Memory forgets `from` owes or marked (flux-forget-carry.ts; MC63 restore carry item 1): with the memory core off too, every path
  // that carries the core's forgets carries them, before anything moves
  return { ...core, flux: carryFluxForgets(from, to, claimTarget) };
}
/** A read-only check of the original that fails (a file it cannot read, a core that fails its check) answers false: the claim and the carry
 *  run as before, and the carry's own read refuses (fail closed). */
const readsTrue = (check: () => boolean) => { try { return check(); } catch { return false; } };
/** Read only: `to`'s core file (`corePath`) already applied every note and record id `source`'s core forgets took out, as step 1 below writes
 *  them (forgotten_ids, forgotten_word_ids), and holds no note, waiting save or entry under one. No core file there, or a 1.0.24 record id
 *  (step 2 tombstones it in messages.db): not applied (fail closed). Step 2 also keeps the ids in messages.db; an original whose own Forget
 *  applied them keeps them in its core only, as it did before the copy was made. */
function appliesEveryId(corePath: string | null, source: ReturnType<typeof readForgets>): boolean {
  const named = source.notes.length || source.records.length || source.words.size;
  if (!named) return true;
  if (!corePath || legacyRecordIds(source.records).length) return false;
  const db = checkedCore(corePath);
  try {
    if (!has(db, "forgotten_ids") || !has(db, "forgotten_word_ids") || !has(db, "notes") || !has(db, "held")) return false;
    const kept = db.prepare("SELECT 1 FROM forgotten_ids WHERE kind=? AND id=?"), word = db.prepare("SELECT 1 FROM forgotten_word_ids WHERE id=?");
    if (source.notes.some(id => !kept.get("note", id)) || source.records.some(id => !kept.get("record", id)) || [...source.words].some(id => !word.get(id))) return false;
    const notes = JSON.stringify(source.notes), records = JSON.stringify(source.records);
    if (db.prepare("SELECT 1 FROM notes WHERE id IN (SELECT value FROM json_each(?1)) OR record IN (SELECT value FROM json_each(?2)) LIMIT 1").get(notes, records)) return false;
    if (db.prepare("SELECT 1 FROM held WHERE record IN (SELECT value FROM json_each(?)) LIMIT 1").get(records)) return false;
    return !(has(db, "entries") && db.prepare("SELECT 1 FROM entries WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1").get(records));
  } finally { db.close(); }
}
/** Restore and Undo still have the original bytes here, before either notebook sweep. */
export function cutSelectedCopies(dir: string, legacy: DatabaseSync, keys: ReadonlySet<string>, notebooks: (visit: (text: string) => void) => void) {
  const path = plainFile(dir, CORE);
  if (!path) return;
  const core = checkedCore(path);
  const changes = new Map<string, { bot: string; text: string }>();
  try {
    if (!has(core, "notes")) return;
    // Corrections have a new version and no evidence of their own. Never inherit a position through an edit.
    const origins = new Map<string, string>();
    const link = (row: Record<string, unknown>) => origins.set(`legacy:${row.record_id}:${row.record_version}`, `${row.source_id}:${row.source_revision}`);
    for (const row of legacy.prepare(`WITH RECURSIVE copies(record_id,record_version,source_id,source_revision) AS (
      SELECT record_id,record_version,source_id,source_revision FROM memory_evidence WHERE source_id LIKE 'legacy:%'
      UNION SELECT d.child_id,1,c.source_id,c.source_revision FROM copies c JOIN memory_derivations d
        ON d.parent_id=c.record_id AND d.parent_version=c.record_version WHERE d.child_version=1
    ) SELECT * FROM copies`).iterate()) link(row);
    if (has(core, "legacy_forget_keys")) for (const row of core.prepare("SELECT * FROM legacy_forget_keys WHERE source_id LIKE 'legacy:%'").iterate()) link(row);
    if (has(core, "legacy_forget_reach")) for (const row of core.prepare("SELECT * FROM legacy_forget_reach WHERE source_id LIKE 'legacy:%' AND record_version=1").iterate()) link(row);

    const files = new Map<string, string[]>();
    const cuts = new Map<string, Map<string, string | null>>();
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    function source(id: string, text: string) {
      const blank = text.split("\n").map(line => keys.has(phraseLineKey(line)) ? " ".repeat(Buffer.byteLength(line)) : line).join("\n");
      if (blank === text) return;
      const bytes = Buffer.from(blank), parts = new Map<string, string | null>();
      for (const [i, part] of chunksFor(text).entries()) {
        const next = bytes.subarray(part.startByte, part.endByte).toString();
        parts.set(i + ":" + part.text, next);
        // A promoted copy has no position. All identical pieces must agree.
        const copy = ":" + part.text;
        parts.set(copy, parts.has(copy) && parts.get(copy) !== next ? null : next);
      }
      cuts.set(id, parts);
    }
    for (const row of legacy.prepare("SELECT source_id,revision,content_hash,payload FROM memory_source_versions WHERE source_id LIKE 'legacy:%'").iterate()) {
      const text = JSON.parse(String(row.payload))?.text;
      if (typeof text === "string" && digest(text) === row.content_hash) source(`${row.source_id}:${row.revision}`, text);
    }
    // A purge keeps the source hash and revision, but drops the import payload.
    for (const row of legacy.prepare("SELECT id,revision,content_hash FROM memory_sources WHERE id LIKE 'legacy:%'").iterate()) {
      const hash = String(row.content_hash), id = `${row.id}:${row.revision}`;
      if (!cuts.has(id)) files.set(hash, [...files.get(hash) ?? [], id]);
    }
    if (files.size) notebooks(text => {
      // An append can supply the newline after a formerly unterminated last line. Prove that EOF with the import hash.
      const hash = createHash("sha256");
      let start = 0;
      for (const newline of text.matchAll(/\r?\n/g)) {
        const line = text.slice(start, newline.index);
        hash.update(line);
        if (keys.has(phraseLineKey(line))) {
          for (const id of files.get(hash.copy().digest("hex")) ?? []) source(id, text.slice(0, newline.index));
        }
        hash.update(newline[0]);
        start = newline.index + newline[0].length;
      }
      for (const id of files.get(hash.update(text.slice(start)).digest("hex")) ?? []) source(id, text);
    });
    for (const row of core.prepare("SELECT id,bot,record,text FROM notes WHERE record LIKE 'legacy:%' OR idem LIKE 'stepback:%'").iterate()) {
      const record = String(row.record), text = String(row.text), origin = origins.get(record);
      const position = /^legacy:legacy:[^:]+:chunk:(\d+):\d+$/.exec(record)?.[1];
      const verified = cuts.get(origin ?? "")?.get((position ?? "") + ":" + text);
      // Only an original chunk zero proves the start without source bytes. Corrections can keep the chunk id.
      const startsFile = origin && position === "0";
      const piece = position !== undefined || !!origin;
      const next = verified ?? text.split("\n").map((line, i, lines) => {
        if (piece && ((!i && !startsFile) || i === lines.length - 1)) return line;
        return keys.has(phraseLineKey(line)) ? " ".repeat(Buffer.byteLength(line)) : line;
      }).join("\n");
      if (next !== text) changes.set(String(row.id), { bot: String(row.bot), text: next });
    }
  } finally { core.close(); }
  if (!changes.size) return;
  const index = new MemoryIndex(path);
  try {
    const db = index.database;
    index.atomic(() => {
      for (const [id, { bot, text }] of changes) {
        if (text.trim()) db.prepare("UPDATE notes SET text=? WHERE id=?").run(text, id);
        else db.prepare("DELETE FROM notes WHERE id=?").run(id);
        db.prepare(BUMP_EPOCH_SQL).run(bot);
      }
    });
    if (Number(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) !== 0) fail("a notebook copy is still in the log");
  } finally { index.close(); }
}
function carryCoreOwnForgets(from: string, to: string, claimTarget?: () => void, skipped?: Set<string>): { phrases: number; owed: number; notes: number; records: number } {
  const none = { phrases: 0, owed: 0, notes: 0, records: 0 };
  const source = readForgets(from, skipped);
  // the chat lines `from` hid for good, before anything else (resetcarry3 Q1-C): they hold no phrase or note id this carry reads
  carryHiddenLines(from, to, claimTarget, skipped);
  const hasSourceForgets = Boolean(source.phrases.length || source.owed.length || source.notes.length || source.records.length);
  const corePath = plainFile(to, CORE);
  if (!hasSourceForgets && !corePath) return none;
  const messages = plainFile(to, "messages.db");
  // a phrase forgotten by the same forget in both folders (the same mark) is already applied in `to`; anything else is carried
  let marks = new Map<string, string>(), tombs = source.tombs;
  if (messages) {
    const db = openSqlite(messages, { readOnly: true, timeout: 1000 });
    try {
      marks = new Map((db.prepare(`SELECT bot_id,digest,mark FROM ${forgetRows(db, FORGET_MARKS)}`).all() as Array<{ bot_id: string; digest: string; mark: string }>).map(row => [`${row.bot_id}\n${row.digest}`, String(row.mark)]));
      tombs = [...tombs, ...readTombs(db)];
    } finally { db.close(); }
  }
  // a core note resting on a 1.0.24 record that either folder tombstoned (legacy:<id>:<version>) is forgotten too, whoever forgot it (MC63 n1)
  const tombstoned: string[] = [];
  if (corePath && tombs.length) {
    const db = checkedCore(corePath);
    try {
      if (has(db, "notes")) for (const row of db.prepare("SELECT DISTINCT record FROM notes WHERE record LIKE 'legacy:%'").all() as Array<{ record: string }>) {
        const match = LEGACY_RECORD.exec(String(row.record));
        if (match && tombs.some(tomb => tomb.id === match[1] && (tomb.revision === null || tomb.revision === Number(match[2])))) tombstoned.push(String(row.record));
      }
    } finally { db.close(); }
  }
  if (!hasSourceForgets) {
    if (!tombstoned.length) return none;
    if (claimTarget) {
      claimTarget();
      return carryCoreOwnForgets(from, to, undefined, skipped);
    }
  }
  const carried = source.phrases.filter(row => row.mark === null || marks.get(`${row.bot}\n${row.digest}`) !== row.mark);
  // the Undo of a separate installation claims the original only when something moves (board :40543, Astra r134): every phrase it holds by
  // the same forget, nothing owed or tombstoned, and every forgotten id already applied there leave the original unclaimed and unwritten
  if (hasSourceForgets && claimTarget) {
    if (!carried.length && !source.owed.length && !tombstoned.length && readsTrue(() => appliesEveryId(corePath, source))) return none;
    claimTarget();
  }
  if ((carried.length || source.owed.length) && !messages) fail("the installation becoming live has no messages.db to keep its forgotten phrases");
  // with no core file there, the forgotten ids are kept in its messages.db (forgotten_core_ids), and its next core takes them from there
  if ((source.notes.length || source.records.length) && !corePath && !messages) fail("the installation becoming live has no core file or messages.db to keep its forgotten note ids");
  // `from`'s last cut of an owed row's phrase, as its start pass reads it (a '*' row: any bot's); none there: every note holding it
  const fromCut = (row: Row) => {
    const cuts = [...source.cuts].filter(([key]) => row.bot === "*" ? key.endsWith(`\n${row.digest}`) : key === `${row.bot}\n${row.digest}`).map(([, cut]) => cut);
    return cuts.length ? Math.max(...cuts) : Number.MAX_SAFE_INTEGER;
  };
  const forgottenNotes = new Set(source.notes), forgottenRecords = new Set([...source.records, ...tombstoned]);
  // 1 the core file of `to`
  let notes = 0;
  // the chat lines step 1 hides (kept in `to`'s messages.db too), and the notebook lines of the notes it takes out that were forgotten by id
  let hiddenNow: ReadonlySet<string> = new Set();
  const notebookLines = new Map<string, Set<string>>();
  const cuts = new Map<string, number>(), kept = new Map<string, number>();
  const cutOf = (row: Row) => { const key = `${row.bot}\n${row.digest}`; return Math.max(0, Math.min(cuts.get(key) ?? 0, (kept.get(key) ?? Number.MAX_SAFE_INTEGER) - 1)); };
  if (corePath) {
    checkedCore(corePath).close();
    const index = new MemoryIndex(corePath);
    try {
      const db = index.database;
      const reach = (bot: string): Row[] => [...carried.filter(row => bot === "" || row.bot === bot), ...source.owed.filter(row => bot === "" || row.bot === "*" || row.bot === bot)];
      const holds = (bot: string, id: string | null, text: string) => {
        const rows = reach(bot);
        if (!rows.length || !holdsDigest(rows, text)) return false;
        // `from` still holds this very note: its forget did not reach it, unless that forget is still owed there AND `from`'s own start pass
        // would take it, at or below that phrase's cut there (forget-one.ts finishOwedForgets lastForget): a note the owner saved again after
        // a forget whose notebook pass did not finish stays (resetcarry3 review 6)
        const seq = id === null ? undefined : source.live.get(id);
        return seq === undefined || source.owed.some(row => (bot === "" || row.bot === "*" || row.bot === bot) && holdsDigest([row], text) && seq <= fromCut(row));
      };
      // an id a forget of words took out (index.ts forget `words`) is taken out here too, but not as a forget by id: the chat lines its note was
      // saved from hold no forgotten word, so they stay (Astra desktoprestore-src1 5; the phrase's own carry rewrites the lines that hold it)
      const word = (id: string | null) => id !== null && source.words.has(id);
      type Gone = { id: string; bot: string; record: string; byId: boolean; place: string; text: string };
      const ids: string[] = [], gone: Gone[] = [];
      for (const row of db.prepare("SELECT id,bot,place,text,record,seq FROM notes").all() as Array<{ id: string; bot: string; place: string; text: string; record: string | null; seq: number }>) {
        const named = forgottenNotes.has(String(row.id)) || (row.record !== null && forgottenRecords.has(String(row.record)));
        const byId = named && !word(String(row.id)) && !word(row.record);
        const out = named || holds(String(row.bot), String(row.id), String(row.text));
        if (out) { ids.push(String(row.id)); gone.push({ id: String(row.id), bot: String(row.bot), record: String(row.record ?? row.id), byId, place: String(row.place), text: String(row.text) }); }
        // the cut of each carried phrase (resetcarry3 Q1-B): the highest seq this step takes out holding it, below every note holding it that stays
        for (const phrase of carried) if ((row.bot === "" || row.bot === phrase.bot) && holdsDigest([phrase], String(row.text))) {
          const key = `${phrase.bot}\n${phrase.digest}`, seq = Number(row.seq);
          if (out) cuts.set(key, Math.max(cuts.get(key) ?? 0, seq)); else kept.set(key, Math.min(kept.get(key) ?? Number.MAX_SAFE_INTEGER, seq));
        }
      }
      index.atomic(() => {
        // a waiting save holding a carried phrase goes, and its call time raises the save cut, as forget-one.ts forgetInCore drops one. So does
        // one whose record `from` forgot (Astra desktoprestore-src1 1: the backup was taken while it waited; `from` approved it, the note rests on
        // its record, and forgot that note by id), with its source lines as that note's (door.ts approveHeld keeps the record)
        for (const row of db.prepare("SELECT id,bot,place,text,record,called FROM held").all() as Array<{ id: string; bot: string; place: string; text: string; record: string; called: number | null }>) {
          const named = forgottenRecords.has(String(row.record));
          if (!named && !holds(String(row.bot), null, String(row.text))) continue;
          if (named) gone.push({ id: String(row.id), bot: String(row.bot), record: String(row.record), byId: !word(String(row.record)), place: String(row.place), text: String(row.text) });
          if (row.called !== null) db.prepare("INSERT INTO save_cut(bot,at) VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET at=max(at,excluded.at)").run(String(row.bot), Number(row.called));
          db.prepare("DELETE FROM held WHERE id=?").run(String(row.id));
        }
        // as the live forget by id (chat-windows.ts chatWindowsNotesForgotten): a note taken out keeps no source link (win_source), and the lines
        // a note forgotten by id was saved from (or that hold all its words in its place) are hidden for good, its windows cut again without
        // them (chat-windows.ts forgetNoteSourcesOffline; the witness wit-1026-forget-restore "Bot recall" and "DB source" cells of a backup
        // from before the forget). A 1.0.26 record with no note left here (entries only) is one forgotten by id too.
        const entries = has(db, "entries") ? (db.prepare("SELECT id,scope_id,text FROM entries WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...forgottenRecords])) as Array<{ id: string; scope_id: string; text: string }>)
          .map(row => ({ id: String(row.id), bot: "", record: String(row.id), byId: !word(String(row.id)), place: String(row.scope_id), text: String(row.text) })) : [];
        const lines = messages ? openSqlite(messages, { timeout: 1000, readOnly: true }) : null;
        try { const done = forgetNoteSourcesOffline(db, lines, [...gone, ...entries]); if (done.left > 0) fail(`a forgotten note's chat source link is still in ${CORE}`); hiddenNow = done.hidden; }
        finally { lines?.close(); }
        // as the tool's forget by id (forget-one.ts forgetIdsWithNotebook, Astra desktoprestore-src1 6): each line of a note forgotten by id
        // leaves its bot's notebook (MEMORY.md rides into every prompt, standing-context.ts); owed to `to`'s start (step 2). A workspace note
        // or an entry names no bot: every bot's (fails closed)
        for (const note of [...gone, ...entries]) if (note.byId) {
          const bot = note.bot === "" ? "*" : note.bot, keys = notebookLines.get(bot) ?? new Set<string>();
          // a line the owner ticked is kept by its exact words, so another number stays
          const exact = phraseLineKey(note.text);
          for (const key of source.selected.has(exact) ? [exact] : forgottenLineKeys(note.text)) keys.add(key);
          notebookLines.set(bot, keys);
        }
        // the ids a forget of words took out stay marked so here, and so do the notes this carry takes out for a phrase
        const words = db.prepare("INSERT OR IGNORE INTO forgotten_word_ids(id) VALUES(?)");
        for (const id of source.words) words.run(id);
        for (const note of gone) if (!note.byId && ids.includes(note.id)) { words.run(note.id); words.run(note.record); }
        // the ids `from` forgot are kept here too, so a later restore or Undo from this folder carries them on
        const keep = db.prepare("INSERT OR IGNORE INTO forgotten_ids(kind,id) VALUES(?,?)");
        for (const id of forgottenNotes) keep.run("note", id);
        for (const id of forgottenRecords) keep.run("record", id);
      });
      const done = index.forget([...forgottenRecords], ids);
      if (done.left > 0 || !done.flushed) fail(`${done.left} forgotten rows are still in ${CORE}`);
      notes = done.notes;
    } finally { index.close(); }
  }
  keepHiddenLines(to, hiddenNow);
  // 2 the 1.0.24 records, the phrase list and call rows of `to`, one transaction
  const legacy = legacyRecordIds(forgottenRecords);
  if (!messages || (!carried.length && !source.owed.length && !legacy.length && !forgottenNotes.size && !forgottenRecords.size && !notebookLines.size)) return { phrases: 0, owed: 0, notes, records: 0 };
  let records = 0;
  const db = openSqlite(messages, { timeout: 1000 });
  try {
    db.exec("PRAGMA synchronous=FULL");
    withSecureDelete(db, () => {
      beginWrite(db, "carry_core_forgets");
      try {
        records = endForgottenLegacyRecords(db, forgottenRecords);
        // an existing higher cut there is lowered below every note holding the phrase that step 1 kept (resetcarry3 review 6)
        for (const row of carried) { putPhrase(db, row.bot, row.digest, row.units, cutOf(row), Math.max(0, (kept.get(`${row.bot}\n${row.digest}`) ?? Number.MAX_SAFE_INTEGER) - 1)); putOwed(db, row.bot, row.digest, row.units); }
        for (const row of source.owed) putOwed(db, row.bot, row.digest, row.units);
        for (const [bot, keys] of notebookLines) for (const key of keys) putOwed(db, bot, key, 0);
        // A held send can be sent again. Apply the same rewrite as a live Forget before saving its mark.
        if (has(db, "owner_sends")) {
          for (const bot of new Set(carried.map(row => row.bot))) {
            const phrases = carried.filter(row => row.bot === bot);
            const threads = db.prepare("SELECT DISTINCT thread_id FROM owner_sends WHERE kind='bot' AND owner_id=?").all(bot);
            if (threads.length) forgetInOwnerSends(db, (text, left) => maskDigests(text, phrases, left), threads.map(row => String(row.thread_id)));
          }
        }
        for (const row of carried) if (row.mark !== null) putMark(db, row.bot, row.digest, row.mark);
        // the forgotten ids, kept in messages.db too: with no core file here they live only in this table until the bring-over of its next
        // core copies them (legacy-v14.ts bringOverLegacyV14), and they outlast a core file that is rebuilt or stepped back (MC63 n1)
        for (const id of forgottenNotes) putCoreId(db, "note", id);
        for (const id of forgottenRecords) putCoreId(db, "record", id);
        endWrite(db, "carry_core_forgets");
      } catch (error) { try { undoWrite(db, "carry_core_forgets"); } catch { /* the error below is the one that counts */ } throw error; }
    });
  } finally { db.close(); }
  return { phrases: carried.length, owed: source.owed.length, notes, records };
}
