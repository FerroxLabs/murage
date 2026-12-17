// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :33839 (q1026-t2fix witnesses; owners: these witnesses = q1026-t2fix, the S1/W12 design = q1026-revokesimple, the Forget
// promise = Sean). Under S1 a reply or card in ANOTHER chat that carried forgotten words is caught by the Settings phrase Forget, which sweeps
// all chats (DESIGN-REVOKE-SIMPLE-1026 S1). A queued service approval card holds the words it quotes in its durable queue (decision-queues),
// not in a chat line, until it is presented. Invariant: after the Settings phrase Forget (memory/settings.ts memcoreChats: every bot's
// forgotten list, then Store.forgetPhraseInChats) the words are in no card the owner is shown, whether presented after the Forget or
// recovered after a restart, and in no queue file of the data folder. Made-up words only.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import * as decision from '../decision/index.ts';
import { appendMessage, closeMessageDb } from '../message-db.ts';
import { ProducerApprovalQueue } from '../narrow-denials.ts';
import { MemoryApprovalQueue } from './service-approval.ts';
import { Store } from '../store.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { serviceQueueFixture } from '../testing/service-queue-fixture.ts';
import { denyLookup } from './deny-read.ts';
import { noteForgottenPhrases } from './forgotten-phrases.ts';
import { bindProviderTurn, closeThreadTurns, closeTurnLineage, memberTurnId, openTurnLineage } from './lineage-write.ts';
import type { TurnLineage } from './lineage-types.ts';
import { activateBulkRevoke, commitRevoke, openBulkRevoke } from './revoke-commit.ts';
import { CONTENT } from './testing/writetime-fixture.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const WORDS = 'zorblat quintex', T = 'source-thread';
const releases: Array<() => void> = [];
beforeEach(() => {
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  new WritetimeFixture(database()).cert(true);
});
let turn: TurnLineage | undefined;
afterEach(() => { if (turn) closeTurnLineage(turn); turn = undefined; closeThreadTurns(T); for (const release of releases.splice(0)) release(); });

function fixture(turnId = '') {
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const producer = serviceQueueFixture(store, { persisted: true });
  const file = join(DATA_DIR, 'fixture-queue.json');
  const queue = new ProducerApprovalQueue('peer', file);
  producer.queue(queue);
  const authority = producer.authorityFor(T, 'bot', { turnId });
  const open = () => { const ref = randomUUID(); return queue.open({ ref, authority, tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them ${WORDS}` },
    action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `About ${WORDS}` }, base: { approve: null, source: 'no-grant' } }); };
  return { store, producer, queue, open, file };
}
/** memory/settings.ts:39 memcoreChats for an owner phrase Forget from Settings (botId null): every bot's forgotten list, then every chat. */
function settingsPhraseForget(store: Store, phrase: string): void {
  for (const bot of store.bots.map(entry => entry.id).concat('bot')) noteForgottenPhrases(database(), bot, [phrase]);
  store.forgetPhraseInChats(phrase, null);
}
/** What the owner is shown: the approval record and the card's chat line (its stored row), read back from messages.db. */
function shown(approvalId: string): string {
  const record = decision.readApproval(approvalId);
  const line = record ? database().prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(record.threadId, record.chatMessageId) : undefined;
  const text = JSON.stringify([record ?? null, line?.json ?? null]);
  expect(text, 'the card line is read (control: its title)').toContain('Contact');
  return text;
}

describe('a queued service card after the Settings phrase Forget of words it quotes from another chat', () => {
  it('is presented after the Forget without the words', () => {
    appendMessage('other-chat', { id: 'p1', role: 'user', kind: 'text', text: `the code is ${WORDS}`, at: Date.now() });
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    f.queue.stage(request, request.outcome.ref);
    settingsPhraseForget(f.store, WORDS);
    const item = f.queue.presentNow(request, request.outcome.ref, () => {});
    expect(shown(item.approvalId), 'the card the owner is shown').not.toContain('quintex');
    expect(readFileSync(f.file, 'utf8'), 'the queue file in the data folder').not.toContain('quintex');
  });
  it('is recovered after a restart without the words', async () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    f.queue.stage(request, request.outcome.ref);
    settingsPhraseForget(f.store, WORDS);
    const reopened = new ProducerApprovalQueue('peer', f.file);
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    const recovered = reopened.pendingApprovals();
    expect(recovered).toHaveLength(1);
    expect(shown(recovered[0]!.approvalId), 'the recovered card the owner is shown').not.toContain('quintex');
    expect(readFileSync(f.file, 'utf8'), 'the queue file in the data folder').not.toContain('quintex');
  });
});

// MAIN-RULING round 4 (REWRITE + HOLD): the Forget rewrites the queued card's row, and an Allow on a card the Forget changed is held: its
// action (here an ask_bot message that quotes the words) is never delivered, whether the card was presented before the Forget, after it,
// or recovered after a restart. The owner's Allow goes through the queue's real answer path (answerNow / answer -> decision engine -> respond).
describe('the action of a queued service card the Settings phrase Forget changed is held, never sent', () => {
  it('a card presented after the Forget: Allow does not deliver', () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    f.queue.stage(request, request.outcome.ref);
    settingsPhraseForget(f.store, WORDS);
    const sent: unknown[] = [];
    const item = f.queue.presentNow(request, request.outcome.ref, (queued, answer) => { if (answer.behavior === 'allow') sent.push(queued.call.input); });
    expect(decision.readApproval(item.approvalId)?.state, 'the card is open for the owner').toBe('open');
    const delivery = f.queue.answerNow(item.approvalId, { behavior: 'allow' });
    expect(sent, 'held: the action never ran').toEqual([]);
    expect(delivery.state, 'held: the Allow is not accepted').not.toBe('accepted');
  });
  it('a card presented before the Forget: Allow does not deliver', () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const sent: unknown[] = [];
    const item = f.queue.presentNow(request, request.outcome.ref, (queued, answer) => { if (answer.behavior === 'allow') sent.push(queued.call.input); });
    settingsPhraseForget(f.store, WORDS);
    expect(readFileSync(f.file, 'utf8'), 'the queue row is rewritten').not.toContain('quintex');
    const delivery = f.queue.answerNow(item.approvalId, { behavior: 'allow' });
    expect(sent, 'held: the action never ran').toEqual([]);
    expect(delivery.state, 'held: the Allow is not accepted').not.toBe('accepted');
  });
  it('a card recovered after a restart: Allow does not deliver', async () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    f.queue.stage(request, request.outcome.ref);
    settingsPhraseForget(f.store, WORDS);
    const sent: unknown[] = [];
    const reopened = new ProducerApprovalQueue('peer', f.file, (queued, answer) => { if (answer.behavior === 'allow') sent.push(queued.call.input); }, (queued, answer) => { if (answer.behavior === 'allow') sent.push(queued.call.input); });
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    const recovered = reopened.pendingApprovals();
    expect(recovered).toHaveLength(1);
    await reopened.answer(recovered[0]!.approvalId, { behavior: 'allow' }).catch(() => undefined);
    expect(sent, 'held: the recovered action never ran').toEqual([]);
  });
});

// The memory queue (memory/authority.ts: a "This memory needs you" card keeps the memory text in its input and subtitle) gets the same rewrite and hold.
describe('a queued memory approval card after the Settings phrase Forget', () => {
  it('is rewritten in its queue and its Allow does not save the words', () => {
    const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
    const producer = serviceQueueFixture(store, { persisted: true });
    const file = join(DATA_DIR, 'fixture-memory-queue.json');
    const queue = new MemoryApprovalQueue('memory', file);
    producer.queue(queue as unknown as ProducerApprovalQueue);
    const authority = producer.authorityFor(T, 'bot', { turnId: '' });
    const ref = randomUUID();
    const request = queue.open({ ref, authority, tool: 'memory_save', input: { text: `remember ${WORDS}` },
      action: { requestId: ref, tool: 'memory_save', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `remember ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const saved: unknown[] = [];
    const item = queue.presentNow(request, request.outcome.ref, (queued, answer) => { if (answer.behavior === 'allow') saved.push(queued.call.input); });
    settingsPhraseForget(store, WORDS);
    expect(readFileSync(file, 'utf8'), 'the memory queue row is rewritten').not.toContain('quintex');
    queue.answerNow(item.approvalId, { behavior: 'allow' });
    expect(saved, 'held: the memory was not saved').toEqual([]);
  });
});

// MAIN-RULING :33839 guards (base hides these too, so no base RED is owed; each has a mutant receipt in the lane's receipts.tsv): the real line
// Forget commit (revoke-commit.ts commitRevoke, as forget.ts runs it), then the card presented after the commit and recovered after a restart.
const owner = (id: string) => ({ id, role: 'user' as const, kind: 'text' as const, text: id, at: Date.now() });
function forgetLine(threadId: string, messageId: string, into?: number): void {
  const db = database();
  db.exec('BEGIN IMMEDIATE');
  try { commitRevoke(db, { kind: 'line', threadId, messageIds: [messageId], cause: 'forget' }, { inline: false, ...(into ? { into } : {}) }); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
const stateOf = (approvalId: string) => {
  const id = decision.readApproval(approvalId)!.chatMessageId;
  return denyLookup(database(), { threadId: T, lines: [{ messageId: id, author: 'generated' }] }, CONTENT).get(id)?.state;
};
/** A card of a turn of T that read u1 (a line of its own chat), staged before u1 is forgotten. */
function stagedSameChatCard() {
  appendMessage(T, owner('u1'));
  turn = openTurnLineage(database(), { threadId: T, turnId: memberTurnId('bot') });
  bindProviderTurn(turn, 'prov-s');
  const f = fixture('prov-s');
  const request = f.open();
  if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
  f.queue.stage(request, request.outcome.ref);
  return { f, request };
}
async function recoverAfterRestart(f: ReturnType<typeof fixture>) {
  if (turn) closeTurnLineage(turn); turn = undefined; closeThreadTurns(T);
  const reopened = new ProducerApprovalQueue('peer', f.file);
  f.producer.queue(reopened);
  releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
  await decision.recover();
  const recovered = reopened.pendingApprovals();
  expect(recovered).toHaveLength(1);
  return recovered[0]!;
}
describe('a queued service card under a by-id Forget (S1: direct targets, no pending window)', () => {
  it('same chat: withheld when presented after the Forget committed', () => {
    const { f, request } = stagedSameChatCard();
    appendMessage(T, owner('u2'));
    forgetLine(T, 'u1');
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const item = f.queue.presentNow(request, request.outcome.ref, () => {});
    expect(stateOf(item.approvalId), 'same-chat Forget at commit').toBe('withheld');
  });
  it('same chat: withheld when recovered after a restart', async () => {
    const { f } = stagedSameChatCard();
    appendMessage(T, owner('u2'));
    forgetLine(T, 'u1');
    expect(stateOf((await recoverAfterRestart(f)).approvalId), 'same-chat Forget after reopen').toBe('withheld');
  });
  it('an unrelated chat: a Forget there leaves the card shown (P2: nothing reads checking because of a Forget)', async () => {
    const { f } = stagedSameChatCard();
    appendMessage('unrelated-chat', owner('x1'));
    forgetLine('unrelated-chat', 'x1');
    expect(stateOf((await recoverAfterRestart(f)).approvalId), 'unrelated chat Forget').toBe('shown');
  });
  it('a genuine bulk window (a seeding bulk revoke) holds the card until it is activated, never shown in between', async () => {
    const { f } = stagedSameChatCard();
    appendMessage('unrelated-chat', owner('x1'));
    const db = database();
    db.exec('BEGIN IMMEDIATE');
    let bulk = 0;
    try { bulk = openBulkRevoke(db, 'fixture-bulk', false); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    expect(bulk, 'the bulk revoke opened').toBeGreaterThan(0);
    forgetLine('unrelated-chat', 'x1', bulk);
    const recovered = await recoverAfterRestart(f);
    expect(stateOf(recovered.approvalId), 'strict reader inside the bulk window').toBe('checking');
    db.exec('BEGIN IMMEDIATE');
    try { activateBulkRevoke(db, bulk); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    expect(stateOf(recovered.approvalId), 'after the bulk is activated, by rows only').toBe('shown');
  });
});
