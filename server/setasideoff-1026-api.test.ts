// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-setasideoff (MAIN-RULING 2026-12-15T23:54:44Z, q1026-cutreview-r2 BLOCK H1/H3/H5): POST /api/memory/action set-aside-damaged is refused
// with 409 MEMORY_SET_ASIDE_UNAVAILABLE until SR07 is finished. Owners: this refusal and these witnesses = q1026-setasideoff; turning the action
// back on with H1-H5 closed = q1026-memhold-build (SR07, server/testing/sr07-set-aside.ts). Every row runs on a started server: the fixture
// writes N good records and ONE record whose evidence names a missing source version while the server is stopped, the REAL background pass
// holds on it, and the owner's request goes through the shipped owner route. Base RED (b552f6884a) at the 409: the press is accepted there.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { INTEGRITY_PASS_SCHEMA } from './memory/integrity-state.ts';
import { validateMemorySchema } from './memory/schema.ts';

const N = 10, HOLD = 'INVALID_MEMORY_REFERENCE';
// on base the accepted press moved the bad record 45 ms after it and ended its run at 584 ms (the lane's calib receipt): the wait is over 10 runs
const QUIET_MS = 8_000;
const COUNTED = ['memory_records', 'memory_record_details', 'memory_evidence', 'memory_source_versions', 'memory_sources', 'memory_learning_events'];
const T = Date.parse('2026-11-01T00:00:00Z');
let fixture: VerificationServer | undefined;
let headers: Record<string, string>;
afterEach(async () => {
  try { if (fixture) for (const line of readFileSync(fixture.info.logPath, 'utf8').split('\n')) if (line.includes('integrity pass')) console.log('[server]', line.slice(0, 300)); } catch { /* no log */ }
  await fixture?.close(); fixture = undefined;
});

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture!.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture!.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
const file = () => join(fixture!.info.dataDir, 'messages.db');
const placeFile = () => join(fixture!.info.dataDir, 'memory-set-aside.db');
const quiet = () => new Promise(resolve => setTimeout(resolve, QUIET_MS));
const status = async () => (await api('GET', '/api/memory/status')).body;
const passRow = () => { const db = new DatabaseSync(file(), { readOnly: true }); try { return { ...db.prepare('SELECT * FROM upgrade_integrity_pass WHERE id=1').get() }; } finally { db.close(); } };
/** Every row of every counted table, whole and in rowid order. */
function rows(): Record<string, string[]> {
  const db = new DatabaseSync(file(), { readOnly: true });
  try { return Object.fromEntries(COUNTED.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => JSON.stringify(row))])); } finally { db.close(); }
}

/** N good records and one record whose evidence names a source version that is not there; the pass row is what `pass` gives. Server stopped.
 * twoSources: the bad record is also backed by a good source, so its versions rest on two source revisions and the start check holds it as before
 * SR07 r4 (MAIN-RULING :32761, set-aside.ts autoMoveDamaged); with one source the start check moves it to the place by itself (SA0). */
function writeFixture(pass: { finishedAt: number | null; result: string | null }, twoSources = true) {
  const db = new DatabaseSync(file());
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE memory_meta SET mode='active' WHERE id=1").run();
    db.prepare("INSERT INTO memory_scopes VALUES('w-scope','conversation','w-owner','[]',0)").run();
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'message','owner','ok',NULL,'active')");
    const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)");
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'w-scope','fact',?,'owner-statement','active',0,?,NULL,NULL,?)");
    const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,4)");
    for (let i = 0; i < N; i++) {
      source.run(`w-src-${i}`, 'w-scope', 'w-thread', `w-msg-${i}`, `w-h${i}`); version.run(`w-src-${i}`, `w-h${i}`, '{}', T);
      record.run(`w-rec-${i}`, `Fixture fact number ${i} about copper kettles.`, T, T); details.run(`w-rec-${i}`); evidence.run(`w-rec-${i}`, `w-src-${i}`);
    }
    source.run('w-src-bad', 'w-scope', 'w-thread', 'w-msg-bad', 'w-hbad');
    record.run('w-rec-bad', 'The damaged fixture fact about violet lanterns.', T, T); details.run('w-rec-bad'); evidence.run('w-rec-bad', 'w-src-bad');
    if (twoSources) evidence.run('w-rec-bad', 'w-src-0');
    db.exec(INTEGRITY_PASS_SCHEMA);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,?,?,?,0)").run(T, pass.finishedAt, pass.result);
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys=ON');
    try { validateMemorySchema(db, { incrementalShapes: true, references: false }); } catch (error) { throw new Error(`setup: the shape marks cover the fixture: ${(error as Error).message}`); }
  } finally { db.close(); }
}
async function heldServer(pass: { finishedAt: number | null; result: string | null }) {
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  await fixture.stop();
  writeFixture(pass);
  await fixture.restart();
  await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'setup: the real pass holds on the bad row' }).toBe(HOLD);
  expect(passRow().finished_at, 'setup: the hold is a finished pass row').not.toBeNull();
}
/** Nothing moved: the pass row, every counted row and no place, compared with what was there before the request. */
function unchanged(label: string, pass: Record<string, unknown>, before: Record<string, string[]>) {
  expect(passRow(), `${label}: the pass row is unchanged`).toEqual(pass);
  expect(existsSync(placeFile()), `${label}: memory-set-aside.db is absent`).toBe(false);
  expect(rows(), `${label}: every counted row is still in its table`).toEqual(before);
}

// SA0 (ledger SR07, early canary F1 on Train 3): with the press refused (the shipping state), ONE bad row no longer sets all memory aside. The REAL
// start check moves the damaged record alone to memory-set-aside.db (copied, not deleted), the pass ends 'passed', recall and capture are on for the
// rest, and no press is needed. Entry: GET /api/memory/status on a started server. RED on 8a2a1c3b98 at the hold: memory is held for one row.
it('SA0 one bad row N=10, press refused: the start check sets the damaged record aside alone and memory stays on for the rest', async () => {
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  await fixture.stop();
  writeFixture({ finishedAt: null, result: null }, false);
  await fixture.restart();
  await proveOwner();
  await expect.poll(() => passRow().finished_at !== null, { timeout: 60_000, message: 'setup: the real pass ends' }).toBe(true);
  const now = await status();
  expect([passRow().result, now?.hold ?? null], 'one bad row does not hold memory: the pass ends passed').toEqual(['passed', null]);
  expect([now?.recall, now?.capture], 'recall and capture are on for the rest of memory').toEqual(['on', 'on']);
  const left = rows();
  expect(left.memory_records.map(row => JSON.parse(row).id).sort(), 'the good records stay, the damaged one left its table').toEqual(Array.from({ length: N }, (_, i) => `w-rec-${i}`).sort());
  const place = new DatabaseSync(placeFile(), { readOnly: true });
  try {
    const aside = place.prepare('SELECT tbl, body FROM set_aside ORDER BY tbl').all().map(row => [row.tbl, JSON.parse(String(row.body))]) as Array<[string, Record<string, unknown>]>;
    expect(aside.filter(([tbl, body]) => tbl === 'memory_records' && body.id === 'w-rec-bad').map(([, body]) => body.text), 'the damaged record is in the place, not deleted').toEqual(['The damaged fixture fact about violet lanterns.']);
    expect(aside.every(([, body]) => body.id === 'w-rec-bad' || body.record_id === 'w-rec-bad'), 'only the damaged record and its own rows were moved').toBe(true);
  } finally { place.close(); }
}, 240_000);

it('SA1 held N=10: set-aside-damaged is refused 409, the pass row, rows and place stay as they were after a background wait and a restart', async () => {
  await heldServer({ finishedAt: null, result: null });
  const pass = passRow(), before = rows();
  expect(before.memory_records.length, 'setup: the good records and the bad one').toBe(N + 1);
  // the argument check is kept: an extra key is 400 before anything else
  expect((await api('POST', '/api/memory/action', { action: 'set-aside-damaged', extra: 1 })).status, 'an extra argument is still 400').toBe(400);
  const answer = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' });
  expect(answer.status, `the request is refused (${JSON.stringify(answer.body)})`).toBe(409);
  expect(answer.body?.error, 'with the existing code').toBe('MEMORY_SET_ASIDE_UNAVAILABLE');
  unchanged('at once', pass, before);
  await quiet();
  unchanged('after the background wait', pass, before);
  expect((await status())?.hold, 'memory stays held').toBe(HOLD);
  await fixture!.restart();
  await proveOwner();
  await expect.poll(async () => (await status())?.hold, { timeout: 60_000, message: 'the restarted server serves the hold' }).toBe(HOLD);
  await quiet();
  unchanged('after a restart', pass, before);
}, 240_000);

it('SA2 a press made before this change (held pass, finished_at NULL) does not resume at the start, and a new press is refused', async () => {
  // what a press accepted by an earlier build leaves when the process ends mid-run (integrity-state.ts requestSetAside)
  fixture = await launchVerificationServer(process.env);
  await proveOwner();
  await fixture.stop();
  writeFixture({ finishedAt: null, result: `held:${HOLD}` });
  const before = rows();
  await fixture.restart();
  await proveOwner();
  // the rows are read before the hold is asked for: a run that resumed could end (and lift the hold) before a poll saw it
  await quiet();
  expect(existsSync(placeFile()), 'the earlier press did not resume: memory-set-aside.db is absent').toBe(false);
  expect(rows(), 'the earlier press did not resume: every counted row is still in its table').toEqual(before);
  const pass = passRow();
  expect([pass.result, pass.finished_at !== null], 'the start settled it as the plain hold').toEqual([`held:${HOLD}`, true]);
  expect((await status())?.hold, 'the start serves the hold').toBe(HOLD);
  const answer = await api('POST', '/api/memory/action', { action: 'set-aside-damaged' });
  expect(answer.status, `a new press is refused (${JSON.stringify(answer.body)})`).toBe(409);
  await quiet();
  unchanged('after the refused press', pass, before);
}, 240_000);
