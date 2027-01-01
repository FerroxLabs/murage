// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: q1026-area9 (bearing rows). Consumer owner: store-patchbot (thread indexes).
import type { DatabaseSync } from 'node:sqlite';
import { dataVersion } from './data-version.ts';
import { databaseGeneration } from '../database.ts';

interface BearingList { threads: ReadonlySet<string>; version: number }
export interface RecallBearingRoster {
  setRecallBearing(source: ReadonlyMap<string, number>): void;
  noteRecallBearing(thread: string, version: number): void;
  recallBearingForBot(id: string): BearingList | undefined;
  recallBearingForRoom(id: string): BearingList | undefined;
}

type Anchor = { rowid: number; id: string | null; version: number | null };
type BearingRow = Anchor & { thread: string | null };
const PAGE = 512;
const tables = ['memory_sources', 'memory_records'] as const;
const high = (db: DatabaseSync, table: typeof tables[number]): Anchor => {
  const row = db.prepare(`SELECT rowid,id,${table==='memory_records'?'version':'NULL AS version'} FROM ${table} ORDER BY rowid DESC LIMIT 1`).get();
  return row ? row as Anchor : { rowid: 0, id: null, version: null };
};
const anchorNow = (db: DatabaseSync, table: typeof tables[number], rowid: number) =>
  db.prepare(`SELECT (SELECT id FROM ${table} WHERE rowid=?1) AS id,
    ${table==='memory_records'?'(SELECT version FROM memory_records WHERE rowid=?1)':'NULL'} AS version`).get(rowid)!;
const tailRows = (db: DatabaseSync, source: Anchor, record: Anchor): [BearingRow[], BearingRow[]] => [
  db.prepare('SELECT rowid,id,NULL AS version,thread_id AS thread FROM memory_sources WHERE rowid>? ORDER BY rowid LIMIT 512').all(source.rowid) as BearingRow[],
  db.prepare(`SELECT r.rowid,r.id,r.version,s.owner_key AS thread
    FROM memory_records r LEFT JOIN memory_scopes s ON s.id=r.scope_id AND s.kind='conversation'
    WHERE r.rowid>? ORDER BY r.rowid LIMIT 512`).all(record.rowid) as BearingRow[],
];

interface BearingState {
  threads: Map<string, number>;
  marks?: [Anchor, Anchor];
  version?: number;
  phase: 'load' | 'tail' | 'idle';
  ended: number;
  job?: Promise<void>;
  generation: number;
}
const states = new WeakMap<DatabaseSync, BearingState>();

function stateFor(db: DatabaseSync, roster: RecallBearingRoster): BearingState {
  let state = states.get(db);
  if (!state) {
    state = { threads: new Map(), phase: 'load', ended: 0, generation: databaseGeneration() };
    states.set(db, state);
    roster.setRecallBearing(state.threads);
  }
  return state;
}

function nominate(state: BearingState, roster: RecallBearingRoster, thread: string | null | undefined): void {
  if (thread == null || state.threads.has(thread)) return;
  const version = state.threads.size + 1;
  state.threads.set(thread, version);
  roster.noteRecallBearing(thread, version);
}

function catchUp(db: DatabaseSync, state: BearingState, roster: RecallBearingRoster): boolean {
  const marks = state.marks!;
  // Local writes append. Another connection can replace the high row without appending.
  const version = dataVersion(db);
  const pages = tailRows(db, ...marks);
  if (version !== undefined && version === state.version && pages.every(page => !page.length)) return false;
  const anchors = tables.map((table, i) => anchorNow(db, table, marks[i]!.rowid));
  // A changed anchor row reloads into the same list: the reload only adds, so threads already listed keep their recall (design 2.3).
  if (anchors.some((anchor, i) => anchor.id !== marks[i]!.id || anchor.version !== marks[i]!.version)) {
    state.phase = 'load';
    state.ended++;
    return true;
  }
  state.version = version;
  for (const [i, page] of pages.entries()) {
    for (const row of page) nominate(state, roster, row.thread);
    if (page.length) marks[i] = page[page.length-1]!;
  }
  return pages.some(page => page.length === PAGE);
}

const nextSlice = () => new Promise<void>(resolve => setImmediate(resolve));
function drain(db: DatabaseSync, roster: RecallBearingRoster, state: BearingState): Promise<void> {
  if (state.job) return state.job;
  state.job = (async () => {
    let scan: Generator<string | undefined> | undefined;
    for (;;) {
      await nextSlice();
      if (databaseGeneration() !== state.generation) return;
      if (db.isTransaction) continue;
      if (state.phase === 'load') {
        if (!scan) {
          state.marks = [high(db, tables[0]), high(db, tables[1])];
          scan = bearingRecallThreads(db);
        }
        for (let n = 0; n < 128; n++) {
          const item = scan.next();
          if (item.done) { state.phase = 'tail'; scan = undefined; break; }
          nominate(state, roster, item.value);
        }
        if (state.phase === 'load') continue;
      }
      if (catchUp(db, state, roster)) continue;
      state.phase = 'idle';
      state.ended++;
      return;
    }
  })().catch(error => {
    console.warn('[memory] bearing threads could not finish loading:', error instanceof Error ? error.message : String(error));
  }).finally(() => { state.job = undefined; });
  return state.job;
}

export function startRecallBearing(db: DatabaseSync, roster: RecallBearingRoster): Promise<void> {
  const state = stateFor(db, roster);
  return state.phase === 'idle' ? Promise.resolve() : drain(db, roster, state);
}

export function refreshRecallBearing(db: DatabaseSync, roster: RecallBearingRoster): void {
  const state = stateFor(db, roster);
  if (db.isTransaction) return;
  if (state.phase === 'idle') {
    if (!catchUp(db, state, roster)) return;
    if (state.phase === 'idle') state.phase = 'tail';
  }
  void drain(db, roster, state);
}

export function recallBearingStatus(db: DatabaseSync): { source: object; partial: boolean; ended: number } | undefined {
  const state = states.get(db);
  return state && { source: state.threads, partial: state.phase !== 'idle', ended: state.ended };
}

/** Seek the next distinct key so several versions in one scope cost a single index visit. */
function* bearingRecallThreads(db: DatabaseSync): Generator<string | undefined> {
  const source = db.prepare('SELECT thread_id FROM memory_sources INDEXED BY memory_sources_thread WHERE thread_id>? ORDER BY thread_id LIMIT 1');
  const record = db.prepare(`SELECT s.owner_key, s.kind, r.scope_id FROM (
    SELECT scope_id FROM memory_records INDEXED BY memory_records_scope WHERE scope_id>? ORDER BY scope_id LIMIT 1
  ) r LEFT JOIN memory_scopes s ON s.id=r.scope_id`);
  for (let key = '', row; (row = source.get(key));) {
    key = String(row.thread_id);
    yield key;
  }
  for (let key = '', row; (row = record.get(key));) {
    key = String(row.scope_id);
    yield row.kind === 'conversation' ? String(row.owner_key) : undefined;
  }
}
