// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-revokestorm W-TERM-SETTLED (ASTRA :21513 on b950d25525, ledger M20 step 2). Owners: fix + witness = q1026-revokestorm; rulings = MAIN.
// A turn end (index.ts materializeTerminalMemory) that finds its job already completed elsewhere retries the checkpoint roll. That retry
// changes no row, but it ran inside the claim's BEGIN IMMEDIATE (terminal.ts), so it held the messages.db write lock anyway. Now a job
// already complete is rolled before the claim opens, and the roll takes the lock only for rows that change (consolidate.ts rollCheckpoint).
// The real entry point, the real database. The only hook is a probe on the roll's head read: it delegates to the real prepare and, during
// the roll, tries BEGIN IMMEDIATE on a second connection to the same file with no busy wait.
// q1026-wterm (MAIN-RULING :31673): since a1b7f8acb4a the turn end's 25 ms is a native SQLite deadline over the whole capture. The hooks
// below stand for ANOTHER worker, so `otherWorker` keeps their time off the turn end's io-meter clock (the JS clock and the native grant
// expiry move together, as terminal-materialize.test.ts drives ioMeterWallTime); W-TERM-EXPIRED is the case that limit creates.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import * as native from '../io-meter.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { refreshMemoryCheckpoint } from './consolidate.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { materializeTerminalMemory } from './terminal.ts';
import { MemoryWorkerController } from './worker-controller.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const probe = vi.hoisted(() => ({ rolling: false, quiet: false, rolls: 0, path: '', tries: [] as boolean[], watch: false, claims: 0, inClaim: undefined as undefined | (() => void), afterRead: undefined as undefined | (() => void), hookEnd: 0, rollStart: 0 }));
vi.mock('./consolidate.ts', async original => {
  const actual = await original<typeof import('./consolidate.ts')>();
  return { ...actual, refreshMemoryCheckpoint: (...args: Parameters<typeof actual.refreshMemoryCheckpoint>) => {
    if (probe.quiet) return actual.refreshMemoryCheckpoint(...args);
    probe.rolling = true; probe.rolls++; if (!probe.rollStart) probe.rollStart = performance.now();
    try { return actual.refreshMemoryCheckpoint(...args); } finally { probe.rolling = false; }
  } };
});

let observer: DatabaseSync | undefined;
afterEach(() => { observer?.close(); observer = undefined; });

beforeEach(() => {
  freshDataDir('active');
  new WritetimeFixture(database()).cert(true).ready(THREAD, true);
  probe.path = String((database().prepare('PRAGMA database_list').get() as { file: string }).file);
  const other = observer = new DatabaseSync(probe.path, { timeout: 0 });
  const handle = database(), prepare = handle.prepare.bind(handle);
  vi.spyOn(handle, 'prepare').mockImplementation((sql: string) => {
    // W-TERM-RACE: another writer completes the job between the turn end's read and its claim (the first statement inside the claim)
    // a statement inside a transaction the roll did not open: the claim's BEGIN IMMEDIATE (database.ts transaction)
    if (probe.watch && handle.isTransaction && !probe.rolling) probe.claims++;
    if (probe.inClaim && handle.isTransaction) { const complete = probe.inClaim; probe.inClaim = undefined; complete(); }
    // W-TERM-EXPIRED: the turn end's limit runs out right after its read of the job
    if (probe.afterRead && sql === 'SELECT status,source_id,source_revision FROM memory_jobs WHERE id=?') {
      const statement = prepare(sql), get = statement.get.bind(statement), complete = probe.afterRead; probe.afterRead = undefined;
      statement.get = (...args) => { const row = Reflect.apply(get, statement, args); complete(); return row; };
      return statement;
    }
    if (probe.rolling && sql === 'SELECT * FROM memory_checkpoint_heads WHERE family_id=?') {
      try { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); probe.tries.push(true); } catch { probe.tries.push(false); }
    }
    return prepare(sql);
  });
});

/** Another worker's time is not the turn end's: its run suspends the turn end's grant, and the turn end's io-meter clock (ioMeterWallTime and
 * the native expiry of the re-issued grant) excludes it. `expire` instead re-issues the grant already expired on the native clock: the
 * turn end's limit really runs out right after the other worker finished. */
function otherWorker() {
  const wall = native.ioMeterWallTime, begin = native.beginBgGrant;
  let spent = 0, ticket: native.BgTicket | undefined;
  const clock = vi.spyOn(native, 'ioMeterWallTime').mockImplementation(() => wall() - spent);
  const grant = vi.spyOn(native, 'beginBgGrant').mockImplementation(issued => { ticket = issued; begin(issued); });
  return {
    run(work: () => void, after: 'resume' | 'expire' = 'resume') {
      const live = native.ioGrantSnapshot().live, start = wall();
      if (live) native.endBgGrant();
      try { work(); } finally {
        spent += wall() - start;
        if (live) begin({ bytes: ticket!.bytes, expiresAt: after === 'expire' ? wall() : ticket!.expiresAt + spent });
      }
    },
    restore() { clock.mockRestore(); grant.mockRestore(); },
  };
}

function turn(messageId = 'terminal', text = 'The fixture gate is green.') {
  const db = database();
  storeAnchorMessage(db, THREAD, messageId, text, 'bot');
  captureSource(db, { id: `message:${THREAD}:${messageId}`, threadId: THREAD, messageId, turnId: 'turn', kind: 'text', speaker: 'assistant', outcome: 'recorded', text });
  const registry = new InternalCapabilities({}), generation = registry.begin('bot', THREAD);
  registry.bindProviderTurn(THREAD, generation, 'turn');
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, kind: 'memory', depth: 0, skillAuthoring: false });
  return { registry, claim: registry.resolve(`Bearer ${token}`)! };
}
const rows = () => {
  const db = database();
  return { records: db.prepare('SELECT * FROM memory_records ORDER BY id,version').all(), heads: db.prepare('SELECT * FROM memory_checkpoint_heads').all(),
    publications: db.prepare('SELECT * FROM memory_checkpoint_publications ORDER BY 1,2').all(), debts: db.prepare("SELECT * FROM memory_scope_bindings WHERE id LIKE 'checkpoint-debt:%' ORDER BY id").all() };
};

it('W-TERM-SETTLED: a turn end whose job was completed elsewhere rolls it without the write lock', async () => {
  const t = turn(), work = claimMemoryJob('other')!;
  expect(work.sourceId, 'fixture: the other claimer took the terminal job').toBe(`message:${THREAD}:terminal`);
  publishMemoryWork(work, 'other', captureWork(work));
  expect(refreshMemoryCheckpoint(work.id).status, 'fixture: the job published its checkpoint').toBe('updated');
  const before = rows(), completed: string[] = [];
  probe.tries = []; probe.rolls = 0; probe.claims = 0; probe.watch = true;
  const outcome = materializeTerminalMemory(t.registry, t.claim, 'terminal', id => completed.push(id));
  probe.watch = false;
  await new Promise(resolve => setImmediate(resolve));
  expect(rows(), 'a settled retry changes no row').toEqual(before);
  expect({ outcome, completed, rolls: probe.rolls, probed: probe.tries.length > 0, refused: probe.tries.filter(ok => !ok).length, claimStatements: probe.claims }, 'W-TERM-SETTLED: the retry ran with no claim transaction, handed its job on, and a second connection could take the write lock during it')
    .toEqual({ outcome: 'complete', completed: [work.id], rolls: 1, probed: true, refused: 0, claimStatements: 0 });
});

it('W-TERM-RACE: a job completed elsewhere between the turn end read and its claim is rolled after the claim, without the write lock', async () => {
  const t = turn(), work = claimMemoryJob('other')!, completed: string[] = [];
  expect(work.sourceId, 'fixture: the other claimer holds the terminal job').toBe(`message:${THREAD}:terminal`);
  let fired = false;
  const other = otherWorker();
  probe.inClaim = () => other.run(() => { fired = true; probe.quiet = true;
    try { publishMemoryWork(work, 'other', captureWork(work)); expect(refreshMemoryCheckpoint(work.id).status).toBe('updated'); } finally { probe.quiet = false; probe.hookEnd = performance.now(); } });
  probe.tries = []; probe.rolls = 0; probe.rollStart = 0;
  let outcome: 'complete' | 'pending';
  try { outcome = materializeTerminalMemory(t.registry, t.claim, 'terminal', id => completed.push(id)); } finally { other.restore(); }
  await new Promise(resolve => setImmediate(resolve)); console.info(`W-TERM-RACE empty-claim hold ${(probe.rollStart - probe.hookEnd).toFixed(3)} ms (MAIN-RULING :21572 receipt, not a bar)`);
  expect(fired, 'fixture: the job was completed inside the claim window').toBe(true);
  expect({ outcome, completed, rolls: probe.rolls, probed: probe.tries.length > 0, refused: probe.tries.filter(ok => !ok).length }, 'W-TERM-RACE: the retry ran after the claim, handed its job on, and a second connection could take the write lock during it')
    .toEqual({ outcome: 'complete', completed: [work.id], rolls: 1, probed: true, refused: 0 });
});

it('W-TERM-BUSY (guard): a settled roll that must write while another connection holds the lock gives up at once, never a wait at turn end', () => {
  const t = turn(), work = claimMemoryJob('other')!, db = database();
  publishMemoryWork(work, 'other', captureWork(work));
  expect(refreshMemoryCheckpoint(work.id).status, 'fixture: the job published its checkpoint').toBe('updated');
  const scope = (db.prepare('SELECT scope_id FROM memory_sources WHERE id=?').get(work.sourceId) as { scope_id: string }).scope_id;
  db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','checkpoint-pending',0,'granted',?)").run('checkpoint-debt:' + work.id, scope, JSON.stringify({ jobId: work.id, sourceId: work.sourceId, revision: work.revision, threadId: THREAD }));
  const other = new DatabaseSync(probe.path, { timeout: 0 });
  other.exec('BEGIN IMMEDIATE');
  try {
    const start = performance.now(), outcome = materializeTerminalMemory(t.registry, t.claim, 'terminal'), ms = performance.now() - start;
    expect({ outcome, waitedUnder200ms: ms < 200 }, `W-TERM-BUSY: turn end waited ${ms.toFixed(0)} ms`).toEqual({ outcome: 'pending', waitedUnder200ms: true });
  } finally { other.exec('ROLLBACK'); other.close(); }
});

it('W-TERM-EXPIRED: the native limit runs out after another worker completed the job: pending, nothing changed or lost, the background path hands the job on once', async () => {
  const t = turn(), work = claimMemoryJob('other')!, completed: string[] = [], db = database();
  expect(work.sourceId, 'fixture: the other worker holds the terminal job').toBe(`message:${THREAD}:terminal`);
  publishMemoryWork(work, 'other', captureWork(work));
  const before = rows(), other = otherWorker();
  // the limit runs out on the native clock right after the turn end read the completed job, before its roll
  let expired = false;
  probe.afterRead = () => other.run(() => { expired = true; }, 'expire');
  probe.tries = []; probe.rolls = 0;
  let outcome: 'complete' | 'pending';
  try { outcome = materializeTerminalMemory(t.registry, t.claim, 'terminal', id => completed.push(id)); } finally { other.restore(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(expired, 'fixture: the limit ran out after the turn end read the job').toBe(true);
  expect((db.prepare('SELECT status FROM memory_jobs WHERE id=?').get(work.id) as { status: string }).status, 'fixture: the job is complete').toBe('complete');
  expect(before.debts.length, 'fixture: the completed job owes its checkpoint').toBe(1);
  // the native deadline is off: an expired grant on this connection no longer interrupts a long statement
  native.beginBgGrant({ bytes: 1024 * 1024, expiresAt: native.ioMeterWallTime() - 1 });
  let interrupted = false;
  try { db.prepare('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<200000) SELECT sum(x) AS s FROM n').get(); }
  catch { interrupted = true; } finally { native.endBgGrant(); }
  const lock = new DatabaseSync(probe.path, { timeout: 0 });
  let lockFree = false;
  try { lock.exec('BEGIN IMMEDIATE'); lock.exec('ROLLBACK'); lockFree = true; } catch { lockFree = false; } finally { lock.close(); }
  expect({ outcome, completed, rows: rows(), lockFree, grantLive: native.ioGrantSnapshot().live, deadlineInterrupts: interrupted },
    'W-TERM-EXPIRED: the expired turn end says pending, changed no row, left no lock, grant or native deadline behind')
    .toEqual({ outcome: 'pending', completed: [], rows: before, lockFree: true, grantLive: false, deadlineInterrupts: false });
  // the normal background path (worker-controller.ts recoverCheckpoints -> refreshCheckpoint -> completedSource) rolls the debt and hands the job on
  const handed: string[] = [], controller = new MemoryWorkerController({ onCompletedSource: async jobId => { handed.push(jobId); } });
  const sweep = () => Reflect.apply(Reflect.get(controller, 'recoverCheckpoints') as () => void, controller, []);
  sweep();
  await vi.waitFor(() => expect(handed.length).toBeGreaterThan(0), { timeout: 2000 });
  sweep(); sweep();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect({ handed, debts: rows().debts, published: rows().publications.length },
    'W-TERM-EXPIRED: the background path rolled the owed checkpoint and handed the job on exactly once')
    .toEqual({ handed: [work.id], debts: [], published: 1 });
  await controller.stop();
});
