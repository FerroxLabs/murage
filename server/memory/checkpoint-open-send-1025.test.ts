// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-int (this witness and the consolidate.ts checkpointEvidence fix); send attempts/exclusions = send-attempt-state.ts (F7); MAIN rules.
// q1025-int Q13 cause (MAIN-RULING q1025 FINAL2 item 2): an owner message's capture can complete before its send is marked submitted. Until then
// send-attempt-state.ts setEligibility keeps it in send_replay_exclusions, so the checkpoint roll saw it as withheld, returned
// 'no-current-completed-evidence' and ended the debt; the derived-work hook (learning) only runs on a publication, so the source was never learned
// (b34 Q13 'consolidation deferred' / 'follow-up source consolidated': job complete, no intent). A send still under way is checked again instead.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database } from '../database.ts';
import { SEND_ATTEMPT_SCHEMA_SQL } from '../send-attempt-state.ts';
import { SendStore } from '../send-store.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { consolidateMemorySource, pendingMemoryConsolidationJobs, refreshMemoryCheckpoint } from './consolidate.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';

beforeEach(() => {
  freshDataDir('active');
  database().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  database().prepare('INSERT OR REPLACE INTO memory_lineage_thread_ready(thread_id,ready) VALUES(?,1)').run(THREAD);
  database().exec(SEND_ATTEMPT_SCHEMA_SQL);
});
afterEach(() => { vi.useRealTimers(); });

const debt = (id: string) => database().prepare('SELECT subject_id FROM memory_scope_bindings WHERE id=?').get('checkpoint-debt:' + id);
/** The owner's message, its send attempt in `phase` (excluded while not submitted, as setEligibility writes it), then its capture published. */
function capturedWhileSending(phase: 'running' | 'terminal', learnable = false, updatedAt = Date.now()) {
  const db = database(), text = 'The fixture gate is green.';
  storeAnchorMessage(db, THREAD, 'message', text);
  const terminal = phase === 'terminal';
  db.prepare(`INSERT INTO send_attempts(attempt_id,owner_id,bot_id,thread_id,send_id,fingerprint,isolated,queue_only,phase,delivery,replay_policy,revision,
    binding_epoch,message_id,terminal_outcome,terminal_at,cleanup_owed,created_at,updated_at) VALUES('attempt','owner','bot',?,'send','fp',0,0,?,'not_submitted','exclude',1,1,'message',?,?,0,?,?)`)
    .run(THREAD, phase, terminal ? 'refused' : null, terminal ? 1 : null, updatedAt, updatedAt);
  db.prepare("INSERT INTO send_replay_exclusions VALUES(?,'message','attempt','not_submitted',1)").run(THREAD);
  db.prepare('INSERT INTO send_replay_epochs VALUES(?,1)').run(THREAD);
  captureSource(db, { id: 'fixture-source', threadId: THREAD, messageId: 'message', kind: 'text', speaker: 'owner', outcome: 'recorded', text, ...learnable ? { origin: { kind: 'attended' as const } } : {} });
  const work = claimMemoryJob('fixture')!;
  publishMemoryWork(work, 'fixture', captureWork(work));
  return work;
}

it('an owner message captured before its send is submitted keeps its checkpoint debt and is published once submitted', () => {
  const work = capturedWhileSending('running');
  const early = refreshMemoryCheckpoint(work.id);
  expect(early, 'a send still under way is checked again, not settled as no evidence').toEqual({ status: 'deferred', reason: 'evidence-checking' });
  expect(debt(work.id), 'the debt stays owed for the retry').toEqual({ subject_id: 'checkpoint-pending' });
  // the send goes out: setEligibility drops the exclusion (send-attempt-state.ts), the retry publishes and the learning hook runs on it
  database().prepare("UPDATE send_attempts SET delivery='submitted',replay_policy='allow',revision=2 WHERE attempt_id='attempt'").run();
  database().prepare("DELETE FROM send_replay_exclusions WHERE thread_id=? AND message_id='message'").run(THREAD);
  expect(refreshMemoryCheckpoint(work.id).status, 'the retry publishes the owner message').toBe('updated');
  expect(debt(work.id)).toBeUndefined();
});

it('an owner message whose send ended unsubmitted stays withheld and its debt ends (fail-closed, unchanged)', () => {
  const work = capturedWhileSending('terminal');
  expect(refreshMemoryCheckpoint(work.id), 'a refused send is never shown').toEqual({ status: 'deferred', reason: 'no-current-completed-evidence' });
  expect(debt(work.id)).toEqual({ subject_id: 'checkpoint-disposition' });
});

// The same message reaching consolidation while its send is still under way (a roll that covers it in a later chunk, or an owner-kicked run):
// consolidate.ts consolidateSource deferred it as reply-withheld with retryAfter null, a state no poll ever picks up again (pendingMemoryConsolidationJobs
// needs a due retryAfter), so it was never learned. A send still under way is retried; its words never reach the extractor while withheld.
const signal = new AbortController().signal;
it('an owner message reaching consolidation before its send is submitted is retried by the idle poll and learned once submitted', async () => {
  const work = capturedWhileSending('running', true);
  let calls = 0;
  const extractor = async () => { calls++; return '[]'; };
  const early = await consolidateMemorySource(work.id, extractor, signal);
  expect(early).toMatchObject({ status: 'deferred', reason: 'reply-withheld' });
  expect(typeof early?.retryAfter, 'a send still under way is tried again, not withheld for good').toBe('number');
  expect(calls, 'withheld words never reach the extractor').toBe(0);
  database().prepare("UPDATE send_attempts SET delivery='submitted',replay_policy='allow',revision=2 WHERE attempt_id='attempt'").run();
  database().prepare("DELETE FROM send_replay_exclusions WHERE thread_id=? AND message_id='message'").run(THREAD);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 61_000);
  expect(pendingMemoryConsolidationJobs(4), 'the idle poll (index.ts memory.idle.consolidation-scan) finds the retry once due').toEqual([work.id]);
  await consolidateMemorySource(work.id, extractor, signal);
  expect(calls, 'the submitted owner message is learned').toBe(1);
});

it('an owner message whose send ended unsubmitted is withheld from consolidation for good (fail-closed, unchanged)', async () => {
  const work = capturedWhileSending('terminal', true);
  const result = await consolidateMemorySource(work.id, async () => '[]', signal);
  expect(result, 'a refused send is never retried into learning').toMatchObject({ status: 'deferred', reason: 'reply-withheld', retryAfter: null });
});

// ASTRA :13816 / MAIN-RULING :13820: an attempt a crash left open (restart recovery settles only active bindings, send-attempt-state.ts
// recoverSendAttempts) must not keep the debt retrying forever: after OPEN_SEND_WAIT_MS with no change the captured owner message is learned.
// consolidate.ts OPEN_SEND_WAIT_MS is 10 min (a literal so the base sha runs the same rows); before this process started, however long the
// test worker has lived (FABLE :13879 M2)
const STRANDED_AT = () => Math.min(Date.now(), performance.timeOrigin) - 11 * 60_000;
it('a send left open past the bound no longer holds the checkpoint: the captured owner message is published', () => {
  const work = capturedWhileSending('running', false, STRANDED_AT());
  expect(refreshMemoryCheckpoint(work.id).status, 'a stranded send is judged on its words, not retried forever').toBe('updated');
  expect(debt(work.id)).toBeUndefined();
});

it('a send left open past the bound no longer holds consolidation: the captured owner message is learned', async () => {
  const work = capturedWhileSending('running', true, STRANDED_AT());
  let calls = 0;
  const result = await consolidateMemorySource(work.id, async () => { calls++; return '[]'; }, signal).catch((error: Error) => ({ status: error.message }));
  expect(calls, 'a stranded send does not keep the owner message out of learning').toBe(1);
  expect(result?.status, 'what it learned commits (the commit-time recheck agrees)').toBe('complete');
});

it('a send this process is still handling is never stranded, however long it waits (it may yet be cancelled: fail-closed)', () => {
  const work = capturedWhileSending('running');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 11 * 60_000);
  expect(refreshMemoryCheckpoint(work.id), 'a live queued or held send is checked again, not published').toEqual({ status: 'deferred', reason: 'evidence-checking' });
});

// ASTRA :13892: a message still waiting in the owner's queue after a restart (send-store.ts recover() requeues 'sending' rows, index.ts keeps a
// closing turn's lines queued) keeps its open attempt from before the start; the owner can still cancel it, so however old it is it is never
// stranded: it is checked again, never published or learned while it waits.
function queuedAcrossRestart() {
  const sends = new SendStore(() => database());
  const { lastInsertRowid } = sends.database().prepare(`INSERT INTO owner_sends(kind,owner_id,thread_id,send_id,queue_id,fingerprint,text,message_id,status,dispatched,created_at,updated_at)
    VALUES('bot','bot',?,'send','queue','fp','The fixture gate is green.','message','started',1,?,?)`).run(THREAD, STRANDED_AT(), STRANDED_AT());
  sends.requeueStarted(Number(lastInsertRowid), 'message', 'The fixture gate is green.'); new SendStore(() => database()).recover(); // kept at close (index.ts keepOwnerTurnForNextStart), then the next start
  expect(database().prepare("SELECT status FROM owner_sends WHERE send_id='send'").get(), 'the restart keeps the owner message waiting').toEqual({ status: 'queued' });
}
it('a message still queued after a restart is never stranded, however old its attempt: the checkpoint checks it again', () => {
  const work = capturedWhileSending('running', false, STRANDED_AT());
  queuedAcrossRestart();
  expect(refreshMemoryCheckpoint(work.id), 'a send the owner can still cancel is not published').toEqual({ status: 'deferred', reason: 'evidence-checking' });
});
it('a message still queued after a restart is never stranded, however old its attempt: consolidation retries it and learns nothing', async () => {
  const work = capturedWhileSending('running', true, STRANDED_AT());
  queuedAcrossRestart();
  let calls = 0;
  const result = await consolidateMemorySource(work.id, async () => { calls++; return '[]'; }, signal);
  expect(calls, 'a send the owner can still cancel never reaches the extractor').toBe(0);
  expect(typeof result?.retryAfter, 'it is tried again once the send moves').toBe('number');
});
it('a message whose queue row ended without going out after a restart is withheld for good, not learned once its attempt is old', async () => {
  const work = capturedWhileSending('running', true, STRANDED_AT());
  queuedAcrossRestart();
  database().prepare("UPDATE owner_sends SET status='refused',notice='notConfirmed' WHERE send_id='send'").run();
  let calls = 0;
  const result = await consolidateMemorySource(work.id, async () => { calls++; return '[]'; }, signal);
  expect(calls, 'a refused owner message is never learned').toBe(0);
  expect(result, 'withheld for good, as a terminal attempt (no retry for ever)').toMatchObject({ status: 'deferred', reason: 'reply-withheld', retryAfter: null });
});

// ASTRA :13874 pass 1 (upgrade): a build before this fix left an owner message captured while its send was open as consolidation
// deferred/reply-withheld/retryAfter null (subject 'consolidation'), which no scan reads. After the upgrade the idle scan (index.ts
// memory.idle.consolidation-scan) makes each such row due once; the claim judges it again (a send still refused goes back to withheld).
function leftByOlderBuild(id: string) {
  database().prepare(`UPDATE memory_scope_bindings SET subject_id='consolidation',intent=json_set(intent,'$.retryAfter',json('null'))
    WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.jobId')=?`).run(id);
  expect(database().prepare("SELECT subject_id,json_extract(intent,'$.reason') AS reason,json_type(intent,'$.retryAfter') AS retry FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.jobId')=?").all(id))
    .toEqual([{ subject_id: 'consolidation', reason: 'reply-withheld', retry: 'null' }]);
}
it('an owner message an older build left withheld for good is due again after the upgrade and learned once its send was submitted', async () => {
  const work = capturedWhileSending('running', true);
  let calls = 0;
  const extractor = async () => { calls++; return '[]'; };
  await consolidateMemorySource(work.id, extractor, signal);
  leftByOlderBuild(work.id);
  database().prepare("UPDATE send_attempts SET delivery='submitted',replay_policy='allow',revision=2 WHERE attempt_id='attempt'").run();
  database().prepare("DELETE FROM send_replay_exclusions WHERE thread_id=? AND message_id='message'").run(THREAD);
  expect(pendingMemoryConsolidationJobs(4), 'the idle scan finds the row the older build stalled').toEqual([work.id]);
  await consolidateMemorySource(work.id, extractor, signal);
  expect(calls, 'the submitted owner message is learned').toBe(1);
  expect(pendingMemoryConsolidationJobs(4), 'released once: nothing is due again').toEqual([]);
});
it('an owner message an older build left withheld whose send was refused is judged again once and stays withheld (fail-closed)', async () => {
  const work = capturedWhileSending('terminal', true);
  let calls = 0;
  await consolidateMemorySource(work.id, async () => { calls++; return '[]'; }, signal);
  expect(pendingMemoryConsolidationJobs(4)).toEqual([work.id]);
  const again = await consolidateMemorySource(work.id, async () => { calls++; return '[]'; }, signal);
  expect(again, 'a refused send is still never learned').toMatchObject({ status: 'deferred', reason: 'reply-withheld', retryAfter: null });
  expect(calls).toBe(0);
  expect(pendingMemoryConsolidationJobs(4), 'the release ran once: the withheld row is not re-judged on every scan').toEqual([]);
});
