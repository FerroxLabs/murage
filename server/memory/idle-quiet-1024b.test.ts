// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1024-idlequiet-b owns these witnesses; recall-view.ts (recall-scope) owns the applier and the upkeep; io-budget.ts owns the
// idle verdict and its idle -> active edge (onActiveMinute); MAIN owns the ruling (MAIN-RULING 2026-12-01T17:44:55Z PIVOT (3)).
// PIVOT (3): with nothing new, Murage runs no job or poll on a clock; each runs on the event that needs it. On rc14b the recall applier
// and the recall upkeep, woken once in an idle minute, re-armed their own deadline at every following minute (recall-view.ts
// runRecallApplier / runRecallUpkeep: armDeadline(now + nextAdmissionMs)) and looked again, found the minute still idle, and re-armed:
// one look per topic per minute for as long as the owner stayed away. The idle -> active edge (startRecallViewMaintenance onActiveMinute)
// already raises both topics on the first turn, so the minute clock is deleted.
// The real maintenance runs on the real wake bus (as recall-upkeep-idle-1021); the idle verdict is the only input the test sets
// (setIsIdle, as idle-quiet-1022), and the first turn enters through ioBudget.noteForegroundActivity (index.ts turn.started).
//   W-RECALL-IDLE-NOCLOCK    10 idle minutes after a journal write in an idle minute: 0 bus runs, 0 deadline fires, no deadline armed
//   W-RECALL-IDLE-TRIGGER    the first turn after that idle stretch still raises both topics (the trigger still does the work)
// CHANGED-EXPECTATION (q1025-idlestarve-fable owns the change; MAIN-RULING 2026-12-08T16:46:19Z F1 "delete/loosen the idle-minute refusal for
// memory work so deferred work runs on idle minutes inside the existing allowance", over MAIN-RULING 2026-11-25T05:54:59Z idle DO LESS for
// the recall APPLIER only; field 2026-12-08: every owner turn after an idle stretch read recall=empty with "recall view maintenance failed
// (background write deferred)"): was "setup: the idle minute paused the applier" and "the first turn applies the paused record". The
// record written on an idle minute is now applied on that idle minute, by the write's own wake (row W-RECALL-IDLE-APPLY-1025, in the
// setup both rows share). PIVOT (3) is kept and still asserted: with nothing new there is no clock (0 runs, 0 fires, no deadline in ten
// idle minutes). The upkeep's idle rest (runRecallUpkeep) is unchanged.
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { stopWalMaintenance } from '../wal-maintenance.ts';
import { ensureScope, reconcileMemoryRoster, type MemoryRoster } from './policy.ts';
import { insertMemoryRecord } from './record-write.ts';
import { RECALL_UPKEEP_TOPIC } from './recall-view-schema.ts';
import { deadlineOf, raise, wakeStats } from './wake.ts';
import * as views from './recall-view.ts';

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { views.stopRecallViewMaintenance(); vi.restoreAllMocks(); vi.useRealTimers(); ioBudget.setIsIdle(() => false); closeDatabase(); });

const immediate = () => new Promise<void>(resolve => setImmediate(resolve));
async function drain(): Promise<void> { for (let n = 0; n < 400; n++) { await immediate(); if (wakeStats().owed === 0) { await immediate(); if (wakeStats().owed === 0) return; } } }
/** Fake time in `step` ms steps, the bus drained after each (a deadline armed by a slice is honoured by the next step). */
async function run(ms: number, step = 10): Promise<void> { for (let t = 0; t < ms; t += step) { vi.advanceTimersByTime(step); await drain(); } }

/** A ready view, the maintenance started, then an idle minute in which a new record lands (the journal write wakes the applier). */
async function idleWrite() {
  const roster: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: 'reader', threadId: 'direct' }], groups: [] };
  reconcileMemoryRoster(roster);
  views.prepareRecallContextSync('reader', 'direct', roster);
  const db = database();
  const row = db.prepare('SELECT v.view_id,v.generation FROM memory_recall_contexts c JOIN memory_recall_views v ON v.view_id=c.view_id AND v.generation=c.generation').get();
  expect(row, 'setup: a ready view').toBeTruthy();
  const view = { viewId: String(row!.view_id), generation: String(row!.generation) };
  await stopWalMaintenance();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  views.startRecallViewMaintenance();
  await run(2_000);
  vi.spyOn(ioBudget, 'nextAdmissionMs').mockReturnValue(60_000);
  ioBudget.setIsIdle(() => true);
  expect(ioBudget.idleQuiet(), 'setup: the minute is judged idle').toBe(true);
  insertMemoryRecord(db, { id: 'idle-record', version: 1, scopeId: ensureScope('bot', 'reader'), kind: 'fact', text: 'written while the owner was away', assertion: 'owner-stated', state: 'active', validFrom: Date.now(), createdAt: Date.now() });
  const newest = Number(db.prepare('SELECT max(sequence) AS n FROM memory_recall_changes').get()!.n);
  // the upkeep's own writers (reclaimTouched / viewsTouched, a reader's release, a build's end) raise its topic the same way
  raise(RECALL_UPKEEP_TOPIC);
  await run(200); // the write's own wake: the applier applies the record on the idle minute; the upkeep looks once, finds the minute idle and rests
  const applied = () => views.recallViewProjection(db, view)!.watermark;
  const projected = () => Number(db.prepare("SELECT count(*) AS n FROM memory_recall_view_records WHERE view_id=? AND generation=? AND record_id='idle-record'").get(view.viewId, view.generation)!.n);
  // W-RECALL-IDLE-APPLY-1025 (base: { applied: false, projected: 0 }, the record waited for the owner's next turn)
  expect({ applied: applied() === newest, projected: projected(), idle: ioBudget.idleQuiet() }, 'W-RECALL-IDLE-APPLY-1025: the record written on an idle minute is in the view on that idle minute').toEqual({ applied: true, projected: 1, idle: true });
  return { db, view, newest, applied };
}

it('W-RECALL-IDLE-NOCLOCK: ten idle minutes after an idle-minute write run the applier and the upkeep 0 times and arm no deadline', async () => {
  const { newest, applied } = await idleWrite();
  const runs0 = wakeStats().runs, fires0 = wakeStats().timerFires;
  await run(10 * 60_000, 1_000);
  // rc14b: each topic re-armed at now + nextAdmissionMs on every look, so 10 minutes = 20 runs and 20 deadline fires, all finding nothing
  expect({ runs: wakeStats().runs - runs0, fires: wakeStats().timerFires - fires0, journal: deadlineOf('journal'), upkeep: deadlineOf(RECALL_UPKEEP_TOPIC), applied: applied() === newest },
    'an idle stretch with nothing new: no clock and no look').toEqual({ runs: 0, fires: 0, journal: undefined, upkeep: undefined, applied: true });
}, 240_000);

it('W-RECALL-IDLE-TRIGGER: the first turn after the idle stretch still raises the applier and the upkeep (index.ts turn.started -> noteForegroundActivity); the record is already in the view', async () => {
  const { db, view, newest, applied } = await idleWrite();
  await run(10 * 60_000, 1_000);
  const runs0 = wakeStats().runs;
  ioBudget.noteForegroundActivity();
  await run(views.RECALL_APPLIER_MS + 50);
  const projected = Number(db.prepare("SELECT count(*) AS n FROM memory_recall_view_records WHERE view_id=? AND generation=? AND record_id='idle-record'").get(view.viewId, view.generation)!.n);
  expect({ applied: applied(), projected, upkeepRan: wakeStats().runs - runs0 >= 2 }, 'the turn raises the applier and the upkeep; the record applied on the idle minute is there')
    .toEqual({ applied: newest, projected: 1, upkeepRan: true });
}, 240_000);
