// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-scope. Consumer owner: salv-tri-b.
import { mkdirSync } from 'node:fs';
import { StatementSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { ensureScope, memoryAccess, reconcileMemoryRoster, type MemoryRoster } from './policy.ts';
import { RecallWorkBudget } from './recall-view-index.ts';
import { pendingMemoryHitsSliced, recentMemoryHits, recentMemoryHitsSliced, RECENT_VIEW_SLICE } from './recent.ts';

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { closeDatabase(); });
async function fixture() {
  const roster: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: 'reader', threadId: 'direct' }], groups: [] };
  reconcileMemoryRoster(roster);
  const db = database(), scope = ensureScope('bot', 'reader'), foreign = ensureScope('bot', 'other');
  const insert = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint','zephyr fixture','owner-statement','active',0,1,NULL,NULL,1)");
  for (let n = 0; n < RECENT_VIEW_SLICE + 1; n++) insert.run(`fixture-${n}`, scope);
  insert.run('foreign', foreign);
  
  const registry = new InternalCapabilities(), generation = registry.begin('reader', 'direct');
  const token = registry.mint({ botId: 'reader', threadId: 'direct', generation, depth: 0, kind: 'memory', skillAuthoring: false });
  const access = memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  return { access, registry };
}
it('slices the same admitted candidates without enumerating legacy scopes or admitting foreign references', async () => {
  const { access } = await fixture(), expected = recentMemoryHits('zephyr', access);
  const scopes = access.scopeIds;
  const slice = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function<T>(this: T[]) {
    if (this === scopes) throw new Error('legacy scope enumeration');
    return slice.call(this) as ArrayIterator<T>;
  };
  try {
    const result = await recentMemoryHitsSliced('zephyr', access, { deadlineAt: performance.now() + 5000 });
    expect(result.complete).toBe(true);
    expect(result.hits).toEqual(expected);
    expect(result.hits).toHaveLength(RECENT_VIEW_SLICE + 1);
    expect(result.hits.some(hit => hit.id === 'foreign')).toBe(false);
  } finally { Array.prototype[Symbol.iterator] = slice; }
});
it('uses the supplied candidate and byte allowance and marks exhaustion incomplete', async () => {
  // Two rows of allowance: the frame walk (d7545553b3, 261c32787f) charges each list head it reads before it picks the newest, so one
  // row of allowance ends the walk at the next list with no page; two read and return exactly two hits and stop at the third.
  const { access } = await fixture(), workBudget = new RecallWorkBudget(2);
  const result = await recentMemoryHitsSliced('zephyr', access, { workBudget, deadlineAt: performance.now() + 5000 });
  expect(result.complete).toBe(false);
  expect(result.hits).toHaveLength(2);
  expect(workBudget.raw).toBe(2);
  expect(workBudget.bytes).toBe(2 * Buffer.byteLength('zephyr fixture'));

  const oneRow = new RecallWorkBudget(1);
  expect(await recentMemoryHitsSliced('zephyr', access, { workBudget: oneRow, deadlineAt: performance.now() + 5000 })).toEqual({ hits: [], complete: false });
  expect(oneRow.raw).toBe(1);
  expect(oneRow.bytes).toBe(0);
});
it('does no candidate work after its monotonic deadline', async () => {
  const { access } = await fixture(), workBudget = new RecallWorkBudget();
  expect(await recentMemoryHitsSliced('zephyr', access, { workBudget, deadlineAt: performance.now() - 1 })).toEqual({ hits: [], complete: false });
  expect(workBudget.raw).toBe(0);
});
it.each([
  ['recent', recentMemoryHitsSliced],
  ['pending', pendingMemoryHitsSliced],
] as const)('charges the %s payload returned by SQLite at the deadline', async (_name, walk) => {
  const { access } = await fixture(), db = database();
  const text = 'zephyr ' + 'é'.repeat(2044) + '.';
  db.prepare("UPDATE memory_records SET text=? WHERE id='fixture-0'").run(text);
  db.exec("DELETE FROM memory_records WHERE id<>'fixture-0'; INSERT INTO memory_projection_receipts VALUES('fixture-0',1,1,'pending','unavailable',NULL)");
  const budget = new RecallWorkBudget(), workBudget = budget.reserveCandidates(0);
  const now = performance.now.bind(performance), deadlineAt = now() + 5000;
  let received = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => received ? deadlineAt : now());
  const get = StatementSync.prototype.get;
  const single = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (this: StatementSync, ...args) {
    const row = get.apply(this, args);
    if (this.sourceSQL === 'SELECT text FROM memory_records WHERE id=? AND version=?' && typeof row?.text === 'string') {
      received = Buffer.byteLength(row.text);
    }
    return row;
  });
  const iterate = StatementSync.prototype.iterate;
  const query = vi.spyOn(StatementSync.prototype, 'iterate').mockImplementation(function (this: StatementSync, ...args) {
    const rows = iterate.apply(this, args);
    if (this.sourceSQL.startsWith('WITH sizes AS (')) {
      const next = rows.next.bind(rows);
      rows.next = () => {
        const row = next();
        if (!row.done && typeof row.value.text === 'string') received = Buffer.byteLength(row.value.text);
        return row;
      };
    }
    return rows;
  });
  try {
    expect(await walk('zephyr', access, { workBudget, deadlineAt })).toEqual({ hits: [], complete: false });
    expect(received).toBe(4096);
    expect(budget.byteRemaining).toBe(new RecallWorkBudget().byteRemaining - received);
  } finally { query.mockRestore(); single.mockRestore(); clock.mockRestore(); }
});
it('refuses all previously collected candidates when authority is revoked between pages', async () => {
  const { access } = await fixture(), workBudget = new RecallWorkBudget();
  const revoke = new Promise<void>(resolve => setImmediate(() => {
    database().exec("UPDATE memory_scope_bindings SET state='pending' WHERE id='memory-roster-policy'"); resolve();
  }));
  await expect(recentMemoryHitsSliced('zephyr', access, { workBudget, deadlineAt: performance.now() + 5000 })).rejects.toThrow();
  await revoke;
  expect(workBudget.raw).toBe(RECENT_VIEW_SLICE);
});
it('honors cancellation between reference pages', async () => {
  const { access } = await fixture(), controller = new AbortController(), workBudget = new RecallWorkBudget();
  setImmediate(() => controller.abort(new Error('fixture cancelled')));
  await expect(recentMemoryHitsSliced('zephyr', access, { workBudget, signal: controller.signal, deadlineAt: performance.now() + 5000 })).rejects.toThrow('fixture cancelled');
  expect(workBudget.raw).toBe(RECENT_VIEW_SLICE);
});
