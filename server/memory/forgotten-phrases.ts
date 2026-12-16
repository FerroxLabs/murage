// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING 2026-12-01T08:08:01Z (5), as OpenMausBot server/profile-learned.ts keeps its forgotten list: every words forget
// (memory_forget({words}), memory/forget-words.ts) adds its words to the bot's forgotten-phrase list, so background learning (the
// consolidation's extracted facts and its checkpoints, memory/consolidate.ts) never saves them again. The list keeps no words: only the
// digest of each folded word (memory/forget-match.ts foldedView, as texts are folded) and its folded length, so a text is checked by hashing each whole-word
// window of that length. An owner's own memory_save is not background learning and is never refused here.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inertMentions } from "../../shared/mention-boundary.ts";
import { foldedView, maskSpans, wholeAt } from "./forget-match.ts";

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget (as forget-one.ts OWED).
const TABLE = "forgotten_phrases";
const PHRASES_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(bot_id,digest))`;
/** forget-one.ts's call rows: the words forget owed per bot, deleted when it finishes (or by the next start). Defined here, beside the phrase list. */
export const FORGET_OWED = "forget_owed";
export const FORGET_OWED_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_OWED}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,PRIMARY KEY(bot_id,digest))`;
/** Both words-forget tables, as the installation snapshot's reference schema (installation-database-snapshot.ts) must know them. */
/** H117 C3 (root-set-compaction.ts clearFreedPages): one row once a data folder has had its one forget VACUUM, or was first made on 1.0.26
 *  (database.ts); made on first use, like the call rows. */
export const FORGET_VACUUM = "forget_vacuum_1026";
export const FORGET_VACUUM_DDL = `CREATE TABLE IF NOT EXISTS ${FORGET_VACUUM}(at INTEGER NOT NULL)`;
export function initializeForgetTables(db: DatabaseSync): void { db.exec(PHRASES_DDL); db.exec(FORGET_OWED_DDL); db.exec(FORGET_VACUUM_DDL); }
const digest = (folded: string): string => createHash("sha256").update(folded, "utf8").digest("hex");

/** Add `words` to `botId`'s list (inside the forget's own transaction; the table is made on first use); `cut`: forget-one.ts's note seq cut. */
export function noteForgottenPhrases(db: DatabaseSync, botId: string, words: readonly string[], cut = Number.MAX_SAFE_INTEGER): void {
  db.exec(PHRASES_DDL);
  // created_at is the phrase's LAST cut, the core's last note seq at its forget (forget-one.ts; not a time): the offline step back keeps a
  // note with a later seq (memcore/step-back.ts); every cut goes back to 0 when a new core file is made (memcore/re-upgrade.ts resetForgetCuts)
  const add = db.prepare(`INSERT INTO ${TABLE} VALUES(?,?,?,?) ON CONFLICT(bot_id,digest) DO UPDATE SET created_at=max(created_at,excluded.created_at)`);
  for (const raw of words) { const word = foldedView(raw.trim()).hay; if (word) add.run(botId, digest(word), word.length, cut); }
}

/** Every byte span of `text` holding a phrase on `botId`'s forgotten list, as a whole word; `since`: only phrases whose last cut is at or after it. */
export function forgottenPhraseSpans(db: DatabaseSync, botId: string | undefined, text: string, since = 0): Array<[number, number]> {
  if (!botId || !text || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(TABLE)) return [];
  const byUnits = new Map<number, Set<string>>();
  for (const row of db.prepare(`SELECT digest,units FROM ${TABLE} WHERE bot_id=? AND created_at>=?`).all(botId, since) as Array<{ digest: string; units: number }>) {
    const units = Number(row.units);
    if (!byUnits.has(units)) byUnits.set(units, new Set());
    byUnits.get(units)!.add(String(row.digest));
  }
  if (!byUnits.size) return [];
  const view = foldedView(text), spans: Array<[number, number]> = [];
  for (const [units, digests] of byUnits) {
    for (let at = 0; at + units <= view.hay.length; at++) {
      const window = view.hay.slice(at, at + units);
      if (digests.has(digest(window)) && wholeAt(view.hay, at, window)) spans.push([view.from[at]!, view.to[at + units - 1]!]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Whether `text` holds a phrase on `botId`'s forgotten list (`since` as forgottenPhraseSpans). */
export const holdsForgottenPhrase = (db: DatabaseSync, botId: string | undefined, text: string, since = 0): boolean => forgottenPhraseSpans(db, botId, text, since).length > 0;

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
