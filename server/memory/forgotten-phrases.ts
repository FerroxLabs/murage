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
import { foldedView, foundForForget, maskSpans, matchesInsideLine, readForForget, NO_SPACE, spansInNewText, wholeAt } from "./forget-match.ts";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";

// Not memory_*: messages.db also holds the memory schema, whose check (memory/schema.ts validateMemorySchema) counts every memory_ object,
// so a memory_ name here would set the owner's memory aside at every start after a forget (as forget-one.ts OWED).
// H100 step back (MAIN-RULING 2026-12-16T09:06:02Z; q1026-stepback25 port onto Train 3, DESIGN.md): 1.0.25 refuses to open, back up or restore a
// messages.db that holds a table it does not know. Every Forget store below is therefore rows of transcript_index_state (the per-file progress
// table 1.0.25 carries and ignores by name, as recall-view-schema.ts RECALL_UPGRADE_MARK), keyed `<store prefix>` + a json array. Nothing here
// makes a table, view or trigger. A reader reads `forgetRows(db, store)`: plain SQL over main.transcript_index_state, with the old table of that
// name when the file still holds one (a folder or archive an earlier 1.0.26 build wrote), so it works on any connection, read-only included, with
// no setup. A writer goes through the helpers here, which first move any old table of the file into rows (moveLegacyForgetTables).
const TABLE = "forgotten_phrases";
const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";
export const FORGOTTEN_PHRASE_KEY = "forgotten_phrase_1026:", FORGET_OWED_KEY = "forget_owed_1026:", FORGET_MARK_KEY = "forgotten_mark_1026:", FORGET_CORE_ID_KEY = "forgotten_core_id_1026:";
// TURNKEEP restart: a kept owner turn's notebook pass that has not run yet, and the owner editor lines no older pass may take (forget-one.ts)
export const FORGET_KEPT_KEY = "forget_kept_1026:";
/** forget-one.ts's call rows: the words forget owed per bot, deleted when it finishes (or by the next start). Defined here, beside the phrase list.
 *  A row with `units` 0 is a notebook line a forget BY ID took out (memory/line-keys.ts forgottenLineKey in `digest`; restore-forgets.ts
 *  writes it when a restore carries such a forget): the start's pass takes that exact line out of the bot's notebook copies and files, as the
 *  tool's forget by id does (forget-one.ts forgetIdsWithNotebook). No phrase digest has 0 units, so holdsDigest never matches it. */
export const FORGET_OWED = "forget_owed";
/** H117 C3 (root-set-compaction.ts clearFreedPages): the transcript_index_state row (done=1, cursor=at) once a data folder has had its one
 *  forget VACUUM, or was first made on 1.0.26 (database.ts). */
export const FORGET_VACUUM = "forget_vacuum_1026";
export const FORGET_VACUUM_DDL = STATE_DDL;
/** One word-free mark per phrase and bot, new at each forget of it (the same transaction as its phrase row): a restore and an Undo carry a
 *  phrase whose mark the folder becoming live does not already hold, so a forget made in the folder left behind is never lost
 *  (memcore/restore-forgets.ts). */
export const FORGET_MARKS = "forgotten_phrase_marks";
/** The note and record ids a memory core forgot, kept in messages.db of a folder that became live with no core file (a restore of a backup
 *  from before the upgrade, or an Undo to one): memcore/restore-forgets.ts writes them, and the bring-over that builds the folder's core
 *  copies them into its forgotten_ids (memcore/legacy-v14.ts bringOverLegacyV14), so a later restore or Undo still takes those notes out
 *  (MC63 n1). Kind `line`: a chat line id the folder hid for good (memcore/chat-windows.ts win_hidden). Ids only, no words. */
export const FORGET_CORE_IDS = "forgotten_core_ids";
type Store = typeof TABLE | typeof FORGET_OWED | typeof FORGET_MARKS | typeof FORGET_CORE_IDS;
const PREFIX: Record<Store, string> = { [TABLE]: FORGOTTEN_PHRASE_KEY, [FORGET_OWED]: FORGET_OWED_KEY, [FORGET_MARKS]: FORGET_MARK_KEY, [FORGET_CORE_IDS]: FORGET_CORE_ID_KEY };
const field = (prefix: string, at: number) => `json_extract(substr(name,${prefix.length + 1}),'$[${at}]')`;
const between = (prefix: string) => `name>'${prefix}' AND name<'${prefix.slice(0, -1)};'`;
/** Each store's columns as its rows give them, and as the old table of the same name holds them. */
const COLUMNS: Record<Store, string> = {
  [TABLE]: `${field(FORGOTTEN_PHRASE_KEY, 0)} AS bot_id,${field(FORGOTTEN_PHRASE_KEY, 1)} AS digest,done AS units,cursor AS created_at`,
  [FORGET_OWED]: `${field(FORGET_OWED_KEY, 0)} AS bot_id,${field(FORGET_OWED_KEY, 1)} AS digest,done AS units`,
  [FORGET_MARKS]: `${field(FORGET_MARK_KEY, 0)} AS bot_id,${field(FORGET_MARK_KEY, 1)} AS digest,${field(FORGET_MARK_KEY, 2)} AS mark`,
  [FORGET_CORE_IDS]: `${field(FORGET_CORE_ID_KEY, 0)} AS kind,${field(FORGET_CORE_ID_KEY, 1)} AS id`,
};
const LEGACY_COLUMNS: Record<Store, string> = { [TABLE]: "bot_id,digest,units,created_at", [FORGET_OWED]: "bot_id,digest,units", [FORGET_MARKS]: "bot_id,digest,mark", [FORGET_CORE_IDS]: "kind,id" };
const hasMainTable = (db: DatabaseSync, name: string): boolean => Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name));
/** `store`'s rows as a parenthesised sub-select (use as `FROM ${forgetRows(db, store)} alias`): no setup, any connection, read-only included. */
export function forgetRows(db: DatabaseSync, store: Store): string {
  const parts = [hasMainTable(db, "transcript_index_state") ? `SELECT ${COLUMNS[store]} FROM main.transcript_index_state WHERE ${between(PREFIX[store])}` : `SELECT ${LEGACY_COLUMNS[store].split(",").map(c => `NULL AS ${c}`).join(",")} WHERE 0`];
  if (hasMainTable(db, store)) parts.push(`SELECT ${LEGACY_COLUMNS[store]} FROM main.${store}`);
  return `(${parts.join(" UNION ALL ")})`;
}
/** Whether `store` has any row (`where`: an extra condition on its columns). */
export const hasForgetRows = (db: DatabaseSync, store: Store, where = "1"): boolean => Boolean(db.prepare(`SELECT 1 FROM ${forgetRows(db, store)} WHERE ${where} LIMIT 1`).get());
const legacyStores: readonly string[] = [TABLE, FORGET_OWED, FORGET_VACUUM, FORGET_MARKS, FORGET_CORE_IDS];
/** The tables an earlier 1.0.26 build made in main: in one savepoint every row moves to its transcript_index_state form and the tables are dropped,
 *  so the file is one 1.0.25 opens, backs up and restores, with the same Forget state. Every writer here calls it first. */
function moveLegacyForgetTables(db: DatabaseSync): void {
  const legacy = new Set((db.prepare(`SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN (${legacyStores.map(() => "?").join(",")})`).all(...legacyStores) as Array<{ name: string }>).map(row => row.name));
  db.exec(STATE_DDL);
  if (!legacy.size) return;
  beginWrite(db, "forget_1026_move");
  try {
    if (legacy.has(TABLE)) db.exec(`INSERT INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${FORGOTTEN_PHRASE_KEY}'||json_array(p.bot_id,p.digest),p.units,p.created_at,0
      FROM main.${TABLE} p WHERE true ON CONFLICT(name) DO UPDATE SET cursor=max(cursor,excluded.cursor); DROP TABLE main.${TABLE}`);
    if (legacy.has(FORGET_OWED)) db.exec(`INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${FORGET_OWED_KEY}'||json_array(o.bot_id,o.digest),o.units,0,0
      FROM main.${FORGET_OWED} o; DROP TABLE main.${FORGET_OWED}`);
    if (legacy.has(FORGET_MARKS)) db.exec(`DELETE FROM main.transcript_index_state WHERE ${between(FORGET_MARK_KEY)} AND EXISTS (SELECT 1 FROM main.${FORGET_MARKS} m
      WHERE m.bot_id=${field(FORGET_MARK_KEY, 0)} AND m.digest=${field(FORGET_MARK_KEY, 1)});
      INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${FORGET_MARK_KEY}'||json_array(m.bot_id,m.digest,m.mark),1,0,0 FROM main.${FORGET_MARKS} m;
      DROP TABLE main.${FORGET_MARKS}`);
    if (legacy.has(FORGET_CORE_IDS)) db.exec(`INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${FORGET_CORE_ID_KEY}'||json_array(c.kind,c.id),1,0,0
      FROM main.${FORGET_CORE_IDS} c; DROP TABLE main.${FORGET_CORE_IDS}`);
    if (legacy.has(FORGET_VACUUM)) db.exec(`INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${FORGET_VACUUM}',1,(SELECT min(at) FROM main.${FORGET_VACUUM}),0
      WHERE EXISTS (SELECT 1 FROM main.${FORGET_VACUUM}); DROP TABLE main.${FORGET_VACUUM}`);
    endWrite(db, "forget_1026_move");
  } catch (error) { undoWrite(db, "forget_1026_move"); throw error; }
}
/** Before a write to a Forget store on `db`: an earlier build's tables are moved (above). Kept under its stepback25 name for its callers. */
export function ensureForgetTables(db: DatabaseSync): void { moveLegacyForgetTables(db); }
/** A phrase row: `cut` is its created_at; an existing row keeps the later cut, at most `cap` (restore-forgets.ts carries with a cap). */
export function putPhrase(db: DatabaseSync, bot: string, digest: string, units: number, cut: number, cap = Number.MAX_SAFE_INTEGER): void {
  moveLegacyForgetTables(db);
  db.prepare(`INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES('${FORGOTTEN_PHRASE_KEY}'||json_array(?1,?2),?3,?4,0)
    ON CONFLICT(name) DO UPDATE SET cursor=min(max(cursor,excluded.cursor),?5)`).run(bot, digest, units, cut, cap);
}
/** Every phrase row's cut set by `cutOf` (memcore/re-upgrade.ts resetForgetCuts). */
export function setPhraseCuts(db: DatabaseSync, cutOf: (row: { bot_id: string; digest: string; created_at: number }) => number): void {
  moveLegacyForgetTables(db);
  const set = db.prepare(`UPDATE main.transcript_index_state SET cursor=? WHERE name='${FORGOTTEN_PHRASE_KEY}'||json_array(?,?)`);
  for (const row of db.prepare(`SELECT bot_id,digest,created_at FROM ${forgetRows(db, TABLE)}`).all() as Array<{ bot_id: string; digest: string; created_at: number }>) set.run(cutOf(row), row.bot_id, row.digest);
}
/** A call row (kept if there): true when it was not there before. */
export function putOwed(db: DatabaseSync, bot: string, digest: string, units: number): boolean {
  moveLegacyForgetTables(db);
  return db.prepare(`INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) VALUES('${FORGET_OWED_KEY}'||json_array(?,?),?,0,0)`).run(bot, digest, units).changes > 0;
}
/** A kept-turn row (DESIGN-TURNKEEP-R8): a pass row (`pass` its id, `digest` what it matches, `kind` how) or an owner line row (`pass` "",
 *  `digest` sha256(the file's path inside the data folder):sha256(line)). `seq` (the `skipped` column) is its order: a pass's, or the save that last added the owner line. */
export type KeptRow = { bot: string; pass: string; digest: string; units: number; kind: number; seq: number };
/** The next order number: 1 + the largest of every kept row, read in the caller's transaction (1 when there is none). */
export function nextKeptSeq(db: DatabaseSync): number {
  moveLegacyForgetTables(db);
  return Number((db.prepare(`SELECT coalesce(max(skipped),0)+1 AS seq FROM main.transcript_index_state WHERE ${between(FORGET_KEPT_KEY)}`).get() as { seq: number }).seq);
}
/** Writes a kept row; `replace` (an owner line typed again) gives it the new order, else a row already there is kept. */
export function putKept(db: DatabaseSync, row: KeptRow, replace = false): void {
  moveLegacyForgetTables(db);
  db.prepare(`INSERT OR ${replace ? "REPLACE" : "IGNORE"} INTO main.transcript_index_state(name,done,cursor,skipped) VALUES('${FORGET_KEPT_KEY}'||json_array(?,?,?),?,?,?)`).run(row.bot, row.pass, row.digest, row.units, row.kind, row.seq);
}
export function keptRows(db: DatabaseSync): KeptRow[] {
  if (!hasMainTable(db, "transcript_index_state")) return [];
  return (db.prepare(`SELECT ${field(FORGET_KEPT_KEY, 0)} AS bot,${field(FORGET_KEPT_KEY, 1)} AS pass,${field(FORGET_KEPT_KEY, 2)} AS digest,done AS units,cursor AS kind,skipped AS seq FROM main.transcript_index_state WHERE ${between(FORGET_KEPT_KEY)}`).all() as KeptRow[])
    .map(row => ({ bot: String(row.bot), pass: String(row.pass), digest: String(row.digest), units: Number(row.units), kind: Number(row.kind), seq: Number(row.seq) }));
}
/** Deletes the kept-turn rows of `bot` (every bot if not given), of pass `pass`, of `kind` and with digest `digest`, each if given. */
export function deleteKept(db: DatabaseSync, match: { bot?: string; pass?: string; kind?: number; digest?: string }): void {
  if (!hasMainTable(db, "transcript_index_state")) return;
  const where = [between(FORGET_KEPT_KEY)], args: Array<string | number> = [];
  if (match.bot !== undefined) { where.push(`${field(FORGET_KEPT_KEY, 0)}=?`); args.push(match.bot); }
  if (match.pass !== undefined) { where.push(`${field(FORGET_KEPT_KEY, 1)}=?`); args.push(match.pass); }
  if (match.kind !== undefined) { where.push("cursor=?"); args.push(match.kind); }
  if (match.digest !== undefined) { where.push(`${field(FORGET_KEPT_KEY, 2)}=?`); args.push(match.digest); }
  db.prepare(`DELETE FROM main.transcript_index_state WHERE ${where.join(" AND ")}`).run(...args);
}
/** Deletes the call rows `where` names (SQL over bot_id, digest, units, with `args`); returns how many. */
export function deleteOwed(db: DatabaseSync, where = "1", ...args: Array<string | number>): number {
  moveLegacyForgetTables(db);
  return Number(db.prepare(`DELETE FROM main.transcript_index_state WHERE ${between(FORGET_OWED_KEY)} AND name IN (SELECT '${FORGET_OWED_KEY}'||json_array(bot_id,digest) FROM ${forgetRows(db, FORGET_OWED)} WHERE ${where})`).run(...args).changes);
}
/** The one mark of a phrase and bot (a new one replaces the old). */
export function putMark(db: DatabaseSync, bot: string, digest: string, mark: string): void {
  moveLegacyForgetTables(db);
  db.prepare(`DELETE FROM main.transcript_index_state WHERE ${between(FORGET_MARK_KEY)} AND ${field(FORGET_MARK_KEY, 0)}=? AND ${field(FORGET_MARK_KEY, 1)}=?`).run(bot, digest);
  db.prepare(`INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES('${FORGET_MARK_KEY}'||json_array(?,?,?),1,0,0)`).run(bot, digest, mark);
}
/** A forgotten core id (kept if there). */
export function putCoreId(db: DatabaseSync, kind: string, id: string): void {
  moveLegacyForgetTables(db);
  db.prepare(`INSERT OR IGNORE INTO main.transcript_index_state(name,done,cursor,skipped) VALUES('${FORGET_CORE_ID_KEY}'||json_array(?,?),1,0,0)`).run(kind, id);
}
/** Every Forget store's rows of this file go (a downgrade below 1.0.25 drops them, installation-memory-downgrade.ts), old tables too. */
export function dropForgetStores(db: DatabaseSync): void {
  for (const name of legacyStores) db.exec(`DROP TABLE IF EXISTS main.${name}`);
  if (hasMainTable(db, "transcript_index_state")) db.prepare(`DELETE FROM main.transcript_index_state WHERE ${[FORGOTTEN_PHRASE_KEY, FORGET_OWED_KEY, FORGET_MARK_KEY, FORGET_CORE_ID_KEY, FORGET_KEPT_KEY].map(between).join(" OR ")} OR name=?`).run(FORGET_VACUUM);
}
/** MC63 n2: every downgrade target predates forgotten_core_ids, so the downgrade drops it (installation-memory-downgrade.ts); before it does,
 *  each id becomes a record tombstone with this reason and target_id `memcore:<kind>:<id>` (keepCoreIdsAsTombstones). memory_tombstones is a
 *  table every older build keeps and its restores carry over, and no 1.0.24 record id starts with `memcore:`, so it ends nothing there. The
 *  carry (memcore/restore-forgets.ts readForgets) and the bring-over (memcore/legacy-v14.ts) read them back as forgotten ids. Ids only. */
export const CORE_ID_TOMBSTONE = "memcore-forgotten-id";
export const CORE_ID_TOMBSTONE_SQL = `SELECT substr(target_id,9,instr(substr(target_id,9),':')-1) AS kind,substr(target_id,9+instr(substr(target_id,9),':')) AS id FROM memory_tombstones WHERE target_type='record' AND reason='${CORE_ID_TOMBSTONE}' AND target_id LIKE 'memcore:%:%'`;
/** The forgotten core ids (or `rows`: a core file's forgotten_ids, memcore/step-back.ts) as tombstones (above), inside the caller's
 *  transaction; a row already kept is not written twice. Returns the rows. */
export function keepCoreIdsAsTombstones(db: DatabaseSync, rows = db.prepare(`SELECT kind,id FROM ${forgetRows(db, FORGET_CORE_IDS)}`).all() as Array<{ kind: string; id: string }>): number {
  const keep = db.prepare(`INSERT INTO memory_tombstones SELECT lower(hex(randomblob(16))),'record',?1,NULL,NULL,coalesce((SELECT deletion_epoch FROM memory_meta WHERE id=1),0),'${CORE_ID_TOMBSTONE}',?2
    WHERE NOT EXISTS(SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?1 AND reason='${CORE_ID_TOMBSTONE}')`);
  for (const row of rows) keep.run(`memcore:${row.kind === "record" || row.kind === "line" ? row.kind : "note"}:${String(row.id)}`, Date.now());
  return rows.length;
}
/** The tables an earlier 1.0.26 build made (moved by the first write, moveLegacyForgetTables): an archive it wrote still restores
 *  (installation-database-snapshot.ts). Nothing here creates them. */
export const LEGACY_1026_FORGET_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(bot_id,digest));
CREATE TABLE IF NOT EXISTS ${FORGET_OWED}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,PRIMARY KEY(bot_id,digest));
CREATE TABLE IF NOT EXISTS ${FORGET_VACUUM}(at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ${FORGET_MARKS}(bot_id TEXT NOT NULL,digest TEXT NOT NULL,mark TEXT NOT NULL,PRIMARY KEY(bot_id,digest));
CREATE TABLE IF NOT EXISTS ${FORGET_CORE_IDS}(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID`;
/** At the open of messages.db (database.ts): an earlier 1.0.26 build's tables move before anything reads them; nothing else is made. */
export function initializeForgetTables(db: DatabaseSync): void { moveLegacyForgetTables(db); }
const digest = (folded: string): string => createHash("sha256").update(folded, "utf8").digest("hex");

/** Add `words` to `botId`'s list (inside the forget's own transaction; the table is made on first use); `cut`: forget-one.ts's note seq cut. */
export function noteForgottenPhrases(db: DatabaseSync, botId: string, words: readonly string[], cut = Number.MAX_SAFE_INTEGER): void {
  // created_at is the phrase's LAST cut, the core's last note seq at its forget (forget-one.ts; not a time): the offline step back keeps a
  // note with a later seq (memcore/step-back.ts); every cut goes back to 0 when a new core file is made (memcore/re-upgrade.ts resetForgetCuts)
  const id = randomUUID();
  for (const raw of words) { const word = foldedView(raw.trim()).hay; if (word) { putPhrase(db, botId, digest(word), word.length, cut); putMark(db, botId, digest(word), id); } }
}

const forgottenRows = (db: DatabaseSync, botId: string, since = 0) => db.prepare(`SELECT digest,units FROM ${forgetRows(db, TABLE)} WHERE bot_id=? AND created_at>=?`).all(botId, since) as Array<{ digest: string; units: number }>;
/** Every byte span of `text` holding a phrase on `botId`'s forgotten list, as a whole word; `since`: only phrases whose last cut is at or after it. */
export function forgottenPhraseSpans(db: DatabaseSync, botId: string | undefined, text: string, since = 0, whole = true): Array<[number, number]> {
  if (!botId || !text) return [];
  return digestSpans(forgottenRows(db, botId, since), text, whole);
}

/** Every byte span of `text` holding one of these digests (each of its folded length) as a whole word: the matcher above for a given list of
 *  rows (an owner restore applies the outgoing home's phrase rows to its staged copy with it, email/restore-carry.ts). `whole` false: inside a
 *  word too (containsForgottenPhrase). */
export function digestSpans(rows: ReadonlyArray<{ digest: string; units: number }>, text: string, whole: boolean | "record" = true): Array<[number, number]> {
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
      // the word's edges first: a hash costs far more, and with many forgotten phrases a long text took seconds
      if (whole && !wholeAt(view.hay, at, window) && !(whole === "record" && NO_SPACE.test(window))) continue;
      if (!digests.has(digest(window))) continue;
      // A pending press or archive may still hold a short text digest written before the floor.
      if (whole === "record" && window !== view.hay.trim() && !matchesInsideLine(window)) continue;
      spans.push([view.from[at]!, view.to[at + units - 1]!]);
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
export const holdsForgottenPhrase = (db: DatabaseSync, botId: string | undefined, text: string, since = 0): boolean => foundForForget(text, value => forgottenPhraseSpans(db, botId, value, since));

/** Whether one of several texts holds a phrase that would be masked in it (its caller drops the text for good), the list read once. */
export function anyHoldsForgottenPhrase(db: DatabaseSync, botId: string | undefined, texts: readonly string[]): boolean {
  if (!botId) return false;
  const rows = forgottenRows(db, botId);
  return rows.length > 0 && texts.some((text) => readForForget(text, value => digestSpans(rows, value)).erase.length > 0);
}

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
  const spans = spansInNewText(text, value => forgottenPhraseSpans(db, botId, value));
  if (!spans.length) return text;
  const masked = maskSpans(text, spans);
  return peers ? inertMaskedLine(text, masked, peers) : masked;
}

/** A phrase forget's phrase, word-free (index.ts startTurnAdmitting, the starts it crossed): the digest and UTF-16 length of the phrase as
 *  given, as the core door matches it (memcore/door.ts holdsPhrase: instr, case and spacing included), and the row its chat side puts on the
 *  forgotten list (noteForgottenPhrases: folded, whole word). */
export type PhraseDigest = { exact: { digest: string; units: number }; folded: ReadonlyArray<{ digest: string; units: number }> };
export function phraseDigest(phrase: string): PhraseDigest {
  const folded = foldedView(phrase.trim()).hay;
  return { exact: { digest: digest(phrase), units: phrase.length }, folded: folded ? [{ digest: digest(folded), units: folded.length }] : [] };
}
/** Whether `text` holds the phrase of `phrase` where either side would find it: the door's match (every window hashed) or the folded row. */
export function holdsPhraseDigest(text: string, phrase: PhraseDigest): boolean {
  for (let at = 0; at + phrase.exact.units <= text.length; at++) if (digest(text.slice(at, at + phrase.exact.units)) === phrase.exact.digest) return true;
  return holdsDigests(text, phrase.folded);
}

/** Whether `text` holds a word of `rows` (digestSpans) in any reading. */
export const holdsDigests = (text: string, rows: ReadonlyArray<{ digest: string; units: number }>): boolean => foundForForget(text, value => digestSpans(rows, value));
/** `text` with each word of `rows` (digestSpans) masked as "[forgotten]"; `left`: called when it holds one that cannot be masked. */
export function maskDigests(text: string, rows: ReadonlyArray<{ digest: string; units: number }>, left?: () => void): string {
  const read = readForForget(text, value => digestSpans(rows, value));
  if (read.doubt.length) left?.();
  return maskSpans(text, read.erase);
}
