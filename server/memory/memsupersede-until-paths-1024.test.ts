// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// PEERS 6 (q1024-memsupersede): every writer of a fact's version keeps the `until` the bot gave it. Through the memory route
// dispatchers the HTTP routes call (memoryAgentRoute for the bot's save, memoryOwnerRoute for the owner's Memory screen actions):
// the project-close lesson save writes its until IN the insert (an AFTER INSERT probe reads the row as inserted), an owner edit of
// that waiting lesson keeps it, and a Copy to another audience keeps it. A build without `until` refuses the field; the fixture then
// saves the same words with no end date (what a bot on such a build does). Owner: q1024-memsupersede.
import { useOutsideStoreFixture } from '../testing/outside-store-fixture.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { fixtureMemoryAccess as memoryAccess } from '../testing/recall-access-fixture.ts';
import { settleTestHandles } from '../test-handle-registry.ts';
import { ownerMemoryTicket } from './authority.ts';
import { captureSource } from './capture.ts';
import { setMemoryCaptureRoster } from './capture-scope.ts';
import { ensureScope, reconcileMemoryRoster, type MemoryRoster } from './policy.ts';
import { appendMessage } from '../message-db.ts';
import { captureWork } from './chunks.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { setMemoryMode } from './repository.ts';
import { memoryAgentRoute } from './routes.ts';
import { memoryOwnerRoute } from './settings.ts';
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { setMemoryCaptureRoster(null); await settleTestHandles(DATA_DIR); });

const words = 'Project closed: the fixture launch review ends with the beta';
const roster = { bots: [{ id: 'bot', threadId: 'direct' }], groups: [{ id: 'project', threadId: 'room', memberIds: ['bot'] }] };

/** The close lesson of a closed project (the recall-fix-h-close-lesson fixture), saved by the bot with `until`; returns the record id,
 * the instant the until stands for, and every memory_records row as it was INSERTED (valid_to at insert, before any later UPDATE). */
async function closeLessonWithUntil() {
  reconcileMemoryRoster(roster); setMemoryMode('active'); setMemoryCaptureRoster(() => roster);
  captureSource(database(), { id: 'project-evidence', threadId: 'room', kind: 'text', speaker: 'owner', outcome: 'recorded', text: words });
  const { channelToProjectRows } = await import('../project-settings.ts'); const { startGoalCloseSummary, resumeGoalCloseSummaries } = await import('../project-close.ts'); const { markRequestDispatched } = await import('../room-requests.ts');
  channelToProjectRows(database(), { groupId: 'project', bulletin: '', leadBotId: null, now: 1 });
  const deps = { groupId: 'project', threadId: 'room', memberIds: ['bot'], now: 2, lineage: { rootThreadId: 'room', origin: 'desktop' as const, audienceFingerprint: 'owner', notOwnerAudience: false, unattended: false }, deliverables: () => [], routineNames: () => [], pauseRoutines: () => {}, post: () => {}, summary: () => null, sync: () => {} };
  // P04 (MAIN-RULING :22887 term 5): Archive runs no lesson turn in 1.0.26; the lesson is the goal sign-off's (index.ts wakeLeadForGoalAction).
  const {createProjectGoal,signOffProjectGoal}=await import('../project-goals.ts');const goal=(createProjectGoal(database(),{groupId:'project',title:'Fixture goal',now:2}) as {goal:{id:string}}).goal.id;database().prepare("UPDATE project_goals SET state='awaiting_signoff' WHERE id=?").run(goal);expect(signOffProjectGoal(database(),{goalId:goal,actor:{kind:'owner'},now:2}),'setup: the owner signs the goal off').toMatchObject({ok:true});startGoalCloseSummary(database(),deps,goal);resumeGoalCloseSummaries(database(),deps);
  setMemoryCaptureRoster(null);
  const requestId = String(database().prepare("SELECT id FROM room_requests WHERE admission_key LIKE 'goal-close-lesson:%'").get()!.id); markRequestDispatched(database(), requestId, { now: 3, targetThreadId: 'room' });
  const registry = new InternalCapabilities(); registry.begin('bot', 'room', 'lesson'); const token = registry.mint({ botId: 'bot', threadId: 'room', generation: 'lesson', depth: 0, kind: 'memory', skillAuthoring: false });
  const access = memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  const evidence = [{ sourceId: 'project-evidence', revision: 1, startByte: 0, endByte: Buffer.byteLength(words) }];
  database().exec('CREATE TEMP TABLE supersede_inserted(id TEXT, version INTEGER, valid_to INTEGER)');
  database().exec('CREATE TEMP TRIGGER supersede_insert_probe AFTER INSERT ON main.memory_records BEGIN INSERT INTO supersede_inserted VALUES(NEW.id, NEW.version, NEW.valid_to); END');
  const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const body = { text: words, evidence, idempotencyKey: 'close-lesson-until', claimType: 'owner-statement' };
  const route = (input: Record<string, unknown>) => memoryAgentRoute('/api/internal/memory/save', input, access, { search: async () => ({ hits: [], vectorRows: 0 }) }, undefined, null, { executingRequestId: requestId }) as Promise<{ candidateId: string; state: string }>;
  let untilRefused = false, saved: { candidateId: string; state: string };
  try { saved = await route({ ...body, until }); } catch (error) {
    if (!/until|unrecognized|INVALID_MEMORY_ARGUMENTS/i.test(String((error as Error)?.message ?? error))) throw error;
    untilRefused = true; saved = await route(body);
  }
  const inserted = () => database().prepare('SELECT id,version,valid_to FROM supersede_inserted').all().map(r => ({ id: String(r.id), version: Number(r.version), validTo: r.valid_to === null ? null : Number(r.valid_to) }));
  /** The bot's correction proposal of `target`, from the same turn (no until: the witness below dates it as the tip's route does). */
  const propose = async (target: string, replacement: string) => (await memoryAgentRoute('/api/internal/memory/propose-correction', { id: target, version: 1, replacement, evidence, idempotencyKey: 'close-lesson-fix' }, access, { search: async () => ({ hits: [], vectorRows: 0 }) }, undefined, null, { executingRequestId: requestId }) as { candidateId: string; state: string });
  return { id: saved.candidateId, state: saved.state, at: Date.parse(until), untilRefused, inserted, propose };
}
const owner = () => ownerMemoryTicket();
const act = (body: Record<string, unknown>) => memoryOwnerRoute('/api/memory/action', body, owner(), roster) as Promise<any>;
/** The source version as the tip stores it after the bot's save (valid_to = the until); a build that refused `until` gets the same date
 * on the same row, so the edit or copy below starts from a dated version on every build and only the carry itself is compared. */
const dated = (id: string, at: number) => { database().prepare('UPDATE memory_records SET valid_to=? WHERE id=? AND version=1').run(at, id); expect(stored(id, 1), 'setup: the source version is dated').toBe(at); };
const stored = (id: string, version: number) => { const row = database().prepare('SELECT valid_to FROM memory_records WHERE id=? AND version=?').get(id, version); return row?.valid_to === null || row?.valid_to === undefined ? null : Number(row.valid_to); };

it('W-UNTIL-CLOSE-LESSON a close lesson saved with `until` carries it in the insert itself (a crash never leaves it without its end)', async () => {
  const lesson = await closeLessonWithUntil();
  expect(lesson.state, 'setup: the lesson is a waiting candidate').toBe('candidate');
  expect(lesson.inserted().filter(row => row.id === lesson.id), `the lesson row as inserted (untilRefused=${lesson.untilRefused})`).toEqual([{ id: lesson.id, version: 1, validTo: lesson.at }]);
});

it('W-UNTIL-WAITING-EDIT the owner\'s edit of a waiting memory with `until` keeps its end on the edited version', async () => {
  const lesson = await closeLessonWithUntil();
  expect(lesson.state, 'setup: the lesson is a waiting candidate').toBe('candidate');
  dated(lesson.id, lesson.at);
  const edited = await act({ action: 'review-edit', actionId: randomUUID(), id: lesson.id, version: 1, text: `${words}, in March` });
  expect(edited.result, 'setup: the edit is the waiting version 2').toMatchObject({ status: 'edited', id: lesson.id, version: 2 });
  expect({ edited: stored(lesson.id, 2) }, `the edited version's until (untilRefused=${lesson.untilRefused})`).toEqual({ edited: lesson.at });
});

it('W-UNTIL-COPY the owner\'s Copy to another audience of a memory with `until` keeps its end on the copy', async () => {
  const lesson = await closeLessonWithUntil();
  dated(lesson.id, lesson.at);
  expect((await act({ action: 'approve', id: lesson.id, version: 1 })).record, 'setup: the owner keeps the lesson').toMatchObject({ id: lesson.id, version: 1, state: 'active' });
  const copied = await act({ action: 'promote', id: lesson.id, version: 1, scopeId: ensureScope('room', 'room') });
  expect(copied.record, 'setup: the copy is a new active record').toMatchObject({ state: 'active', text: words });
  expect({ copy: copied.record.validTo }, `the copy's until (untilRefused=${lesson.untilRefused})`).toEqual({ copy: lesson.at });
});
it('W-UNTIL-RESTORE-CLEAR an owner Restore clears an until that already ended (current again) and keeps one still ahead', async () => {
  // Two kept lessons: one whose until has ended (as an archived 1.0.23 checkpoint carries its archive date), one still ahead.
  const lesson = await closeLessonWithUntil();
  expect((await act({ action: 'approve', id: lesson.id, version: 1 })).record, 'setup: the owner keeps the lesson').toMatchObject({ state: 'active' });
  const ahead = (await act({ action: 'promote', id: lesson.id, version: 1, scopeId: ensureScope('room', 'room') })).record.id as string;
  const ended = Date.now() - 60_000;
  database().prepare('UPDATE memory_records SET valid_to=? WHERE id=? AND version=1').run(ended, lesson.id);
  database().prepare('UPDATE memory_records SET valid_to=? WHERE id=? AND version=1').run(lesson.at, ahead);
  for (const id of [lesson.id, ahead]) expect((await act({ action: 'archive', id, version: 1 })).record, 'setup: the owner archives it').toMatchObject({ state: 'archived' });
  const restored = { ended: (await act({ action: 'restore-archive', id: lesson.id, version: 1 })).record, ahead: (await act({ action: 'restore-archive', id: ahead, version: 1 })).record };
  expect({ ended: [restored.ended.state, restored.ended.validTo], ahead: [restored.ahead.state, restored.ahead.validTo] }, 'the restored versions').toEqual({ ended: ['active', null], ahead: ['active', lesson.at] });
});
it('W-UNTIL-PENDING-CORRECTION-EDIT the owner\'s edit of a waiting correction with `until` keeps its end on the edited version', async () => {
  // the correction-approval fixture: a captured line of the bot's own chat, and the bot's correction proposal of it (waiting for the owner)
  const own = { bots: [{ id: 'bot', threadId: 'thread' }], groups: [] } as unknown as MemoryRoster;
  reconcileMemoryRoster(own); setMemoryMode('capture');
  appendMessage('thread', { id: 'm', at: 1, role: 'user', kind: 'text', text: 'The fixture deploy window is Tuesday' });
  const work = claimMemoryJob('fixture')!; publishMemoryWork(work, 'fixture', captureWork(work));
  setMemoryMode('active');
  const target = String(database().prepare('SELECT id FROM memory_records').get()!.id);
  const registry = new InternalCapabilities(); registry.begin('bot', 'thread', 'generation');
  const token = registry.mint({ botId: 'bot', threadId: 'thread', generation: 'generation', depth: 99, kind: 'memory', skillAuthoring: false });
  const evidence = [{ sourceId: work.sourceId, revision: 1, startByte: 0, endByte: Buffer.byteLength(work.text) }];
  const at = Date.now() + 3 * 86_400_000;
  const proposal = await memoryAgentRoute('/api/internal/memory/propose-correction', { id: target, version: 1, replacement: 'The fixture deploy window is Thursday', evidence, idempotencyKey: 'pending-fix' }, memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => own), { search: async () => ({ hits: [], vectorRows: 0 }) }) as { candidateId: string; state: string };
  expect(proposal.state, 'setup: the correction waits for the owner').toBe('candidate');
  dated(proposal.candidateId, at);
  const edited = await memoryOwnerRoute('/api/memory/action', { action: 'correct', id: proposal.candidateId, version: 1, text: 'The fixture deploy window is Thursday at noon' }, owner(), own) as any;
  expect({ id: edited.record.id, version: edited.record.version }, `setup: the edit is version 2 (${JSON.stringify({ id: edited.record.id, version: edited.record.version, state: edited.record.state })})`).toEqual({ id: proposal.candidateId, version: 2 });
  expect({ edited: stored(proposal.candidateId, 2) }, 'the edited correction\'s until').toEqual({ edited: at });
});
useOutsideStoreFixture();
