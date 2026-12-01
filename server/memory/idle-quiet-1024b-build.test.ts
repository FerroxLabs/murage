// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1024-idlequiet-b owns these witnesses; recall-view.ts (recall-scope) owns the background warming queue (scheduleContextQueue,
// source recall-build); io-budget.ts owns the idle verdict and its idle -> active edge (onActiveMinute); MAIN owns the ruling
// (MAIN-RULING 2026-12-01T17:44:55Z PIVOT (3): with nothing new, no job or poll runs on a clock; each runs on the event that needs it).
// On rc14b warming queued while the owner is away (a roster change on an idle minute) held its step but looked again every
// RECALL_ROOM_WAIT_MS (250 ms) for as long as the minute stayed idle: ~240 recall-build looks a minute, each finding the minute idle.
// The queue now rests; the first turn (the idle -> active edge) or a reader's demand schedules it again.
// The real queue runs on the real database (as idle-quiet-1022 RECALL); the idle verdict is the only input the test sets (setIsIdle), and
// the first turn enters through ioBudget.noteForegroundActivity (index.ts turn.started).
//   W-BUILD-IDLE-NOCLOCK    10 idle minutes after a roster change on an idle minute: 0 recall-build looks, 0 views built
//   W-BUILD-IDLE-TRIGGER    the first turn after that idle stretch builds the queued warming (the trigger still does the work)
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import { stopSearchIndex } from '../message-search-index.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { stopWalMaintenance } from '../wal-maintenance.ts';
import { reconcileMemoryRoster, type MemoryRoster } from './policy.ts';
import { setMemoryMode } from './repository.ts';
import { wakeStats } from './wake.ts';
import * as views from './recall-view.ts';

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { views.stopRecallViewMaintenance(); vi.restoreAllMocks(); vi.useRealTimers(); ioBudget.setIsIdle(() => false); closeDatabase(); });

const immediate = () => new Promise<void>(resolve => setImmediate(resolve));
async function drain(): Promise<void> { for (let n = 0; n < 400; n++) { await immediate(); if (wakeStats().owed === 0) { await immediate(); if (wakeStats().owed === 0) return; } } }
async function run(ms: number, step = 10): Promise<void> { for (let t = 0; t < ms; t += step) { vi.advanceTimersByTime(step); await drain(); } }
const viewsBuilt = () => Number(database().prepare('SELECT count(*) AS n FROM memory_recall_views').get()!.n);

/** The boot sweep built (active work), then an idle minute in which the roster grows: its new context is background warming. */
async function idleRosterChange() {
  setMemoryMode('active');
  const r: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: 'reader', threadId: 'reader-thread' }], groups: [] };
  reconcileMemoryRoster(r);
  await stopWalMaintenance(); await stopSearchIndex();
  views.prepareRosterRecallViews(r);
  await views.waitForRecallConstructionIdleForTest(r);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(ioBudget, 'nextAdmissionMs').mockReturnValue(60_000);
  ioBudget.setIsIdle(() => true);
  expect(ioBudget.idleQuiet(), 'setup: the minute is judged idle').toBe(true);
  const built0 = viewsBuilt();
  (r as { memoryRosterRevision: number }).memoryRosterRevision = 2;
  (r as { bots: Array<{ id: string; threadId: string }> }).bots = [...r.bots, { id: 'late', threadId: 'late-thread' }];
  reconcileMemoryRoster(r);
  views.prepareRosterRecallViews(r);
  await run(500); // the queue's first look finds the minute idle and holds the step
  expect(viewsBuilt(), 'setup: the idle minute held the warming').toBe(built0);
  const source = vi.spyOn(ioBudget, 'withSource');
  const looks = () => source.mock.calls.filter(call => call[0] === 'recall-build').length;
  return { built0, looks };
}

it('W-BUILD-IDLE-NOCLOCK: ten idle minutes after a roster change on an idle minute run the warming queue 0 times', async () => {
  const { built0, looks } = await idleRosterChange();
  await run(10 * 60_000, 1_000);
  // rc14b: one look every RECALL_ROOM_WAIT_MS (250 ms) = 2,400 looks in 10 idle minutes, none of them building
  expect({ looks: looks(), built: viewsBuilt() }, 'an idle stretch: the warming queue rests, no clock').toEqual({ looks: 0, built: built0 });
}, 240_000);

it('W-BUILD-IDLE-TRIGGER: the first turn after the idle stretch builds the queued warming (index.ts turn.started -> noteForegroundActivity)', async () => {
  const { built0 } = await idleRosterChange();
  await run(10 * 60_000, 1_000);
  ioBudget.noteForegroundActivity();
  for (let i = 0; i < 200 && viewsBuilt() === built0; i++) await run(50);
  expect(viewsBuilt(), 'the turn builds the warming the idle minute held').toBeGreaterThan(built0);
}, 240_000);
