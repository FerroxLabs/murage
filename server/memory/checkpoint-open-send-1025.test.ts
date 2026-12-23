// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-cut6 (W-CUT6 and consolidate.ts judgeOwnerMessagesAtTurnEnd); q1025-int (the fail-closed rows); send attempts/exclusions =
// send-attempt-state.ts (F7); MAIN rules.
// q1025-int Q13 cause (MAIN-RULING q1025 FINAL2 item 2): an owner message's capture can complete before its send is marked submitted. Until then
// send-attempt-state.ts setEligibility keeps it in send_replay_exclusions, so the checkpoint roll saw it as withheld, returned
// 'no-current-completed-evidence' and ended the debt; the derived-work hook (learning) only runs on a publication, so the source was never learned
// (b34 Q13 'consolidation deferred' / 'follow-up source consolidated': job complete, no intent). fd-deleteaudit-1025 row 6: it is judged again when
// its turn ends (index.ts prepareTerminalEvent), not by an open-send retry, a 10-minute stranded mark or an upgrade backfill.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database } from '../database.ts';
import { SEND_ATTEMPT_SCHEMA_SQL } from '../send-attempt-state.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import * as consolidate from './consolidate.ts';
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


const signal = new AbortController().signal;
/** The send goes out: setEligibility drops the exclusion (send-attempt-state.ts). */
function submitted() {
  database().prepare("UPDATE send_attempts SET delivery='submitted',replay_policy='allow',revision=2 WHERE attempt_id='attempt'").run();
  database().prepare("DELETE FROM send_replay_exclusions WHERE thread_id=? AND message_id='message'").run(THREAD);
}
/** What index.ts prepareTerminalEvent runs when the turn ends. Absent on base 5917bc308d, so the base run reaches the same assertions. */
const turnEnded = (threadId: string) => (consolidate as { judgeOwnerMessagesAtTurnEnd?: (threadId: string) => void }).judgeOwnerMessagesAtTurnEnd?.(threadId);

it('W-CUT6: an owner message captured while its send was open is judged again when its turn ends: published and learned with no clock passing', async () => {
  const work = capturedWhileSending('running', true);
  let calls = 0;
  const extractor = async () => { calls++; return '[]'; };
  expect(refreshMemoryCheckpoint(work.id).status, 'judged while its send is open: not published').toBe('deferred');
  expect(await consolidateMemorySource(work.id, extractor, signal), 'judged while its send is open: withheld').toMatchObject({ status: 'deferred', reason: 'reply-withheld' });
  expect(calls, 'withheld words never reach the extractor').toBe(0);
  submitted();
  turnEnded(THREAD);
  expect(pendingMemoryConsolidationJobs(4), 'learning is due when the turn ends, not after a timer').toEqual([work.id]);
  expect(debt(work.id), 'the checkpoint debt is owed again when the turn ends').toEqual({ subject_id: 'checkpoint-pending' });
  expect(refreshMemoryCheckpoint(work.id).status, 'the owner message is published').toBe('updated');
  await consolidateMemorySource(work.id, extractor, signal);
  expect(calls, 'the owner message is learned').toBe(1);
});

it('an owner message whose send ended unsubmitted stays withheld and its debt ends (fail-closed, unchanged)', () => {
  const work = capturedWhileSending('terminal');
  expect(refreshMemoryCheckpoint(work.id), 'a refused send is never shown').toEqual({ status: 'deferred', reason: 'no-current-completed-evidence' });
  expect(debt(work.id)).toEqual({ subject_id: 'checkpoint-disposition' });
});

it('an owner message whose send ended unsubmitted is withheld from consolidation for good, and no later turn end reopens it (fail-closed)', async () => {
  const work = capturedWhileSending('terminal', true);
  let calls = 0;
  const extractor = async () => { calls++; return '[]'; };
  expect(refreshMemoryCheckpoint(work.id), 'a refused send is never shown').toEqual({ status: 'deferred', reason: 'no-current-completed-evidence' });
  expect(await consolidateMemorySource(work.id, extractor, signal), 'a refused send is never retried into learning').toMatchObject({ status: 'deferred', reason: 'reply-withheld', retryAfter: null });
  turnEnded(THREAD);
  turnEnded(THREAD);
  expect(pendingMemoryConsolidationJobs(4), 'a turn end does not requeue a send that never went out').toEqual([]);
  expect(debt(work.id), 'a turn end does not re-owe its ended checkpoint debt').toEqual({ subject_id: 'checkpoint-disposition' });
  await consolidateMemorySource(work.id, extractor, signal);
  expect(refreshMemoryCheckpoint(work.id).status, 'still not published').toBe('deferred');
  expect(calls, 'a refused owner message is never learned').toBe(0);
});
