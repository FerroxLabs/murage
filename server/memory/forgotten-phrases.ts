// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING 2026-12-01T08:08:01Z (5), as OpenMausBot server/profile-learned.ts keeps its forgotten list: every words forget
// (memory_forget({words}), memory/forget-words.ts) adds its words to the bot's forgotten-phrase list, so background learning (the
// consolidation's extracted facts and its checkpoints, memory/consolidate.ts) never saves them again. The list keeps no words: only the
// digest of each folded word (memory/forget-match.ts foldedView, as texts are folded) and its folded length, so a text is checked by hashing each whole-word
// window of that length. An owner's own memory_save is not background learning and is never refused here.
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inertMentions } from "../../shared/mention-boundary.ts";
import { foldedView, maskSpans, wholeAt } from "./forget-match.ts";

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget (as forget-one.ts OWED).
const TABLE = "forgotten_phrases";
const PHRASES_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(bot_id,digest))`;
/** forget-one.ts's call rows: the words forget owed per bot, deleted when it finishes (or by the next start). Defined here, beside the phrase list.
 *  A row with `units` 0 is a notebook line a forget BY ID took out (memory/line-keys.ts forgottenLineKey in `digest`; restore-forgets.ts
 *  writes it when a restore carries such a forget): the start's pass takes that exact line out of the bot's notebook copies and files, as the
 *  tool's forget by id does (forget-one.ts forgetIdsWithNotebook). No phrase digest has 0 units, so holdsDigest never matches it. */
export const FORGET_OWED = "forget_owed";
export const FORGET_OWED_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_OWED}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,PRIMARY KEY(bot_id,digest))`;
/** H117 C3 (root-set-compaction.ts clearFreedPages): one row once a data folder has had its one forget VACUUM, or was first made on 1.0.26
 *  (database.ts); made on first use, like the call rows. */
export const FORGET_VACUUM = "forget_vacuum_1026";
export const FORGET_VACUUM_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_VACUUM}(at INTEGER NOT NULL)`;
/** One word-free mark per phrase and bot, new at each forget of it (the same transaction as its phrase row): a restore and an Undo carry a
 *  phrase whose mark the folder becoming live does not already hold, so a forget made in the folder left behind is never lost
 *  (memcore/restore-forgets.ts). Not memory_*, as above. */
export const FORGET_MARKS = "forgotten_phrase_marks";
export const FORGET_MARKS_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_MARKS}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,mark TEXT NOT NULL,PRIMARY KEY(bot_id,digest))`;
/** The note and record ids a memory core forgot, kept in messages.db of a folder that became live with no core file (a restore of a backup
 *  from before the upgrade, or an Undo to one): memcore/restore-forgets.ts writes them, and the bring-over that builds the folder's core
 *  copies them into its forgotten_ids (memcore/legacy-v14.ts bringOverLegacyV14), so a later restore or Undo still takes those notes out
 *  (MC63 n1). Kind `line`: a chat line id the folder hid for good (memcore/chat-windows.ts win_hidden), kept here so a folder with no core
 *  file still carries it to the next restore (Astra desktoprestore-src1 2). Ids only, no words. Not memory_*, as above. */
export const FORGET_CORE_IDS = "forgotten_core_ids";
export const FORGET_CORE_IDS_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_CORE_IDS}(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID`;
/** MC63 n2: every downgrade target predates forgotten_core_ids, so the downgrade drops it (installation-memory-downgrade.ts); before it does,
 *  each id becomes a record tombstone with this reason and target_id `memcore:<kind>:<id>` (keepCoreIdsAsTombstones). memory_tombstones is a
 *  table every older build keeps and its restores carry over, and no 1.0.24 record id starts with `memcore:`, so it ends nothing there. The
 *  carry (memcore/restore-forgets.ts readForgets) and the bring-over (memcore/legacy-v14.ts) read them back as forgotten ids. Ids only. */
export const CORE_ID_TOMBSTONE = "memcore-forgotten-id";
export const CORE_ID_TOMBSTONE_SQL = `SELECT substr(target_id,9,instr(substr(target_id,9),':')-1) AS kind,substr(target_id,9+instr(substr(target_id,9),':')) AS id FROM memory_tombstones WHERE target_type='record' AND reason='${CORE_ID_TOMBSTONE}' AND target_id LIKE 'memcore:%:%'`;
/** The forgotten_core_ids rows (or `rows`: a core file's forgotten_ids, memcore/step-back.ts) as tombstones (above), inside the caller's
 *  transaction; a row already kept is not written twice. Returns the rows. */
export function keepCoreIdsAsTombstones(db: DatabaseSync, rows = db.prepare(`SELECT kind,id FROM ${FORGET_CORE_IDS}`).all() as Array<{ kind: string; id: string }>): number {
  const keep = db.prepare(`INSERT INTO memory_tombstones SELECT lower(hex(randomblob(16))),'record',?1,NULL,NULL,coalesce((SELECT deletion_epoch FROM memory_meta WHERE id=1),0),'${CORE_ID_TOMBSTONE}',?2
    WHERE NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?1 AND reason='${CORE_ID_TOMBSTONE}')`);
  for (const row of rows) keep.run(`memcore:${row.kind === "record" || row.kind === "line" ? row.kind : "note"}:${String(row.id)}`, Date.now());
  return rows.length;
}
/** The words-forget tables, as the installation snapshot's reference schema (installation-database-snapshot.ts) must know them. */
export function initializeForgetTables(db: DatabaseSync): void { db.exec(PHRASES_DDL); db.exec(FORGET_OWED_DDL); db.exec(FORGET_VACUUM_DDL); db.exec(FORGET_MARKS_DDL); db.exec(FORGET_CORE_IDS_DDL); }
const digest = (folded: string): string => createHash("sha256").update(folded, "utf8").digest("hex");

/** Add `words` to `botId`'s list (inside the forget's own transaction; the table is made on first use); `cut`: forget-one.ts's note seq cut. */
export function noteForgottenPhrases(db: DatabaseSync, botId: string, words: readonly string[], cut = Number.MAX_SAFE_INTEGER): void {
  db.exec(PHRASES_DDL); db.exec(FORGET_MARKS_DDL);
  // created_at is the phrase's LAST cut, the core's last note seq at its forget (forget-one.ts; not a time): the offline step back keeps a
  // note with a later seq (memcore/step-back.ts); every cut goes back to 0 when a new core file is made (memcore/re-upgrade.ts resetForgetCuts)
  const add = db.prepare(`INSERT INTO ${TABLE} VALUES(?,?,?,?) ON CONFLICT(bot_id,digest) DO UPDATE SET created_at=max(created_at,excluded.created_at)`);
  const mark = db.prepare(`INSERT INTO ${FORGET_MARKS} VALUES(?,?,?) ON CONFLICT(bot_id,digest) DO UPDATE SET mark=excluded.mark`), id = randomUUID();
  for (const raw of words) { const word = foldedView(raw.trim()).hay; if (word) { add.run(botId, digest(word), word.length, cut); mark.run(botId, digest(word), id); } }
}

/** Every byte span of `text` holding a phrase on `botId`'s forgotten list, as a whole word; `since`: only phrases whose last cut is at or after it. */
export function forgottenPhraseSpans(db: DatabaseSync, botId: string | undefined, text: string, since = 0, whole = true): Array<[number, number]> {
  if (!botId || !text || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(TABLE)) return [];
  return digestSpans(db.prepare(`SELECT digest,units FROM ${TABLE} WHERE bot_id=? AND created_at>=?`).all(botId, since) as Array<{ digest: string; units: number }>, text, whole);
}

/** Every byte span of `text` holding one of these digests (each of its folded length) as a whole word: the matcher above for a given list of
 *  rows (an owner restore applies the outgoing home's phrase rows to its staged copy with it, email/restore-carry.ts). `whole` false: inside a
 *  word too (containsForgottenPhrase). */
export function digestSpans(rows: ReadonlyArray<{ digest: string; units: number }>, text: string, whole = true): Array<[number, number]> {
  if (!text) return [];
  const byUnits = new Map<number, Set<string>>();
  for (const row of rows) {
    const units = Number(row.units);
    if (!byUnits.has(units)) byUnits.set(units, new Set());
    byUnits.get(units)!.add(String(row.digest));
  }
  if (!byUnits.size || !text) return [];
  const view = foldedView(text), spans: Array<[number, number]> = [];
  for (const [units, digests] of byUnits) {
    for (let at = 0; at + units <= view.hay.length; at++) {
      const window = view.hay.slice(at, at + units);
      if (digests.has(digest(window)) && (!whole || wholeAt(view.hay, at, window))) spans.push([view.from[at]!, view.to[at + units - 1]!]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Whether `text` holds one of these digests (each of its folded length) as a whole word: the matching above, for a given list of rows. */
export function holdsDigest(rows: ReadonlyArray<{ digest: string; units: number }>, text: string): boolean {
  const view = foldedView(text);
  for (const { digest: want, units } of rows) for (let at = 0; at + units <= view.hay.length; at++) {
    const window = view.hay.slice(at, at + units);
    if (digest(window) === want && wholeAt(view.hay, at, window)) return true;
  }
  return false;
}

/** Whether `text` holds a phrase on `botId`'s forgotten list (`since` as forgottenPhraseSpans). */
export const holdsForgottenPhrase = (db: DatabaseSync, botId: string | undefined, text: string, since = 0): boolean => forgottenPhraseSpans(db, botId, text, since).length > 0;

/** Whether `text` holds a phrase on `botId`'s forgotten list anywhere, inside a word too: the set-aside place's test, as the live forget
 *  removes a place row whose text includes the phrase (memcore/door.ts cleanPlaceForForget), so a restore withholds the same rows. */
export const containsForgottenPhrase = (db: DatabaseSync, botId: string | undefined, text: string): boolean => forgottenPhraseSpans(db, botId, text, 0, false).length > 0;

export type MentionPeers = Parameters<typeof inertMentions>[1];

/** A replacement can end a bot name, e.g. @Atlas_West becomes @Atlas_[forgotten]. */
export function inertMaskedLine(text: string, masked: string, peers: MentionPeers): string {
  return masked === text || !masked.includes("@") ? masked : inertMentions(masked, peers);
}

/** `text` with each forgotten phrase of `botId` masked as "[forgotten]". */
export function maskForgottenPhrases(db: DatabaseSync, botId: string | undefined, text: string, peers?: MentionPeers): string {
  const spans = forgottenPhraseSpans(db, botId, text);
  if (!spans.length) return text;
  const masked = maskSpans(text, spans);
  return peers ? inertMaskedLine(text, masked, peers) : masked;
}

/** `text` with each word of `rows` (digestSpans) masked as "[forgotten]". */
export function maskDigests(text: string, rows: ReadonlyArray<{ digest: string; units: number }>): string {
  const spans = digestSpans(rows, text);
  return spans.length ? maskSpans(text, spans) : text;
}
