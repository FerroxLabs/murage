// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 (_small/DESIGN-MEMHOLD-1026.md r5 section 2, MAIN-RULING :22096): the owner's Set aside button. A held pass names the rows that fail its own
// test; in the state only the owner's press writes (integrity-state.ts setAsideRequested) each such row is copied whole into ONE place,
// memory-set-aside.db beside messages.db, and only after that copy has committed is it deleted from its table. Nothing is deleted that is not in the
// place first (a kill between the two leaves it in both), except a row a forget or deletion already refused (withheldFromPlace). The pass then
// runs again from the first phase and memory comes back only when a whole run moves nothing. Owners: this module, the press and the step = q1026-memhold-build; the words = Sean (:21894); rulings = MAIN.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beginBackground } from "../db-busy.ts";
import { BROUGHT_FROM_GONE, DENIED_PLACE, threadDenied } from "./deny.ts";

export const SET_ASIDE_FILE = "memory-set-aside.db";
/** Runs of one press before the button gives up and the plain hold comes back (the backup's own bound, installation-database-snapshot.ts). */
export const SET_ASIDE_MAX_RUNS = 64;
/** Rows one step names at most. */
export const SET_ASIDE_STEP_MAX = 2_000;

/** Rule 2: rows the button never moves. They hold the mode, the excluded chats, the denials, the row every refusal of a record is read through and
 * the sources a forgotten checkpoint must not quote again; moving one could let an excluded, deleted or forgotten chat back into memory. A table that is
 * not memory's is never moved either. A disclosure receipt and its lineage rows (which replies used which memory) are never moved: deleting a receipt
 * fires its delete triggers (schema.ts memory_disclosure_outputs_delete, memory_disclosure_refs_delete), which drop that lineage uncopied and leave a
 * later forget unable to find the replies it must revoke (ASTRA :23319); a damaged one is the plain hold, as before the button. */
export const NEVER_MOVED: ReadonlySet<string> = new Set(["memory_meta", "memory_scopes", "memory_scope_bindings", "memory_deny", "memory_tombstones", "memory_sources", "memory_checkpoint_exclusions",
  "memory_disclosures", "memory_disclosure_outputs", "memory_disclosure_refs"]);

export interface NamedRow { tbl: string; rowid: number }
/** Rows keyed to one record version that may hold its words and are not refusals of it: they leave with their record (setAsideRows). */
const KEYED_TO_RECORD: readonly string[] = ["memory_record_details", "memory_learning_events"];
/** In-process facts of the run the owner asked for (a run never spans a start, integrity-state.ts settleSetAsideAtOpen). */
interface RunFacts { moved: boolean; runs: number }
const facts = new WeakMap<object, RunFacts>();
export function setAsideRun(db: object): RunFacts {
  let value = facts.get(db); if (!value) facts.set(db, value = { moved: false, runs: 0 }); return value;
}
export function resetSetAsideRun(db: object): void { facts.set(db, { moved: false, runs: 0 }); }

let placeDir: string | null = null;
/** The data folder the place lives in (set by the server's database open). */
export function setSetAsidePlaceDir(dir: string): void { placeDir = dir; }
export function setAsidePlacePath(dir = placeDir): string | null { return dir ? join(dir, SET_ASIDE_FILE) : null; }

export function openSetAsidePlace(path: string): DatabaseSync {
  const place = new DatabaseSync(path);
  place.exec("PRAGMA secure_delete=ON");
  place.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
  // a step's "already copied" check reads one row's earlier copies, not the whole place (ASTRA :23533: without it every copy scanned the table)
  place.exec("CREATE INDEX IF NOT EXISTS set_aside_row ON set_aside(tbl, row_id)");
  return place;
}
export function setAsidePlaceExists(dir = placeDir): boolean { const path = setAsidePlacePath(dir); return path !== null && existsSync(path); }

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
function bodyOf(row: Record<string, unknown>): string {
  return JSON.stringify(row, (_key, value) => typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? { b: Buffer.from(value).toString("hex") } : value);
}
function recordRowid(db: DatabaseSync, id: unknown, version: unknown): number | null {
  const row = db.prepare("SELECT rowid AS r FROM memory_records WHERE id=? AND version=?").get(id as string, version as number);
  return row ? Number(row.r) : null;
}

/** Rule 3: a row that carries a refusal of a record takes that record version with it (same copy, same delete). memory_evidence and
 * memory_checkpoint_members name the record version they refuse; a memory_derivations row refuses its CHILD (index-reader.ts DIRECT_ANCESTRY), except an
 * owner's correction's own history edge; a memory_record_details row carries the record's partition and provisional gates. */
export function withRecordsTheyRefuse(db: DatabaseSync, named: NamedRow[]): NamedRow[] {
  const out = new Map<string, NamedRow>();
  const add = (row: NamedRow) => out.set(`${row.tbl}:${row.rowid}`, row);
  for (const row of named) {
    add(row);
    let target: { id: unknown; version: unknown } | null = null;
    if (row.tbl === "memory_evidence" || row.tbl === "memory_checkpoint_members" || row.tbl === "memory_record_details") {
      const hit = db.prepare(`SELECT record_id AS id, record_version AS version FROM ${quote(row.tbl)} WHERE rowid=?`).get(row.rowid);
      if (hit) target = { id: hit.id, version: hit.version };
    } else if (row.tbl === "memory_derivations") {
      const hit = db.prepare(`SELECT d.child_id AS id, d.child_version AS version FROM memory_derivations d LEFT JOIN memory_records c ON c.id=d.child_id AND c.version=d.child_version
        WHERE d.rowid=? AND NOT (c.assertion='owner-statement' AND COALESCE(c.supersedes_id,'')=d.parent_id)`).get(row.rowid);
      if (hit) target = { id: hit.id, version: hit.version };
    }
    if (target) { const rowid = recordRowid(db, target.id, target.version); if (rowid !== null) add({ tbl: "memory_records", rowid }); }
  }
  return [...out.values()];
}

/** Every string a place body holds, in any column, and inside a column that is itself JSON (a receipt's id list, a copy's parent id). */
function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    const head = value.trimStart()[0];
    if (head === "[" || head === "{") { try { stringsOf(JSON.parse(value), out); } catch { /* plain text */ } }
  } else if (Array.isArray(value)) for (const item of value) stringsOf(item, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) stringsOf(item, out);
  return out;
}
/** The ids a matched place row hands on (H2 evidence hop, H1c derivation child, a lesson's copies): what the row refuses or is the parent of. */
const HANDS_ON: Record<string, readonly string[]> = {
  memory_evidence: ["record_id"], memory_checkpoint_members: ["record_id"], memory_record_details: ["record_id"], memory_derivations: ["child_id"],
  memory_source_versions: ["source_id"], memory_lessons: ["id"],
};

/** A forgotten record's evidence bytes: a set-aside evidence row on the same source revision whose bytes overlap is a duplicate of the forgotten words (the
 * closure's arm S, memory-revocation.ts SAME_BYTES), and its record goes with the forget. */
export interface Span { source_id: string; source_revision: number; start_byte: number; end_byte: number }
function onSpans(row: Record<string, unknown>, spans: readonly Span[] | undefined): boolean {
  return Boolean(spans?.some(span => row.source_id === span.source_id && Number(row.source_revision) === Number(span.source_revision)
    && (Number(span.start_byte) < Number(row.end_byte) && Number(row.start_byte) < Number(span.end_byte) || (Number(span.start_byte) === Number(row.start_byte) && Number(span.end_byte) === Number(row.end_byte)))));
}

/** Follow live derivations when only the child has been set aside. */
export function withDerivedIn(db: DatabaseSync, keys: Iterable<string | null | undefined>): string[] {
  const seeds = [...keys].filter((key): key is string => typeof key === "string" && key.length > 0);
  return (db.prepare(`WITH RECURSIVE kin(id) AS (SELECT value FROM json_each(?) UNION SELECT d.child_id FROM memory_derivations d JOIN kin k ON d.parent_id=k.id
    UNION SELECT o.bring_in_id FROM memory_source_origins o JOIN kin k ON o.origin_id=k.id
    UNION SELECT e.record_id FROM kin k JOIN memory_source_origins o ON o.bring_in_id=k.id JOIN memory_evidence e ON e.source_id=k.id)
    SELECT id FROM kin`).all(JSON.stringify(seeds)) as Array<{ id: string }>).map(row => String(row.id));
}

/** Forget reaches the place (DESIGN-MEMHOLD r5 section 2 H2, MAIN-RULING :22096 H1c/H2b). Called by each owner-asked removal after its own checks
 * and before its first durable write. A place row goes when its body holds one of the keys as a whole string value, in any column, or (words) holds the
 * forget's words; the keys grow by what a matched row hands on until nothing more matches. Committed with secure_delete (the words leave the file's
 * pages too). No place: nothing to do. Throws when the place cannot commit: the caller answers its own failure and has written nothing. */
export function cleanSetAside(keys: Iterable<string | null | undefined> | (() => Iterable<string | null | undefined>), options: { words?: (text: string) => boolean; inReach?: (tbl: string, row: Record<string, unknown>) => boolean; dir?: string | null; spans?: readonly Span[] } = {}): number {
  const path = setAsidePlacePath(options.dir === undefined ? placeDir : options.dir);
  if (!path || !existsSync(path)) return 0;
  // keys are read only when there is a place (a deletion with no place reads nothing more than before)
  const wanted = new Set([...typeof keys === "function" ? keys() : keys].filter((key): key is string => typeof key === "string" && key.length > 0));
  if (!wanted.size && !options.words && !options.spans?.length) return 0;
  const place = openSetAsidePlace(path);
  try {
    place.exec("BEGIN IMMEDIATE");
    try {
      const rows = (place.prepare("SELECT id, tbl, body FROM set_aside").all() as Array<{ id: number; tbl: string; body: string }>)
        .map(row => { let body: Record<string, unknown> = {}; try { body = JSON.parse(row.body); } catch { /* matched by text only */ } return { ...row, parsed: body, strings: stringsOf(body) }; });
      const gone = new Set<number>();
      for (let grew = true; grew;) {
        grew = false;
        for (const row of rows) {
          if (gone.has(row.id)) continue;
          // (words) only a row in the forget's reach is matched by its words: a forget asked of one bot leaves another bot's rows (SR07 FABLE :22415 H2 M-a)
          const byWords = options.words && (options.inReach?.(row.tbl, row.parsed) ?? true) ? options.words : null;
          if (!row.strings.some(text => wanted.has(text) || (byWords?.(text) ?? false)) && !(row.tbl === "memory_evidence" && onSpans(row.parsed, options.spans))) continue;
          gone.add(row.id);
          for (const column of HANDS_ON[row.tbl] ?? []) { const id = row.parsed[column]; if (typeof id === "string" && !wanted.has(id)) { wanted.add(id); grew = true; } }
        }
      }
      const drop = place.prepare("DELETE FROM set_aside WHERE id=?");
      for (const id of gone) drop.run(id);
      place.exec("COMMIT");
      return gone.size;
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
}

/** Whether a set-aside row is in one bot's reach (a forget asked of that bot): its own bot id, its bot scope, or the scope or chat of one of its
 *  `threads` (the chats store.ts forgetWordsInChats reaches). The row's scope is its own scope_id or its source's (memory_sources is never moved).
 *  A row whose scope cannot be read is in reach (fail closed: the owner asked for these words to go). */
export function setAsideRowInReach(db: DatabaseSync, row: Record<string, unknown>, botId: string, threads: ReadonlySet<string>): boolean {
  if (typeof row.bot_id === "string") return row.bot_id === botId;
  if (typeof row.thread_id === "string" && row.thread_id) return threads.has(row.thread_id);
  let scope: { kind: string; owner_key: string } | undefined;
  try {
    const scopeId = typeof row.scope_id === "string" ? row.scope_id : typeof row.source_id === "string"
      ? (db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(row.source_id) as { scope_id?: string } | undefined)?.scope_id : undefined;
    scope = scopeId ? db.prepare("SELECT kind, owner_key FROM memory_scopes WHERE id=?").get(scopeId) as typeof scope : undefined;
  } catch { return true; }
  if (!scope) return true;
  const key = String(scope.owner_key);
  if (scope.kind === "bot") return key === botId || key.startsWith(`${botId}#`);
  if (scope.kind === "conversation") return threads.has(key);
  return true;
}

/** Whether a step may move these rows at all (rule 2): none in a table that is not memory's or in NEVER_MOVED, and at least one row. */
export function movable(named: NamedRow[]): boolean {
  return named.length > 0 && named.every(row => row.tbl.startsWith("memory_") && !NEVER_MOVED.has(row.tbl));
}

/** FABLE :22613 H1 (P5): a row a deletion or forget has already refused (its chat, scope or bot denied; its source deleted, tombstoned or denied; its
 * record tombstoned, or a record whose evidence names such a source) still holds words the durable job blanks a page at a time. Its body is never
 * copied to the place; the row still leaves its table (the deletion or forget already ruled those words gone). A refusal that cannot be read throws:
 * the step moves nothing and the caller holds (integrity-pass.ts setAside), so no row the owner never forgot leaves without its copy (Astra r4 pass 2). */
export function withheldFromPlace(db: DatabaseSync, tbl: string, body: Record<string, unknown>): boolean {
  const str = (value: unknown) => typeof value === "string" && value ? value : null;
  // a tombstone with a revision refuses that revision only (as every reader reads it): another revision of the same id is copied as any row
  const tomb = (type: string, id: string, revision: unknown) => Boolean(db.prepare(`SELECT 1 FROM memory_tombstones WHERE target_type=? AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1`)
    .get(type, id, typeof revision === "number" || typeof revision === "bigint" ? revision : null));
  const sourceGone = (id: string, revision: unknown) => Boolean(db.prepare("SELECT 1 FROM memory_sources WHERE id=? AND state='deleted'").get(id)) || tomb("source", id, revision)
    // a refusal only: a branch change still in slices (deny.ts BRANCH_CHANGE_PENDING) hides a source from readers for a while but forgets nothing
    || Boolean(db.prepare(`SELECT 1 FROM memory_sources s WHERE s.id=? AND (${DENIED_PLACE("s")} OR ${BROUGHT_FROM_GONE("s")})`).get(id));
  {
    const thread = str(body.thread_id), scope = str(body.scope_id), bot = str(body.bot_id), source = str(body.source_id);
    const record = tbl === "memory_records" ? str(body.id) : str(body.record_id);
    if (thread && threadDenied(db, thread)) return true;
    if (scope && db.prepare("SELECT 1 FROM memory_deny WHERE kind='scope' AND id=?").get(scope)) return true;
    if (bot && db.prepare("SELECT 1 FROM memory_scopes s JOIN memory_deny d ON d.kind='scope' AND d.id=s.id WHERE s.kind='bot' AND s.owner_key=? LIMIT 1").get(bot)) return true;
    if (source && sourceGone(source, tbl === "memory_source_versions" ? body.revision : body.source_revision)) return true;
    if (record && tomb("record", record, tbl === "memory_records" ? body.version : body.record_version)) return true;
    // a row keyed to a record (its details' entities, a learning event's detail) is withheld with its record: it leaves in the same step
    // (setAsideRows) and is never copied alone
    if (KEYED_TO_RECORD.includes(tbl) && record) { const own = db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(record, body.record_version as number) as Record<string, unknown> | undefined; if (own && withheldFromPlace(db, "memory_records", own)) return true; }
    if (tbl === "memory_records" && record) for (const hit of db.prepare("SELECT DISTINCT source_id, source_revision FROM memory_evidence WHERE record_id=? AND record_version=?").all(record, body.version as number) as Array<{ source_id: string; source_revision: number }>) if (sourceGone(hit.source_id, hit.source_revision)) return true;
    return false;
  }
}

/** A record's details and learning event rows go with it (same copy, same delete): left behind with foreign keys off they would be orphans a later run
 * copies on their own, the words of a record the step withheld (Astra r4 pass 3, FABLE :22894 H1). At most SET_ASIDE_STEP_MAX + 1 are read. */
function keyedTo(db: DatabaseSync, rows: NamedRow[]): NamedRow[] {
  const have = new Set(rows.map(row => `${row.tbl}:${row.rowid}`)), keyed: NamedRow[] = [];
  for (const row of rows) if (row.tbl === "memory_records") for (const tbl of KEYED_TO_RECORD) {
    if (keyed.length > SET_ASIDE_STEP_MAX) return keyed;
    for (const hit of db.prepare(`SELECT k.rowid AS r FROM memory_records r JOIN ${quote(tbl)} k ON k.record_id=r.id AND k.record_version=r.version WHERE r.rowid=? LIMIT ?`).all(row.rowid, SET_ASIDE_STEP_MAX + 1 - keyed.length)) {
      const key = `${tbl}:${Number(hit.r)}`; if (!have.has(key)) { have.add(key); keyed.push({ tbl, rowid: Number(hit.r) }); }
    }
  }
  return keyed;
}

/** One step: copy the named rows (and the records they refuse) to the place and commit, then delete exactly those rows in one transaction of
 * messages.db with foreign keys off (no cascade: the next run's walk names what they orphaned). Returns the rows moved; 0 when rule 2 forbids it (the caller holds).
 * Throws on a full disk or a busy file: the queue tries later; rows already copied are not written twice. */
export function setAsideRows(db: DatabaseSync, code: string, named: NamedRow[], options: { placePath?: string | null } = {}): number {
  if (!movable(named)) return 0;
  // the step stays within SET_ASIDE_STEP_MAX (Astra 37089b8beb, eb9ce71c59): each named row brings the record it refuses (rule 3) and each record its
  // details and learning events (Keep/Undo append those without bound). While that overflows, the step takes the first half of the named rows; one
  // named row whose record still overflows moves only its learning events this step, while the record is still in its table (so withheldFromPlace still
  // reads it) and before its one details row, and the next run moves the record with what is left
  let take = named.length, rows: NamedRow[];
  for (;;) {
    rows = withRecordsTheyRefuse(db, named.slice(0, take));
    const keyed = keyedTo(db, rows);
    if (rows.length + keyed.length <= SET_ASIDE_STEP_MAX) { rows.push(...keyed); break; }
    if (take > 1) { take = Math.ceil(take / 2); continue; }
    rows = keyed.filter(row => row.tbl === "memory_learning_events").slice(0, SET_ASIDE_STEP_MAX); break;
  }
  if (!movable(rows)) return 0;
  const path = options.placePath ?? setAsidePlacePath();
  if (!path) return 0;
  const bodies = rows.map(row => ({ ...row, body: db.prepare(`SELECT * FROM ${quote(row.tbl)} WHERE rowid=?`).get(row.rowid) as Record<string, unknown> | undefined }))
    .filter((row): row is NamedRow & { body: Record<string, unknown> } => row.body !== undefined)
    .map(row => ({ tbl: row.tbl, rowid: row.rowid, body: bodyOf(row.body), withheld: withheldFromPlace(db, row.tbl, row.body) }));
  if (!bodies.length) return 0;
  const place = openSetAsidePlace(path);
  try {
    place.exec("BEGIN IMMEDIATE");
    try {
      const seen = place.prepare("SELECT 1 FROM set_aside WHERE tbl=? AND row_id=? AND body=?");
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES(?,?,?,?)");
      for (const row of bodies) if (!row.withheld && !seen.get(row.tbl, row.rowid, row.body)) put.run(code, row.tbl, row.rowid, row.body);
      place.exec("COMMIT");
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
  // the copy has committed: now, and only now, the rows leave their tables (within the background budget: a held lock is "try later"). A row whose body
  // changed since it was copied is not the row in the place: the step is refused and the caller holds.
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    beginBackground(db, "integrity-set-aside");
    try {
      for (const row of bodies) {
        const now = db.prepare(`SELECT * FROM ${quote(row.tbl)} WHERE rowid=?`).get(row.rowid) as Record<string, unknown> | undefined;
        if (!now || bodyOf(now) !== row.body) throw new Error("MEMORY_SET_ASIDE_ROW_CHANGED");
        db.prepare(`DELETE FROM ${quote(row.tbl)} WHERE rowid=?`).run(row.rowid);
      }
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { db.exec("PRAGMA foreign_keys=ON"); }
  setAsideRun(db).moved = true;
  return bodies.length;
}
