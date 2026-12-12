// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-revokestorm W-TERM-SETTLED (ASTRA :21513 on b950d25525, ledger M20 step 2). Owners: fix + witness = q1026-revokestorm; rulings = MAIN.
// A turn end (index.ts materializeTerminalMemory) that finds its job already completed elsewhere retries the checkpoint roll. That retry
// changes no row, but it ran inside the claim's BEGIN IMMEDIATE (terminal.ts), so it held the messages.db write lock anyway. Now a job
// already complete is rolled before the claim opens, and the roll takes the lock only for rows that change (consolidate.ts rollCheckpoint).
// The real entry point, the real database. The only hook is a probe on the roll's head read: it delegates to the real prepare and, during
// the roll, tries BEGIN IMMEDIATE on a second connection to the same file with no busy wait.
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it, vi } from 'vitest';
import { database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { refreshMemoryCheckpoint } from './consolidate.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { materializeTerminalMemory } from './terminal.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const probe = vi.hoisted(() => ({ rolling: false, quiet: false, rolls: 0, path: '', tries: [] as boolean[], watch: false, claims: 0, inClaim: undefined as undefined | (() => void), hookEnd: 0, rollStart: 0 }));
vi.mock('./consolidate.ts', async original => {
  const actual = await original<typeof import('./consolidate.ts')>();
  return { ...actual, refreshMemoryCheckpoint: (...args: Parameters<typeof actual.refreshMemoryCheckpoint>) => {
    if (probe.quiet) return actual.refreshMemoryCheckpoint(...args);
    probe.rolling = true; probe.rolls++; if (!probe.rollStart) probe.rollStart = performance.now();
    try { return actual.refreshMemoryCheckpoint(...args); } finally { probe.rolling = false; }
  } };
});

beforeEach(() => {
  freshDataDir('active');
  new WritetimeFixture(database()).cert(true).ready(THREAD, true);
  probe.path = String((database().prepare('PRAGMA database_list').get() as { file: string }).file);
  const handle = database(), prepare = handle.prepare.bind(handle);
  vi.spyOn(handle, 'prepare').mockImplementation((sql: string) => {
    // W-TERM-RACE: another writer completes the job between the turn end's read and its claim (the first statement inside the claim)
    // a statement inside a transaction the roll did not open: the claim's BEGIN IMMEDIATE (database.ts transaction)
    if (probe.watch && handle.isTransaction && !probe.rolling) probe.claims++;
    if (probe.inClaim && handle.isTransaction) { const complete = probe.inClaim; probe.inClaim = undefined; complete(); }
    if (probe.rolling && sql === 'SELECT * FROM memory_checkpoint_heads WHERE family_id=?') {
      const other = new DatabaseSync(probe.path, { timeout: 0 });
      try { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); probe.tries.push(true); } catch { probe.tries.push(false); } finally { other.close(); }
    }
    return prepare(sql);
  });
});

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
  probe.inClaim = () => { fired = true; probe.quiet = true;
    try { publishMemoryWork(work, 'other', captureWork(work)); expect(refreshMemoryCheckpoint(work.id).status).toBe('updated'); } finally { probe.quiet = false; probe.hookEnd = performance.now(); } };
  probe.tries = []; probe.rolls = 0; probe.rollStart = 0;
  const outcome = materializeTerminalMemory(t.registry, t.claim, 'terminal', id => completed.push(id));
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
