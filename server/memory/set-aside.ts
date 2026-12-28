// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 (_small/DESIGN-MEMHOLD-1026.md r5 section 2, MAIN-RULING :22096): the owner's Set aside button. A held pass names the rows that fail its own
// test; in the state only the owner's press writes (integrity-state.ts setAsideRequested) each such row is copied whole into ONE place,
// memory-set-aside.db beside messages.db, and only after that copy has committed is it deleted from its table. Nothing is deleted that is not in the
// place first (a kill between the two leaves it in both), except a row a forget or deletion already refused (withheldFromPlace). The pass then
// runs again from the first phase and memory comes back only when a whole run moves nothing. Owners: this module, the press and the step = q1026-memhold-build; the words = Sean (:21894); rulings = MAIN.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { containsForgottenPhrase, forgetRows } from "./forgotten-phrases.ts";
import { rowChecks } from "./schema.ts";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beginBackground } from "../db-busy.ts";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { openSqlite } from "../sqlite-open.ts";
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
interface RunFacts { moved: boolean; runs: number; perSetAsideRow: number | null; copied?: true; finishedAt?: number }
const facts = new WeakMap<object, RunFacts>();
export function setAsideRun(db: object): RunFacts {
  let value = facts.get(db); if (!value) facts.set(db, value = { moved: false, runs: 0, perSetAsideRow: null }); return value;
}
export function resetSetAsideRun(db: object): void { facts.set(db, { moved: false, runs: 0, perSetAsideRow: null }); }
export function setAsideFinishedAt(db: object): number | undefined { return facts.get(db)?.finishedAt; }

let placeDir: string | null = null, placeDb: DatabaseSync | null = null;
/** The data folder the place lives in, and its messages.db connection (set by the server's database open). */
export function setSetAsidePlaceDir(dir: string, db?: DatabaseSync): void { placeDir = dir; placeDb = db ?? null; }

// H100 step back to 1.0.25 (MAIN-RULING 2026-12-16T10:33:51Z item 4): 1.0.25 does not know memory-set-aside.db, so its backup leaves the file
// out. Every row of the place is therefore also a row of transcript_index_state in messages.db (the table 1.0.25 carries and ignores by name,
// as sender-subject-store.ts): name = SET_ASIDE_KEY + JSON [code, tbl, row_id, body]. It is written in the transaction that deletes the source
// rows (setAsideRows), removed by the same matcher that removes a place row (cleanSetAside, also for another folder's place when its messages.db
// is given: a restore's candidate), and at the open (syncSetAsideAtOpen) a place that is gone is made again from these rows, except a row a
// forget or deletion since refuses (withheldFromPlace: also one 1.0.25 deleted), while an existing place's rows are copied here (an earlier
// 1.0.26 build's place).
export const SET_ASIDE_KEY = "set_aside_1026:";
const SET_ASIDE_END = "set_aside_1026;";
const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";
type PlaceRow = { code: unknown; tbl: unknown; row_id: unknown; body: unknown };
const mirrorName = (row: PlaceRow) => SET_ASIDE_KEY + JSON.stringify([row.code ?? null, row.tbl ?? null, row.row_id ?? null, row.body ?? null]);
function mirrorOf(name: string): PlaceRow { const [code, tbl, row_id, body] = JSON.parse(name.slice(SET_ASIDE_KEY.length)) as unknown[]; return { code, tbl, row_id, body }; }
/** The messages.db of the place in `dir` (only the server's own folder has one). */
function mirrorDb(dir: string | null): DatabaseSync | null { return placeDb && dir !== null && dir === placeDir && placeDb.isOpen ? placeDb : null; }
function mirrorNames(db: DatabaseSync): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transcript_index_state'").get()) return [];
  return (db.prepare("SELECT name FROM transcript_index_state WHERE name>=? AND name<?").all(SET_ASIDE_KEY, SET_ASIDE_END) as Array<{ name: string }>).map(row => String(row.name));
}
function putMirror(db: DatabaseSync, rows: PlaceRow[]): void {
  if (!rows.length) return;
  db.exec(STATE_DDL);
  const put = db.prepare("INSERT OR IGNORE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)");
  for (const row of rows) put.run(mirrorName(row));
}
/** A place row a forget or deletion since refuses (withheldFromPlace, as a step would not copy it now). */
function refusedNow(db: DatabaseSync, row: PlaceRow): boolean {
  let body: Record<string, unknown> = {}; try { body = JSON.parse(String(row.body)); } catch { /* no fields */ }
  return withheldFromPlace(db, String(row.tbl), body);
}
/** The place rows refused now (refusedNow), and with each refused record the rows keyed to it (KEYED_TO_RECORD): the record is in the place, not
 * its table, so withheldFromPlace cannot read it through them (Astra on 299cf7351e: a bot deleted under 1.0.25 left its records' details). */
function refusedAtOpen(db: DatabaseSync, rows: PlaceRow[]): Set<PlaceRow> {
  const gone = new Set(rows.filter(row => refusedNow(db, row)));
  const fields = (row: PlaceRow): Record<string, unknown> => { try { return JSON.parse(String(row.body)) as Record<string, unknown>; } catch { return {}; } };
  const key = (id: unknown, version: unknown) => JSON.stringify([id ?? null, version ?? null]);
  // a record whose evidence row in the place is refused (its source deleted or denied) is refused too, as withheldFromPlace refuses a record by
  // its live evidence (Astra on d55eb22daa: a conversation deleted under 1.0.25 left the record and details its evidence was set aside with)
  const records = new Set([...gone].flatMap(row => row.tbl === "memory_records" ? [key(fields(row).id, fields(row).version)]
    : row.tbl === "memory_evidence" ? [key(fields(row).record_id, fields(row).record_version)] : []));
  // a copy (settings.ts promote: a memory_derivations row refuses its CHILD, withRecordsTheyRefuse) whose parent a forget since tombstones or that
  // is itself refused here goes too, as Forget's closure follows derivations (forget.ts FORGET_CLOSURE_SQL); 1.0.25's forget tombstones the parent
  // only (ARB stepback25 on 656f18dfc7: the copied record stayed in the place and its mirror). The edge is read from the place or the live table.
  const placed = new Map(rows.filter(row => row.tbl === "memory_records").map(row => [key(fields(row).id, fields(row).version), fields(row)]));
  // a duplicate on the bytes of a record the owner forgot (the closure's arm S, memory-revocation.ts SAME_BYTES: the forgotten record's own
  // evidence, which stays in its table) goes too; 1.0.25's closure reads the live table only (Astra on 237a39221a)
  const forgottenSpans = db.prepare(`SELECT e.record_id, e.source_id, e.source_revision, e.start_byte, e.end_byte FROM memory_tombstones t JOIN memory_evidence e
    ON e.record_id=t.target_id AND (t.revision IS NULL OR t.revision=e.record_version) WHERE t.target_type='record' AND t.reason='owner-forget'`).all() as unknown as Array<Span & { record_id: string }>;
  if (forgottenSpans.length) for (const row of rows) {
    const evidence = fields(row), kind = placed.get(key(evidence.record_id, evidence.record_version))?.kind;
    if (row.tbl === "memory_evidence" && kind !== "checkpoint" && kind !== "source" && forgottenSpans.some(span => span.record_id !== evidence.record_id && onSpans(evidence, [span])))
      records.add(key(evidence.record_id, evidence.record_version));
  }
  const edges = rows.filter(row => row.tbl === "memory_derivations").map(row => fields(row));
  for (const child of placed.values()) edges.push(...db.prepare("SELECT parent_id, parent_version, child_id, child_version FROM memory_derivations WHERE child_id=? AND child_version=?").all((child.id ?? null) as string, (child.version ?? null) as number) as Array<Record<string, unknown>>);
  // a live parent the reader refuses takes its copy with it too: missing (and not in the place), deleted, tombstoned, or refused by what it rests
  // on (a source 1.0.25 forgot or deleted, a denied scope or bot: withheldFromPlace), and so does any such live ancestor above it, as
  // replay-lineage.ts derivationAncestryCurrentWork walks the edge chain (same exception, an owner's correction's own edge; a chain too long to
  // judge does not stand) and index-reader.ts DIRECT_ANCESTRY reads the first edge (OPUS-RV stepback25 on dc04e4383e, Astra on 1e5103dbda)
  const tombstoned = (id: unknown, version: unknown) => Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1").get((id ?? null) as string, (version ?? null) as number));
  const parentGone = (edge: Record<string, unknown>) => {
    const seen = new Set<string>(), todo = [edge];
    for (let next = todo.pop(); next; next = todo.pop()) {
      const parent = key(next.parent_id, next.parent_version);
      if (seen.has(parent)) continue;
      seen.add(parent);
      if (seen.size > 256 || records.has(parent) || tombstoned(next.parent_id, next.parent_version)) return true;
      // a parent in the place is judged there (its own edges are in `edges`)
      if (placed.has(parent)) continue;
      const live = db.prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get((next.parent_id ?? null) as string, (next.parent_version ?? null) as number) as Record<string, unknown> | undefined;
      if (!live || live.state === "deleted" || withheldFromPlace(db, "memory_records", live)) return true;
      for (const up of db.prepare("SELECT parent_id, parent_version, child_id, child_version FROM memory_derivations WHERE child_id=? AND child_version=?").all(live.id as string, live.version as number) as Array<Record<string, unknown>>)
        if (!(live.assertion === "owner-statement" && String(live.supersedes_id ?? "") === up.parent_id)) todo.push(up);
    }
    return false;
  };
  // an owner's correction's own history edge refuses nothing (withRecordsTheyRefuse)
  const correction = (edge: Record<string, unknown>) => { const child = placed.get(key(edge.child_id, edge.child_version)) ?? db.prepare("SELECT assertion, supersedes_id FROM memory_records WHERE id=? AND version=?").get((edge.child_id ?? null) as string, (edge.child_version ?? null) as number) as Record<string, unknown> | undefined;
    return child?.assertion === "owner-statement" && String(child.supersedes_id ?? "") === edge.parent_id; };
  for (let grew = true; grew;) {
    grew = false;
    for (const edge of edges) { const child = key(edge.child_id, edge.child_version); if (!records.has(child) && !correction(edge) && parentGone(edge)) { records.add(child); grew = true; } }
  }
  for (const row of rows) if (row.tbl === "memory_derivations" && records.has(key(fields(row).child_id, fields(row).child_version))) gone.add(row);
  for (const row of rows) if (row.tbl === "memory_evidence" && records.has(key(fields(row).record_id, fields(row).record_version))) gone.add(row);
  if (records.size) for (const row of rows) if (row.tbl === "memory_records" && records.has(key(fields(row).id, fields(row).version))) gone.add(row);
  if (records.size) for (const row of rows) if (KEYED_TO_RECORD.includes(String(row.tbl)) && records.has(key(fields(row).record_id, fields(row).record_version))) gone.add(row);
  return gone;
}
/** At the open, in one savepoint of messages.db: the place and its mirror rows are made whole again (see SET_ASIDE_KEY). A read-only start does nothing. */
export function syncSetAsideAtOpen(db: DatabaseSync, dir = placeDir): void {
  const path = setAsidePlacePath(dir);
  if (!path) return;
  if (existsSync(path)) {
    // a row a deletion since refuses (also one 1.0.25 made with this place in the folder) leaves the place and its row here first (Astra on 33f001de07)
    const place = openSetAsidePlace(path);
    let rows: PlaceRow[];
    try {
      const all = place.prepare("SELECT id, code, tbl, row_id, body FROM set_aside").all() as Array<PlaceRow & { id: number }>, drop = place.prepare("DELETE FROM set_aside WHERE id=?");
      const refused = refusedAtOpen(db, all), gone = all.filter(row => refused.has(row));
      if (gone.length) { place.exec("BEGIN IMMEDIATE"); try { for (const row of gone) drop.run(row.id); place.exec("COMMIT"); } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; } }
      rows = all.filter(row => !gone.includes(row));
      if (gone.length) { const unmirror = db.prepare("DELETE FROM transcript_index_state WHERE name=?"); for (const row of gone) unmirror.run(mirrorName(row)); }
    } finally { place.close(); }
    beginWrite(db, "set_aside_1026");
    try { putMirror(db, rows); endWrite(db, "set_aside_1026"); }
    catch (error) { undoWrite(db, "set_aside_1026"); throw error; }
    return;
  }
  const names = mirrorNames(db);
  if (!names.length) return;
  const asRows = names.map(mirrorOf), refusedRows = refusedAtOpen(db, asRows), refused = names.filter((_name, i) => refusedRows.has(asRows[i]!));
  if (refused.length) { const drop = db.prepare("DELETE FROM transcript_index_state WHERE name=?"); for (const name of refused) drop.run(name); }
  const kept = names.filter(name => !refused.includes(name));
  if (!kept.length) return;
  const place = openSetAsidePlace(path);
  try {
    place.exec("BEGIN IMMEDIATE");
    try {
      const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES(?,?,?,?)");
      for (const name of kept) { const row = mirrorOf(name); put.run(row.code as string | null, row.tbl as string | null, row.row_id as number | null, row.body as string | null); }
      place.exec("COMMIT");
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
}
export function setAsidePlacePath(dir = placeDir): string | null { return dir ? join(dir, SET_ASIDE_FILE) : null; }

function beginSetAsidePlace(path: string): DatabaseSync {
  const place = openSqlite(path, { timeout: 0 });
  try {
    place.exec("PRAGMA secure_delete=ON");
    // Include first-use schema writes in the same commit as the rows.
    place.exec("BEGIN IMMEDIATE");
    place.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
    // A background step checks one row's earlier copies and yields on a busy file.
    place.exec("CREATE INDEX IF NOT EXISTS set_aside_row ON set_aside(tbl, row_id)");
    return place;
  } catch (error) {
    place.close();
    throw error;
  }
}
/** Whether the place holds a record of exactly this id (a forget of an id with no live row, forget.ts). */
export function setAsideRecordExists(id: string): boolean {
  const path = setAsidePlacePath(), place = path && existsSync(path) ? openSqlite(path, { readOnly: true }) : null;
  if (!place) return false;
  try { return Boolean(place.prepare("SELECT 1 FROM set_aside WHERE tbl='memory_records' AND json_extract(body,'$.id')=? LIMIT 1").get(id)); } finally { place.close(); }
}
/** The place on its own handle, no transaction open (the open-time sync, syncSetAsideAtOpen, begins its own when it writes). */
export function openSetAsidePlace(path: string): DatabaseSync {
  const place = openSqlite(path, { timeout: 0 });
  try {
    place.exec("PRAGMA secure_delete=ON");
    place.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
    place.exec("CREATE INDEX IF NOT EXISTS set_aside_row ON set_aside(tbl, row_id)");
    return place;
  } catch (error) { place.close(); throw error; }
}
/** Whether a cleanSetAside of the server's own folder has anything to match: a place, or the rows of one that is gone. */
export function setAsideHeld(): boolean { const mirror = mirrorDb(placeDir); return setAsidePlaceExists() || Boolean(mirror && mirrorNames(mirror).length); }
export function setAsidePlaceExists(dir = placeDir): boolean { const path = setAsidePlacePath(dir); return path !== null && existsSync(path); }
/** Whether `dir`'s messages.db keeps set-aside rows (SET_ASIDE_KEY): a 1.0.25 restore leaves no place file but these rows make it again at the open.
 *  A file that cannot be read counts as keeping them (fail closed). */
export function setAsideRowsKept(dir: string): boolean {
  const file = join(dir, "messages.db");
  if (!existsSync(file)) return false;
  try { const db = openSqlite(file, { readOnly: true }); try { return mirrorNames(db).length > 0; } finally { db.close(); } } catch { return true; }
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
function bodyOf(row: Record<string, unknown>): string {
  return JSON.stringify(row, (_key, value) => typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? { b: Buffer.from(value).toString("hex") } : value);
}

/** Rule 3: a row that carries a refusal of a record takes that record version with it (same copy, same delete). memory_evidence and
 * memory_checkpoint_members name the record version they refuse; a memory_derivations row refuses its CHILD (index-reader.ts DIRECT_ANCESTRY), except an
 * owner's correction's own history edge; a memory_record_details row carries the record's partition and provisional gates. */
export function withRecordsTheyRefuse(db: DatabaseSync, named: NamedRow[]): NamedRow[] {
  const out = new Map<string, NamedRow>();
  const add = (row: NamedRow) => out.set(`${row.tbl}:${row.rowid}`, row);
  // W16 (MAIN-RULING :34303): a source version leaves with the rows keyed to it (its evidence, whose records follow below, and its jobs); left
  // behind they are orphans that the strict step back to 1.0.25 refuses (schema.ts downgradeMemorySchema). At most SET_ASIDE_STEP_MAX + 1 each.
  const rows: NamedRow[] = [];
  for (const row of named) {
    rows.push(row);
    if (row.tbl === "memory_source_versions") for (const tbl of ["memory_evidence", "memory_jobs"])
      for (const hit of db.prepare(`SELECT k.rowid AS r FROM memory_source_versions v JOIN ${quote(tbl)} k ON k.source_id=v.source_id AND k.source_revision=v.revision
        WHERE v.rowid=? LIMIT ?`).all(row.rowid, SET_ASIDE_STEP_MAX + 1)) rows.push({ tbl, rowid: Number(hit.r) });
  }
  for (const row of rows) {
    add(row);
    const child = row.tbl === "memory_derivations";
    if (!child && row.tbl !== "memory_evidence" && row.tbl !== "memory_checkpoint_members" && row.tbl !== "memory_record_details") continue;
    const on = child
      ? "r.id=k.child_id AND r.version=k.child_version AND NOT (r.assertion='owner-statement' AND COALESCE(r.supersedes_id,'')=k.parent_id)"
      : "r.id=k.record_id AND r.version=k.record_version";
    const hit = db.prepare(`SELECT r.rowid AS r FROM ${quote(row.tbl)} k JOIN memory_records r ON ${on} WHERE k.rowid=?`).get(row.rowid);
    if (hit) add({ tbl: "memory_records", rowid: Number(hit.r) });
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

/** The keys and every record derived from them in messages.db, at any depth: a run stopped between its steps leaves a copy in the place while its
 * edge is still in messages.db, so the place alone cannot hand the copy on (arb-sr07-r2 case 2). Record ids, every version, as the keys are. A source
 * key also brings the sources of its bring-in copies (memory_source_origins): a copy brought in from a message has its own source and no derivation
 * edge, so its set-aside rows name neither the message nor its source (ASTRA :28698); and the records resting on that source, so a descendant set aside
 * alone while the copy stays live is reached through the copy (interrupted split, ASTRA r43). */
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
export function cleanSetAside(keys: Iterable<string | null | undefined> | (() => Iterable<string | null | undefined>), options: { restored?: DatabaseSync; words?: (text: string) => boolean; inReach?: (tbl: string, row: Record<string, unknown>, rowId: number, body: string) => boolean; dir?: string | null; spans?: readonly Span[]; keep?: (tbl: string, row: Record<string, unknown>) => boolean; at?: { source: string; revision: number }; db?: DatabaseSync; committed?: () => void } = {}): number {
  // `db`: the messages.db of `dir` when it is not the server's own folder (a restore's candidate), so its mirror rows are matched too
  const dir = options.dir === undefined ? placeDir : options.dir, path = setAsidePlacePath(dir), mirror = options.db ?? mirrorDb(dir);
  // the mirror rows (SET_ASIDE_KEY) are matched as place rows, so a row whose place is gone (a 1.0.25 restore) is forgotten all the same
  const mirrored = mirror ? mirrorNames(mirror) : [];
  if (!path || (!existsSync(path) && !mirrored.length)) return 0;
  // keys are read only when there is a place (a deletion with no place reads nothing more than before)
  const wanted = new Set([...typeof keys === "function" ? keys() : keys].filter((key): key is string => typeof key === "string" && key.length > 0));
  if (!wanted.size && !options.restored && !options.words && !options.spans?.length) return 0;
  // no place file (only mirror rows): an empty stand-in, so none is made here and the next open still makes it again from the rows left
  const place = beginSetAsidePlace(existsSync(path) ? path : ":memory:");
  try {
    try {
      const placed = (place.prepare("SELECT id, code, tbl, row_id, body FROM set_aside").all() as Array<PlaceRow & { id: number }>).map(row => ({ id: row.id as number | null, name: mirrorName(row), tbl: String(row.tbl), row_id: Number(row.row_id), body: String(row.body) }));
      const inPlace = new Set(placed.map(row => row.name));
      const rows = [...placed, ...mirrored.filter(name => !inPlace.has(name)).map(name => { const row = mirrorOf(name); return { id: null, name, tbl: String(row.tbl), row_id: Number(row.row_id), body: String(row.body) }; })]
        .map((row, id) => { let body: Record<string, unknown> = {}; try { body = JSON.parse(row.body); } catch { /* matched by text only */ } return { ...row, place: row.id, id, parsed: body, strings: stringsOf(body) }; });
      // a row keyed to a record (its details, receipts) carries no scope: it is in a forget's reach as its set-aside record is (ASTRA r3 design pass 2)
      const scopeOf = new Map(rows.filter(row => row.tbl === "memory_records").map(row => [row.parsed.id, row.parsed.scope_id]));
      const gone = new Set<number>();
      for (let grew = true; grew;) {
        grew = false;
        for (const row of rows) {
          if (gone.has(row.id)) continue;
          // (words) only a row in the forget's reach is matched by its words: a forget asked of one bot leaves another bot's rows (SR07 FABLE :22415 H2 M-a)
          const byWords = options.words && (options.inReach?.(row.tbl, row.parsed.scope_id === undefined && scopeOf.has(row.parsed.record_id) ? { ...row.parsed, scope_id: scopeOf.get(row.parsed.record_id) } : row.parsed, row.row_id, row.body) ?? true) ? options.words : null;
          // (at) a source Forget at one revision: evidence on another revision of that source is not named by the source id (q1026-skiprow r3 R4)
          const otherRevision = options.at && row.tbl === "memory_evidence" && row.parsed.source_id === options.at.source && Number(row.parsed.source_revision) !== options.at.revision;
          const byKey = row.strings.some(text => wanted.has(text) && !(otherRevision && text === options.at!.source));
          if (!(options.restored && withheldFromPlace(options.restored, row.tbl, row.parsed)) && !byKey && !row.strings.some(text => byWords?.(text) ?? false) && !(row.tbl === "memory_evidence" && onSpans(row.parsed, options.spans))) continue;
          gone.add(row.id);
          // a record a key names (a deleted bot's scope, a deleted chat) hands its own id on to its derivation edges and so to their children: a bot
          // scope's promoted copy has no evidence to name it (ASTRA :28610). A record matched only by words or a refusal does not: a version ended
          // alone keeps the owner's later edit (W17)
          for (const column of [...HANDS_ON[row.tbl] ?? [], ...row.tbl === "memory_records" && byKey ? ["id"] : []]) { const id = row.parsed[column]; if (typeof id === "string" && !wanted.has(id)) { wanted.add(id); grew = true; } }
        }
      }
      // (keep) a matched row still hands on, but stays until the caller's own commit is durable (from q1026-t13ports 4d4bf85c77)
      const drop = place.prepare("DELETE FROM set_aside WHERE id=?"), unmirror = mirror?.prepare("DELETE FROM transcript_index_state WHERE name=?");
      let removed = 0;
      for (const row of rows) if (gone.has(row.id) && !options.keep?.(row.tbl, row.parsed)) {
        if (row.place !== null) removed += Number(drop.run(row.place).changes);
        if (mirrored.length) {
          const changes = unmirror?.run(row.name).changes;
          // A standalone mirror write commits here. An enclosing messages.db transaction has its own signal.
          if (changes && !mirror?.isTransaction) options.committed?.();
        }
      }
      place.exec("COMMIT");
      if (removed) options.committed?.();
      return gone.size;
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
}

/** SR07 r5 one order (CHECKLIST.md 9abee70f94d0 :76 step 2): the link tables hold only ids, versions and byte offsets (schema.ts:103-113). A matched
 * row of these stays in the place (cleanSetAside `keep`) until the record tombstones its removal commits make the core removal durable. */
const LINKS: Record<string, readonly [string, string]> = { memory_evidence: ["record_id", "record_version"], memory_derivations: ["child_id", "child_version"], memory_checkpoint_members: ["record_id", "record_version"] };
/** The record version a kept link row names (the one it hands on), or null for any other table. */
export function linkedVersion(tbl: string, row: Record<string, unknown>): { id: string; version: number } | null {
  const columns = LINKS[tbl], id = columns && row[columns[0]], version = columns && Number(row[columns[1]]);
  return typeof id === "string" && id && Number.isSafeInteger(version) ? { id, version: version as number } : null;
}
/** The boundary (CHECKLIST :76 step 5, N7): kept link rows whose record version the ledger has tombstoned leave the place, once the removal step
 *  has removed that version's notes. Only link rows; a row that holds words is never touched here. No place: nothing to do. */
export function dropRemovedLinks(ledger: DatabaseSync, dir = placeDir): number {
  const path = setAsidePlacePath(dir);
  if (!path || !existsSync(path)) return 0;
  const gone = ledger.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1");
  const place = beginSetAsidePlace(path);
  try {
    try {
      // its mirror row (SET_ASIDE_KEY) goes with it, so the next open does not make the link row again
      const drop = place.prepare("DELETE FROM set_aside WHERE id=?"), mirror = mirrorDb(dir), unmirror = mirror?.prepare("DELETE FROM transcript_index_state WHERE name=?");
      let dropped = 0;
      for (const row of place.prepare(`SELECT id, code, tbl, row_id, body FROM set_aside WHERE tbl IN (${Object.keys(LINKS).map(t => `'${t}'`).join(",")})`).all() as Array<PlaceRow & { id: number; tbl: string; body: string }>) {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(row.body); } catch { continue; }
        const named = linkedVersion(row.tbl, parsed);
        if (named && gone.get(named.id, named.version)) { drop.run(row.id); unmirror?.run(mirrorName(row)); dropped++; }
      }
      place.exec("COMMIT");
      return dropped;
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
}

/** The record ids one family's membership rows in the place name (they left with their records, LEAVES_WITH_RECORD). The family Forget reads them
 * before its place cleanup takes them and tombstones those no live membership names, so a restore of a backup made before the press ends them too
 * (restore.ts affectedSql; ASTRA q1026-t13ports 9bb2f8fd71 pass 2, MAIN-RULING :30758). Only membership rows are read (the tbl index), of this family.
 * No place: none. A place that cannot be read throws: the Forget is refused and has written nothing. */
export function setAsideFamilyMembers(familyId: string, dir: string | null = placeDir): string[] {
  const path = setAsidePlacePath(dir);
  if (!path || !existsSync(path)) return [];
  // one read, no transaction of its own (no commit site: server/memory/testing/commit-sites.txt)
  const place = openSqlite(path, { readOnly: true, timeout: 0 });
  try {
    return (place.prepare("SELECT DISTINCT json_extract(body,'$.record_id') AS id FROM set_aside WHERE tbl='memory_checkpoint_members' AND json_valid(body) AND json_extract(body,'$.family_id')=?")
      .all(familyId) as Array<{ id: unknown }>).flatMap(row => typeof row.id === "string" && row.id ? [row.id] : []);
  } finally { place.close(); }
}

/** Drops one family's membership rows from the place once the family Forget that tombstoned their records has committed (setAsideFamilyMembers). The
 * rows hold ids and handles, no words: kept through that commit, a crash before it leaves them for the retry to read again (ASTRA q1026-t13ports
 * 9116f6aacb pass 1, MAIN-RULING :30803). No place: nothing to do. */
export function dropSetAsideFamilyMembers(familyId: string, dir: string | null = placeDir): void {
  const path = setAsidePlacePath(dir);
  if (!path || !existsSync(path)) return;
  // one autocommit DELETE (no commit site), freed pages zeroed as every place write does
  const place = openSqlite(path, { timeout: 0 });
  try {
    place.exec("PRAGMA secure_delete=ON");
    place.prepare("DELETE FROM set_aside WHERE tbl='memory_checkpoint_members' AND json_valid(body) AND json_extract(body,'$.family_id')=?").run(familyId);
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
  const version = (value: unknown) => typeof value === "number" || typeof value === "bigint" ? value : null;
  const recordGone = (id: string, revision: unknown) => Boolean(db.prepare(`SELECT 1 FROM memory_tombstones
    WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?) LIMIT 1`).get(id, version(revision)));
  // Check tombstones even for a missing source. A pending branch change hides a source but forgets nothing.
  const sourceGone = (id: string, revision: unknown) => Boolean(db.prepare(`SELECT 1 FROM memory_tombstones
    WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)
    UNION ALL SELECT 1 FROM memory_sources s WHERE s.id=? AND (s.state='deleted' OR ${DENIED_PLACE("s")} OR ${BROUGHT_FROM_GONE("s")})
    LIMIT 1`).get(id, version(revision), id));
  {
    const thread = str(body.thread_id), scope = str(body.scope_id), bot = str(body.bot_id), source = str(body.source_id);
    const record = tbl === "memory_records" ? str(body.id) : str(body.record_id);
    if (thread && threadDenied(db, thread)) return true;
    if (scope && db.prepare("SELECT 1 FROM memory_deny WHERE kind='scope' AND id=?").get(scope)) return true;
    if (bot && db.prepare("SELECT 1 FROM memory_scopes s JOIN memory_deny d ON d.kind='scope' AND d.id=s.id WHERE s.kind='bot' AND s.owner_key=? LIMIT 1").get(bot)) return true;
    if (source && sourceGone(source, tbl === "memory_source_versions" ? body.revision : body.source_revision)) return true;
    if (record && recordGone(record, tbl === "memory_records" ? body.version : body.record_version)) return true;
    // a row keyed to a record (its details' entities, a learning event's detail) is withheld with its record: it leaves in the same step
    // (setAsideRows) and is never copied alone
    if (KEYED_TO_RECORD.includes(tbl) && record) { const own = db.prepare("SELECT id,version,scope_id FROM memory_records WHERE id=? AND version=?").get(record, (body.record_version as number) ?? null) as Record<string, unknown> | undefined; if (own && withheldFromPlace(db, "memory_records", own)) return true; }
    if (tbl === "memory_records" && record) {
      // A cross-scope copy may have no evidence of its own. An owner's edit or correction leaves with its parent (withDescendants), so the walk
      // crosses its edge too ('soft'): a parent resting on a deleted, denied or forgotten source still withholds it (a pending chat deletion,
      // ASTRA r39 pass 2), while a version ended alone (a line Forget's per-version tombstone) does not end the owner's later words
      const lineage = db.prepare(`WITH RECURSIVE kin(id,version,soft) AS (
        SELECT ?,?,0 UNION SELECT d.parent_id,d.parent_version,max(k.soft,c.assertion='owner-statement' AND COALESCE(c.supersedes_id,'')=d.parent_id) FROM kin k
        JOIN memory_derivations d ON d.child_id=k.id AND d.child_version=k.version
        JOIN memory_records c ON c.id=k.id AND c.version=k.version)
        SELECT k.id,k.version,k.soft,r.state,r.scope_id FROM kin k LEFT JOIN memory_records r ON r.id=k.id AND r.version=k.version LIMIT ?`)
        .all(record, (body.version as number) ?? null, SET_ASIDE_STEP_MAX + 1);
      if (lineage.length > SET_ASIDE_STEP_MAX) throw new Error("MEMORY_SET_ASIDE_ANCESTRY");
      for (const parent of lineage) {
        if (!parent.soft && (parent.state === "deleted" || (parent.id !== record || parent.version !== body.version) && recordGone(String(parent.id), parent.version))) return true;
        // the soft hop skips only a version ended alone ('forgotten-copy'): an owner Forget of the parent ends the edit too, and the paged job may not
        // have reached it yet (FABLE :28606 note 1, restore.ts affectedSql's root rule)
        if (parent.soft && db.prepare(`SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR (revision=? AND reason<>'forgotten-copy')) LIMIT 1`).get(String(parent.id), version(parent.version))) return true;
        if (parent.scope_id && parent.scope_id !== scope && db.prepare("SELECT 1 FROM memory_deny WHERE kind='scope' AND id=?").get(parent.scope_id)) return true;
        for (const hit of db.prepare("SELECT DISTINCT source_id, source_revision FROM memory_evidence WHERE record_id=? AND record_version=?").all(parent.id, parent.version))
          if (sourceGone(String(hit.source_id), hit.source_revision)) return true;
      }
    }
    return false;
  }
}

/** A record's details and learning event rows go with it (same copy, same delete): left behind with foreign keys off they would be orphans a later run
 * copies on their own, the words of a record the step withheld (Astra r4 pass 3, FABLE :22894 H1). So does every derivation edge into it: a run
 * stopped before the next run moved that orphan edge left the copy in the place and its edge in messages.db, a backup then dropped the edge
 * (installation-database-snapshot.ts setAsideUnprovenMemoryRows) and a restore could not hand the copy on from its forgotten parent (ASTRA r37,
 * arb-sr07-r2 case 2). So do the rows that refuse it (its evidence, its checkpoint membership): left behind they were the only link from a source
 * to the copy, and a backup dropped them as orphans (ASTRA r38, MAIN-RULING :28044). At most SET_ASIDE_STEP_MAX + 1 are read. */
const LEAVES_WITH_RECORD: ReadonlyArray<readonly [string, string]> = [...[...KEYED_TO_RECORD, "memory_evidence", "memory_checkpoint_members"].map(tbl => [tbl, "k.record_id=r.id AND k.record_version=r.version"] as const),
  ["memory_derivations", "k.child_id=r.id AND k.child_version=r.version"], ["memory_projection_receipts", "k.record_id=r.id AND k.record_version=r.version"]];
function keyedTo(db: DatabaseSync, rows: NamedRow[], limit: number): NamedRow[] {
  const have = new Set(rows.map(row => `${row.tbl}:${row.rowid}`)), keyed: NamedRow[] = [];
  for (const row of rows) if (row.tbl === "memory_records") for (const [tbl, on] of LEAVES_WITH_RECORD) {
    if (keyed.length > limit) return keyed;
    for (const hit of db.prepare(`SELECT k.rowid AS r FROM memory_records r JOIN ${quote(tbl)} k ON ${on} WHERE r.rowid=? LIMIT ?`).all(row.rowid, limit + 1 - keyed.length)) {
      const key = `${tbl}:${Number(hit.r)}`; if (!have.has(key)) { have.add(key); keyed.push({ tbl, rowid: Number(hit.r) }); }
    }
  }
  return keyed;
}

/** A record also leaves with every edge out of it and that edge's child, at any depth, an owner's edit or correction too: the next run moved the
 * edges as orphans, and a kill or a finished press left the child in messages.db, where the live Forget could not reach it through the absent
 * parent (memory-revocation.ts affect) and a backup dropped its edge (MAIN-RULING :28044, ASTRA r39). In the place the Forget reaches it by the
 * edge (HANDS_ON) or its id. Stops once more than `limit` rows are named. */
function withDescendants(db: DatabaseSync, rows: NamedRow[], limit: number): NamedRow[] {
  const out = new Map(rows.map(row => [`${row.tbl}:${row.rowid}`, row]));
  const queue = rows.filter(row => row.tbl === "memory_records").map(row => row.rowid);
  const walk = db.prepare(`SELECT d.rowid AS d, c.rowid AS c FROM memory_records r JOIN memory_derivations d ON d.parent_id=r.id AND d.parent_version=r.version
    LEFT JOIN memory_records c ON c.id=d.child_id AND c.version=d.child_version WHERE r.rowid=? LIMIT ?`);
  while (queue.length && out.size <= limit) for (const hit of walk.all(queue.shift()!, limit + 1)) {
    out.set(`memory_derivations:${hit.d}`, { tbl: "memory_derivations", rowid: Number(hit.d) });
    if (hit.c !== null && !out.has(`memory_records:${hit.c}`)) { out.set(`memory_records:${hit.c}`, { tbl: "memory_records", rowid: Number(hit.c) }); queue.push(Number(hit.c)); }
  }
  return [...out.values()];
}

/** One step: copy the named rows (and the records they refuse) to the place and commit, then delete exactly those rows in one transaction of
 * messages.db with foreign keys off (no cascade: the next run's walk names what they orphaned). Returns the rows moved; 0 when rule 2 forbids it (the caller holds).
 * Throws on a full disk or a busy file: the queue tries later; rows already copied are not written twice. */
export function setAsideRows(db: DatabaseSync, code: string, named: NamedRow[], limit: number): number {
  if (!movable(named)) return 0;
  // the step stays within the page limit: each named row brings the record it refuses (rule 3) and each record its descendants,
  // details, evidence and learning events (Keep/Undo append those without bound). While that overflows, the step takes the first half of the named rows; one
  // named row whose record still overflows moves only its learning events this step (a timed page), while the record is still in its table (so
  // withheldFromPlace still reads it) and before its one details row, and the next run moves the record with what is left. A family with no learning
  // events left is one indivisible step: it moves whole within the hard limit (SET_ASIDE_STEP_MAX), or moving nothing would hold for good (ASTRA r39
  // pass 3, MAIN-RULING :28177). Over the hard limit it moves nothing and the caller holds.
  let take = named.length, cap = limit, rows: NamedRow[];
  for (;;) {
    rows = withDescendants(db, withRecordsTheyRefuse(db, named.slice(0, take)), cap);
    const keyed = keyedTo(db, rows, cap);
    if (rows.length + keyed.length <= cap) { rows.push(...keyed); break; }
    if (take > 1) { take = Math.ceil(take / 2); continue; }
    const events = keyed.filter(row => row.tbl === "memory_learning_events");
    if (events.length || cap === SET_ASIDE_STEP_MAX) { rows = events.slice(0, limit); break; }
    cap = SET_ASIDE_STEP_MAX;
  }
  if (!movable(rows)) return 0;
  return copyThenDelete(db, code, rows);
}
/** Copies `rows` to the place, then deletes them in one transaction that runs `inTransaction` before its commit (a throw refuses the step). */
function copyThenDelete(db: DatabaseSync, code: string, rows: NamedRow[], inTransaction?: () => void): number {
  const path = setAsidePlacePath();
  if (!path) return 0;
  const bodies = rows.map(row => ({ ...row, body: db.prepare(`SELECT * FROM ${quote(row.tbl)} WHERE rowid=?`).get(row.rowid) as Record<string, unknown> | undefined }))
    .filter((row): row is NamedRow & { body: Record<string, unknown> } => row.body !== undefined)
    .map(row => ({ tbl: row.tbl, rowid: row.rowid, body: bodyOf(row.body), withheld: withheldFromPlace(db, row.tbl, row.body) }));
  if (!bodies.length) return 0;
  const place = beginSetAsidePlace(path);
  try {
    try {
      const put = place.prepare(`INSERT INTO set_aside(code,tbl,row_id,body) SELECT :code,:tbl,:rowid,:body
        WHERE NOT EXISTS (SELECT 1 FROM set_aside WHERE tbl=:tbl AND row_id=:rowid AND body=:body)`);
      for (const { tbl, rowid, body, withheld } of bodies) if (!withheld) put.run({ code, tbl, rowid, body });
      place.exec("COMMIT");
    } catch (error) { try { place.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { place.close(); }
  // the copy has committed: now, and only now, the rows leave their tables (within the background budget: a held lock is "try later"). A row whose body
  // changed since it was copied is not the row in the place: the step is refused and the caller holds.
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    beginBackground(db, "integrity-set-aside", 0, "FULL");
    try {
      for (const row of bodies) {
        const now = db.prepare(`SELECT * FROM ${quote(row.tbl)} WHERE rowid=?`).get(row.rowid) as Record<string, unknown> | undefined;
        if (!now || bodyOf(now) !== row.body) throw new Error("MEMORY_SET_ASIDE_ROW_CHANGED");
        // A later slice (or restart) must still see the refusal after the parent's evidence has gone.
        if (row.withheld && row.tbl === "memory_records") db.prepare(`INSERT INTO memory_tombstones
          SELECT ?, 'record', r.id, r.version, NULL, (SELECT deletion_epoch FROM memory_meta WHERE id=1), 'forgotten-copy', ?
          FROM memory_records r WHERE r.rowid=?
          AND EXISTS (SELECT 1 FROM memory_derivations d WHERE d.parent_id=r.id AND d.parent_version=r.version)
          AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND (t.revision IS NULL OR t.revision=r.version))`)
          .run(randomUUID(), Date.now(), row.rowid);
        db.prepare(`DELETE FROM ${quote(row.tbl)} WHERE rowid=?`).run(row.rowid);
      }
      inTransaction?.();
      // the place's mirror rows (SET_ASIDE_KEY), in the transaction that takes the rows out of their tables (the server's own place only)
      if (path === setAsidePlacePath()) putMirror(db, bodies.filter(row => !row.withheld).map(row => ({ code, tbl: row.tbl, row_id: row.rowid, body: row.body })));
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* rolled back */ } throw error; }
  } finally { db.exec("PRAGMA foreign_keys=ON"); }
  const run = setAsideRun(db);
  run.moved = true;
  if (bodies.some(row => !row.withheld)) run.copied = true;
  return bodies.length;
}
/** SR07 r3 (q1026-skiprow DESIGN.md): the kinds (and tables of a broken reference) whose damage stays inside one record id, which the start check
 * moves to the place by itself; more damaged ids than AUTO_MOVE_MAX (or over a tenth of all) hold as before. */
export const AUTO_MOVE_KINDS: ReadonlySet<string> = new Set(["INVALID_MEMORY_ASSERTION", "INVALID_MEMORY_RECORD_DETAILS", "INVALID_MEMORY_REFERENCE"]);
export const AUTO_MOVE_TABLES: ReadonlySet<string> = new Set(["memory_records", "memory_record_details", "memory_evidence"]);
export const AUTO_MOVE_MAX = 100;
/** A row outside the id that names it (an edge to another id, a checkpoint, a reply that used it, a learning event, a forget in flight): it holds. */
const NAMED_OUTSIDE: ReadonlyArray<readonly [string, string]> = [["memory_derivations", "SELECT 1 FROM memory_derivations WHERE parent_id=?1 AND child_id<>?1 UNION ALL SELECT 1 FROM memory_derivations WHERE child_id=?1 AND parent_id<>?1"],
  ["memory_checkpoint_members", "SELECT 1 FROM memory_checkpoint_members WHERE record_id=?1"], ["memory_disclosure_refs", "SELECT 1 FROM memory_disclosure_refs WHERE kind='record' AND CAST(ref_id AS TEXT)=?1"],
  ["memory_learning_events", "SELECT 1 FROM memory_learning_events WHERE record_id=?1 OR prior_id=?1"], ["memory_tombstones", "SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?1"]];
const FAMILY /* what leaves with a record id: every version and the rows keyed to any of them (an edge within the id included) */: ReadonlyArray<readonly [string, string]> = [["memory_records", "id"], ["memory_record_details", "record_id"], ["memory_evidence", "record_id"], ["memory_projection_receipts", "record_id"], ["memory_derivations", "parent_id"]];

/** Moves every damaged record of the whole file to the place in one step; false (nothing moved, the caller holds): core in use, no store, bound, not closed. */
export function autoMoveDamaged(db: DatabaseSync, code: string, threadsOf: ((botId: string) => readonly string[]) | undefined, inTransaction: () => void): boolean {
  if (!threadsOf || !placeDir || process.env.MURAGE_MEMCORE === "1" || existsSync(join(placeDir, "memcore.db")) /* memcore/door.ts MEMCORE_FILE (not imported: door.ts imports this module) */) return false;
  scrubSetAsideAtStart(db, threadsOf);
  const version = Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version ?? 0);
  // failing rows are counted before ids (over AUTO_MOVE_MAX rows holds), and a row keyed to a missing version is an orphan alone (ASTRA pre-check H2, H3)
  const ids = new Set<string>(), orphans: NamedRow[] = [], idOf = db.prepare("SELECT id FROM memory_records WHERE rowid=?"); let failing = 0;
  for (const check of rowChecks(version)) if (AUTO_MOVE_KINDS.has(check.code) && check.table === "memory_records")
    for (const rowid of check.rows(db, 0, Number.MAX_SAFE_INTEGER, AUTO_MOVE_MAX + 1)) { failing++; ids.add(String(idOf.get(rowid)!.id)); }
  for (const tbl of AUTO_MOVE_TABLES) for (const hit of db.prepare(`PRAGMA foreign_key_check(${tbl})`).iterate() as Iterable<{ rowid: number }>) {
    if (++failing > AUTO_MOVE_MAX) break; const own = db.prepare(`SELECT ${tbl === "memory_records" ? "id, version" : "record_id AS id, record_version AS version"} FROM ${tbl} WHERE rowid=?`).get(hit.rowid)!;
    if (db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=?").get(own.id, own.version)) ids.add(String(own.id)); else orphans.push({ tbl, rowid: Number(hit.rowid) });
  }
  if (!failing || failing > AUTO_MOVE_MAX || ids.size * 10 > Number(db.prepare("SELECT count(DISTINCT id) AS n FROM memory_records").get()!.n)) return false;
  // Source-revision Forget follows the record id in the place, so every backed version must share the same source revision; an evidence row of the
  // id that an earlier start moved alone (an orphan) is in the place and in that Forget's reach too (q1026-skiprow r6)
  const sourceRevisions = db.prepare(`SELECT DISTINCT source_id AS s, source_revision AS r FROM memory_evidence WHERE record_id=?1
    UNION SELECT NULL, NULL FROM memory_records r WHERE r.id=?1 AND NOT EXISTS (
      SELECT 1 FROM memory_evidence e WHERE e.record_id=r.id AND e.record_version=r.version)`);
  const placePath = setAsidePlacePath(), place = placePath && existsSync(placePath) ? openSqlite(placePath, { readOnly: true }) : null;
  try {
    const placed = place?.prepare("SELECT DISTINCT json_extract(body,'$.source_id') AS s, json_extract(body,'$.source_revision') AS r FROM set_aside WHERE tbl='memory_evidence' AND json_extract(body,'$.record_id')=?");
    const revisions = (id: string) => new Set([...sourceRevisions.all(id), ...placed?.all(id) ?? []].map(row => JSON.stringify([row.s, row.r === null ? null : Number(row.r)])));
    if ([...ids].some(id => revisions(id).size > 1)) return false;
    // a derivation row in the place from another record hands this whole id on to that record's Forget, every version, though it names one (set-aside.ts:166, q1026-skiprow r7)
    const placedParent = place?.prepare(`SELECT 1 FROM set_aside WHERE tbl='memory_derivations'
      AND json_extract(body,'$.child_id')=?1 AND json_extract(body,'$.parent_id')<>?1 LIMIT 1`);
    if ([...ids].some(id => placedParent?.get(id))) return false;
  } finally { place?.close(); }
  const outside = NAMED_OUTSIDE.filter(([tbl]) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(tbl)).map(([, sql]) => db.prepare(sql));
  const closed = () => ![...ids].some(id => outside.some(query => query.get(id))); if (!closed()) return false;
  const rows = new Map(orphans.map(row => [`${row.tbl}:${row.rowid}`, row]));
  for (const id of ids) for (const [tbl, column] of FAMILY) for (const hit of db.prepare(`SELECT rowid AS r FROM ${tbl} WHERE ${column}=?`).all(id)) rows.set(`${tbl}:${hit.r}`, { tbl, rowid: Number(hit.r) });
  // the delete re-reads every body (copyThenDelete) and the ids' closure: a write since the read refuses the step, and the caller holds
  return copyThenDelete(db, code, [...rows.values()], () => { if (!closed()) throw new Error("MEMORY_SET_ASIDE_ROW_CHANGED"); inTransaction(); }) > 0;
}
/** At every start with a place and before each move, what a Forget made where the place was not reached (1.0.25) leaves it: tombstones, denials and
 * deleted sources by id, a one-version refusal per row (withheldFromPlace), and each bot's forgotten phrases in its reach only (forget-one.ts:230-231). */
export function scrubSetAsideAtStart(db: DatabaseSync, threadsOf: (botId: string) => readonly string[]): void {
  if (!setAsidePlaceExists()) return;
  cleanSetAside(() => db.prepare(`SELECT target_id AS k FROM memory_tombstones WHERE target_type IN ('source','record') AND revision IS NULL
    UNION SELECT id FROM memory_deny UNION SELECT message_id FROM memory_sources WHERE state='deleted'`).all().map(row => row.k as string), { restored: db });
  const bots = db.prepare(`SELECT DISTINCT bot_id AS b FROM ${forgetRows(db, "forgotten_phrases")}`).all().map(row => String(row.b));
  for (const bot of bots) cleanSetAside([], { words: text => containsForgottenPhrase(db, bot, text), inReach: (_tbl, row) => setAsideRowInReach(db, row, bot, new Set(threadsOf(bot))) });
}
