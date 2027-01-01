// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :33839 (q1026-t2fix witnesses; owners: these witnesses = q1026-t2fix, the S1/W12 design = q1026-revokesimple, the Forget
// promise = Sean). Under S1 a reply or card in ANOTHER chat that carried forgotten words is caught by the Settings phrase Forget, which sweeps
// all chats (DESIGN-REVOKE-SIMPLE-1026 S1). A queued service approval card holds the words it quotes in its durable queue (decision-queues),
// not in a chat line, until it is presented. Invariant: after the Settings phrase Forget (memory/settings.ts memcoreChats: every bot's
// forgotten list, then Store.forgetPhraseInChats) service approval displays and queue files lose the words. An already shown question
// keeps its signed options in the owner's chat (Forget fence ADDENDUM 2, MAIN-RULING :34511/:36155). Made-up words only.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database, transaction } from '../database.ts';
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

function fixture(turnId = '', gap = ' ') {
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const producer = serviceQueueFixture(store, { persisted: true });
  const file = join(DATA_DIR, 'fixture-queue.json');
  const queue = new ProducerApprovalQueue('peer', file);
  producer.queue(queue);
  const authority = producer.authorityFor(T, 'bot', { turnId });
  const open = (by = authority) => { const ref = randomUUID(); return queue.open({ ref, authority: by, tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them${gap}${WORDS}` },
    action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `About${gap}${WORDS}` }, base: { approve: null, source: 'no-grant' } }); };
  return { store, producer, queue, open, file };
}
/** memory/settings.ts:39 memcoreChats for an owner phrase Forget from Settings (botId null): every bot's forgotten list, then every chat. */
function settingsPhraseForget(store: Store, phrase: string) {
  for (const bot of store.bots.map(entry => entry.id).concat('bot')) noteForgottenPhrases(database(), bot, [phrase]);
  return store.forgetPhraseInChats(phrase, null);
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
  it.each([' ', '\\n'])('a card presented after the Forget: Allow does not deliver (%#)', gap => {
    const f = fixture('', gap);
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    f.queue.stage(request, request.outcome.ref);
    expect(settingsPhraseForget(f.store, WORDS).messagesLeft, 'words that may be part of a folder name stay and are said').toBe(gap !== ' ');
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
  it('is rewritten in its queue and, recovered after a restart, its Allow does not save the words', async () => {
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
    queue.stage(request, request.outcome.ref);
    settingsPhraseForget(store, WORDS);
    expect(readFileSync(file, 'utf8'), 'the memory queue row is rewritten').not.toContain('quintex');
    const saved: unknown[] = [];
    const save = (queued: { call: { input: unknown } }, answer: { behavior: string }) => { if (answer.behavior === 'allow') saved.push(queued.call.input); };
    const reopened = new MemoryApprovalQueue('memory', file, save, save);
    producer.queue(reopened as unknown as ProducerApprovalQueue);
    releases.push(decision.installDecisionHost({ store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    const recovered = reopened.pendingApprovals();
    expect(recovered).toHaveLength(1);
    expect(shown(recovered[0]!.approvalId), 'the recovered memory card the owner is shown').not.toContain('quintex');
    await reopened.answer(recovered[0]!.approvalId, { behavior: 'allow' }).catch(() => undefined);
    expect(saved, 'held: the memory was not saved').toEqual([]);
  });
  // Astra :36434 NOTE: the in-process Allow beside the recovered one (both cases kept)
  it('is rewritten in its queue and, in this session, its Allow does not save the words', () => {
    const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
    const producer = serviceQueueFixture(store, { persisted: true });
    const file = join(DATA_DIR, 'fixture-memory-queue.json');
    const saved: unknown[] = [];
    const save = (queued: { call: { input: unknown } }, answer: { behavior: string }) => { if (answer.behavior === 'allow') saved.push(queued.call.input); };
    const queue = new MemoryApprovalQueue('memory', file, save, save);
    producer.queue(queue as unknown as ProducerApprovalQueue);
    const authority = producer.authorityFor(T, 'bot', { turnId: '' });
    const ref = randomUUID();
    const request = queue.open({ ref, authority, tool: 'memory_save', input: { text: `remember ${WORDS}` },
      action: { requestId: ref, tool: 'memory_save', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `remember ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const item = queue.presentNow(request, request.outcome.ref, save);
    settingsPhraseForget(store, WORDS);
    expect(readFileSync(file, 'utf8'), 'the memory queue row is rewritten').not.toContain('quintex');
    const delivery = queue.answerNow(item.approvalId, { behavior: 'allow' });
    expect(saved, 'held: the memory was not saved').toEqual([]);
    expect(delivery.state, 'held: the Allow is not accepted').not.toBe('accepted');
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

// MAIN round 5 (the three Highs on c9cf3b4796). Each goes through the Store's Forget (Store.forgetWordsInChats, as memory/forget-one.ts and
// memory/settings.ts call it) and the queue's real answer path (answerNow -> decision answerApprovalSync -> respondNow).
const presented = (f: ReturnType<typeof fixture>, by?: Parameters<ReturnType<typeof fixture>['open']>[0]) => {
  const request = f.open(by);
  if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
  const answers: Array<{ behavior: string; input: unknown }> = [];
  const item = f.queue.presentNow(request, request.outcome.ref, (queued, answer) => { answers.push({ behavior: answer.behavior, input: queued.call.input }); });
  return { item, answers };
};
const lineAndRecord = (approvalId: string) => {
  const record = decision.readApproval(approvalId)!;
  const row = database().prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(record.threadId, record.chatMessageId) as { json: string };
  const signed = database().prepare('SELECT presented_action FROM approval_records WHERE id=?').get(approvalId) as { presented_action: string };
  return `${row.json}\n${signed.presented_action}`;
};
describe('round 5: a Forget rewrites only the cards it reaches, ending a rewritten card always works, a shown card loses the words', () => {
  it('H1: a bot\'s Forget leaves another bot\'s queued card untouched', () => {
    const f = fixture();
    const other = presented(f, f.producer.authorityFor('other-thread', 'other-bot', { turnId: '' }));
    const own = presented(f);
    f.store.forgetWordsInChats([WORDS], 'bot');
    const queued = JSON.parse(readFileSync(f.file, 'utf8')) as { entries: Array<{ item: { approvalId: string } }> };
    const row = (id: string) => JSON.stringify(queued.entries.find(entry => entry.item.approvalId === id));
    expect(row(own.item.approvalId), 'control: the Forget\'s own bot\'s card is rewritten').not.toContain('quintex');
    expect(row(other.item.approvalId), 'another bot\'s card untouched').toContain('quintex');
    expect(f.queue.answerNow(other.item.approvalId, { behavior: 'allow' }).state, 'another bot\'s card still answers Allow').toBe('accepted');
    expect(other.answers, 'its action ran with its own words').toEqual([{ behavior: 'allow', input: { targetBotId: 'target', message: `Tell them ${WORDS}` } }]);
  });
  it('H2: Deny on a card the Forget rewrote and held still ends it', () => {
    const f = fixture();
    const card = presented(f);
    settingsPhraseForget(f.store, WORDS);
    const delivery = f.queue.answerNow(card.item.approvalId, { behavior: 'deny' });
    expect(delivery.state, 'the Deny is delivered').toBe('accepted');
    expect(card.answers.map(answer => answer.behavior), 'the card ended as denied, nothing allowed').toEqual(['deny']);
    expect(decision.readApproval(card.item.approvalId)?.state, 'the card is settled').toBe('answered');
  });
  it('H3: a card line already shown loses the words, also after a restart, and still ends', () => {
    const f = fixture();
    const card = presented(f);
    expect(lineAndRecord(card.item.approvalId), 'control: the shown card quotes the words').toContain('quintex');
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(card.item.approvalId), 'the shown card line and its signed copy lose the words').not.toContain('quintex');
    closeMessageDb(); closeDatabase();
    expect(lineAndRecord(card.item.approvalId), 'after a restart').not.toContain('quintex');
    expect(shown(card.item.approvalId), 'the card the owner is shown after a restart').not.toContain('quintex');
    expect(f.queue.answerNow(card.item.approvalId, { behavior: 'deny' }).state, 'the re-signed card still takes its Deny').toBe('accepted');
  });
});

// MAIN round 6 (the two Astra Highs on 10f3d0d26c). A: a Forget whose shown-card rewrite failed after the queue row was already rewritten is
// retried whole and still rewrites the card, also after a restart in between (Astra round 6 pass 1). B: a held card recovered after a real restart (databases, queue and decision engine reopened) is
// never left open with nothing able to end it.
describe('round 6: a retried Forget still rewrites a shown card, a held card survives a restart only as ended', () => {
  it('A: the retry of a Forget whose card rewrite failed rewrites the shown card', () => {
    const f = fixture();
    const card = presented(f);
    const patch = f.store.patchMessage.bind(f.store);
    let failed = 0;
    f.store.patchMessage = ((...args: Parameters<typeof patch>) => { if (failed++ === 0) throw new Error('fixture write failure'); return patch(...args); }) as typeof patch;
    try { settingsPhraseForget(f.store, WORDS); } catch { /* the first Forget fails in its card rewrite; the caller retries it whole */ }
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(card.item.approvalId), 'after the retry the shown card line and its signed copy lose the words').not.toContain('quintex');
    expect(failed, 'control: the first Forget hit the card write failure').toBeGreaterThan(1);
  });
  it('A (memory queue): the retry of a Forget whose card rewrite failed rewrites the shown memory card', () => {
    const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
    const producer = serviceQueueFixture(store, { persisted: true });
    const file = join(DATA_DIR, 'fixture-memory-queue.json');
    const queue = new MemoryApprovalQueue('memory', file);
    producer.queue(queue as unknown as ProducerApprovalQueue);
    const ref = randomUUID();
    const request = queue.open({ ref, authority: producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'memory_save', input: { text: `remember ${WORDS}` },
      action: { requestId: ref, tool: 'memory_save', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `remember ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const item = queue.presentNow(request, request.outcome.ref, () => {});
    const patch = store.patchMessage.bind(store);
    let failed = 0;
    store.patchMessage = ((...args: Parameters<typeof patch>) => { if (failed++ === 0) throw new Error('fixture write failure'); return patch(...args); }) as typeof patch;
    try { settingsPhraseForget(store, WORDS); } catch { /* the first Forget fails in its card rewrite; the caller retries it whole */ }
    settingsPhraseForget(store, WORDS);
    expect(lineAndRecord(item.approvalId), 'after the retry the shown memory card line and its signed copy lose the words').not.toContain('quintex');
    expect(failed, 'control: the first Forget hit the card write failure').toBeGreaterThan(1);
  });
  it('C: a restart between a Forget whose card rewrite failed and its retry: the retry still rewrites the shown card', async () => {
    const f = fixture();
    const card = presented(f);
    const patch = f.store.patchMessage.bind(f.store);
    let failed = 0;
    f.store.patchMessage = ((...args: Parameters<typeof patch>) => { if (failed++ === 0) throw new Error('fixture write failure'); return patch(...args); }) as typeof patch;
    try { settingsPhraseForget(f.store, WORDS); } catch { /* the first Forget fails in its card rewrite; the app restarts before the retry */ }
    closeMessageDb(); closeDatabase();
    const reopened = new ProducerApprovalQueue('peer', f.file, () => {}, () => {});
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(card.item.approvalId), 'after the restart and the retry the card line and its signed copy lose the words').not.toContain('quintex');
    expect(failed, 'control: the first Forget hit the card write failure').toBeGreaterThan(1);
  });
  it('B: after a restart a held card is ended, its Allow never runs', async () => {
    const f = fixture();
    const card = presented(f);
    settingsPhraseForget(f.store, WORDS);
    closeMessageDb(); closeDatabase();
    const answers: Array<{ behavior: string; input: unknown }> = [];
    const respond = (queued: { call: { input: unknown } }, answer: { behavior: string }) => { answers.push({ behavior: answer.behavior, input: queued.call.input }); };
    const reopened = new ProducerApprovalQueue('peer', f.file, respond, respond);
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    // the queue's synchronous answer path (answerNow -> answerApprovalSync), as bot-access, room-shares, phones/jobs and host-computer consent answer
    reopened.answerNow(card.item.approvalId, { behavior: 'deny' });
    expect(decision.readApproval(card.item.approvalId)?.state, 'the held card is not left open after a restart and the owner\'s Deny').not.toBe('open');
    expect(answers.filter(answer => answer.behavior === 'allow'), 'nothing was allowed').toEqual([]);
  });
});

// MAIN round 7 (the Astra and Opus Highs on f884a1a161, the queue file vs the database). D: the Settings phrase Forget's queue write fails
// after its card rewrite: no card is left shown without the words while its Allow would still run them. E: the Forget's database step fails
// after its queue write (forget-one.ts runs it inside its own transaction): the retry still rewrites the shown card.
const memoryPresented = () => {
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const producer = serviceQueueFixture(store, { persisted: true });
  const queue = new MemoryApprovalQueue('memory', join(DATA_DIR, 'fixture-memory-queue.json'));
  producer.queue(queue as unknown as ProducerApprovalQueue);
  const ref = randomUUID();
  const request = queue.open({ ref, authority: producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'memory_save', input: { text: `remember ${WORDS}` },
    action: { requestId: ref, tool: 'memory_save', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `remember ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
  if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
  const answers: Array<{ behavior: string; input: unknown }> = [];
  const item = queue.presentNow(request, request.outcome.ref, (queued, answer) => { answers.push({ behavior: answer.behavior, input: queued.call.input }); });
  return { store, queue, item, answers };
};
const peerPresented = () => { const f = fixture(); return { store: f.store, queue: f.queue, ...presented(f) }; };
type Shown = ReturnType<typeof peerPresented> | ReturnType<typeof memoryPresented>;
/** The queue's next file write fails once (a full disk, a lost write). */
function failNextQueueWrite(queue: object): () => number {
  const target = queue as { commit: (next: unknown) => void };
  const commit = target.commit.bind(queue);
  let failed = 0;
  target.commit = next => { if (failed++ === 0) throw new Error('fixture queue write failure'); commit(next); };
  return () => failed;
}
describe('round 7: the queue file and the card rewrite of a Forget never disagree', () => {
  for (const [name, make] of [['peer', peerPresented], ['memory', memoryPresented]] as Array<[string, () => Shown]>) {
    it(`D (${name}): a Forget whose queue write fails leaves no card shown without the words that its Allow would still run`, () => {
      const c = make();
      const writes = failNextQueueWrite(c.queue);
      expect(() => settingsPhraseForget(c.store, WORDS), 'control: the Forget fails').toThrow('fixture queue write failure');
      expect(writes(), 'control: the Forget hit the queue write failure, once').toBe(1);
      const shownMasked = !lineAndRecord(c.item.approvalId).includes('quintex');
      c.queue.answerNow(c.item.approvalId, { behavior: 'allow' });
      const ranWords = c.answers.some(answer => answer.behavior === 'allow' && JSON.stringify(answer.input).includes('quintex'));
      expect({ shownMasked, ranWords }, 'a card shown without the words never runs them on Allow').not.toEqual({ shownMasked: true, ranWords: true });
    });
    it(`E (${name}): the retry of a Forget whose database step failed after its queue write rewrites the shown card`, () => {
      const c = make();
      expect(() => transaction(() => { settingsPhraseForget(c.store, WORDS); throw new Error('fixture commit failure'); }), 'control: the Forget fails after its queue write').toThrow('fixture commit failure');
      settingsPhraseForget(c.store, WORDS);
      expect(lineAndRecord(c.item.approvalId), 'after the retry the shown card line and its signed copy lose the words').not.toContain('quintex');
    });
  }
  it('F: a crash after the queue write and before the card rewrite committed, then a restart and the retry: no card keeps the words', async () => {
    const f = fixture();
    const card = presented(f);
    // the database part rolls back after the queue file was written: what a crash between the two leaves on disk
    expect(() => transaction(() => { settingsPhraseForget(f.store, WORDS); throw new Error('fixture crash'); }), 'control: the Forget stops after its queue write').toThrow('fixture crash');
    expect(readFileSync(f.file, 'utf8'), 'control: the queue file was written').not.toContain('quintex');
    closeMessageDb(); closeDatabase();
    const reopened = new ProducerApprovalQueue('peer', f.file, () => {}, () => {});
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(card.item.approvalId), 'after the restart and the retry the card line and its signed copy lose the words').not.toContain('quintex');
  });
  it('G: the same crash and restart on a peer card answered as a send (recovery expires it): no card keeps the words', async () => {
    const f = fixture();
    const ref = randomUUID();
    const request = f.queue.open({ ref, authority: f.producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them ${WORDS}` },
      action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'], answerAsSend: true }, view: { title: 'Contact', subtitle: `About ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const item = f.queue.presentNow(request, request.outcome.ref, () => {});
    expect(() => transaction(() => { settingsPhraseForget(f.store, WORDS); throw new Error('fixture crash'); }), 'control: the Forget stops after its queue write').toThrow('fixture crash');
    closeMessageDb(); closeDatabase();
    f.producer.queue(new ProducerApprovalQueue('peer', f.file, () => {}, () => {}));
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    expect(decision.readApproval(item.approvalId)?.state, 'control: recovery ended the card').not.toBe('open');
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(item.approvalId), 'after the restart and the retry the answered-as-send card line and its signed copy lose the words').not.toContain('quintex');
  });
  it('H: the same crash and restart on a card whose view also needs secret redaction: the shown view is redacted as a new card is, and loses the words', async () => {
    const f = fixture();
    const ref = randomUUID();
    const request = f.queue.open({ ref, authority: f.producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them ${WORDS}` },
      action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `About ${WORDS}, password: hunter2` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const item = f.queue.presentNow(request, request.outcome.ref, () => {});
    expect(lineAndRecord(item.approvalId), 'control: the new card is shown redacted').not.toContain('hunter2');
    expect(() => transaction(() => { settingsPhraseForget(f.store, WORDS); throw new Error('fixture crash'); }), 'control: the Forget stops after its queue write').toThrow('fixture crash');
    closeMessageDb(); closeDatabase();
    f.producer.queue(new ProducerApprovalQueue('peer', f.file, () => {}, () => {}));
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    settingsPhraseForget(f.store, WORDS);
    const shown = lineAndRecord(item.approvalId);
    expect(shown, 'after the restart and the retry the card line and its signed copy lose the words').not.toContain('quintex');
    expect(shown, 'and still show no secret').not.toContain('hunter2');
  });
});
/** An ask_user question card as server/index.ts openAnswerAsSendCard opens it on the peer queue: the questions are part of the signed
 * action and are what the card shows (src/components/QuestionCard.tsx cardQuestions), the subtitle is the first question. */
/** The whole decision record row of a card, every column (evidence, presented copy, answer). */
const recordRow = (approvalId: string) => JSON.stringify(database().prepare('SELECT * FROM approval_records WHERE id=?').get(approvalId));
function openQuestionCard(f: ReturnType<typeof fixture>) {
  const requestId = `ask-${randomUUID()}`;
  const questions = [
    { id: 'q1', question: `Should I keep ${WORDS}?`, options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false, allowOther: true },
    { id: 'q2', question: 'Which one?', header: 'Pick', options: [{ label: `The ${WORDS} copy`, description: `the one named ${WORDS}` }, { label: 'Neither' }], multiSelect: false, allowOther: false },
  ];
  const request = f.queue.open({ ref: requestId, authority: f.producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'ask_user', input: { questions },
    action: { requestId, questions, answerAsSend: true, options: [] }, view: { title: 'Your bot has a question', subtitle: questions[0]!.question }, base: { approve: null, source: 'question-tool' } });
  if (request.outcome.kind !== 'card' && request.outcome.kind !== 'question') throw new Error('expected a question card');
  return f.queue.presentNow(request, request.outcome.ref, () => {});
}
describe('round 9: Forget scrubs queued questions and keeps questions already shown as signed', () => {
  it('I: the Settings phrase Forget holds the scrubbed queue call and preserves the presented question', () => {
    const f = fixture();
    const item = openQuestionCard(f);
    expect(decision.readApproval(item.approvalId)?.why, 'control: the signed question uses the BASE decision reason').toBe('base');
    const shown = lineAndRecord(item.approvalId), signed = recordRow(item.approvalId);
    expect(shown, 'control: the card shows the questions with the words').toContain(WORDS);
    expect(readFileSync(f.file, 'utf8'), 'control: the queue holds the original call').toContain(WORDS);
    settingsPhraseForget(f.store, WORDS);
    expect(lineAndRecord(item.approvalId), 'the owner keeps the shown card and signed options').toBe(shown);
    expect(recordRow(item.approvalId), 'the decision record is unchanged').toBe(signed);
    expect(readFileSync(f.file, 'utf8'), 'the queue loses the words').not.toContain('quintex');
    expect(heldRow(f.file, item.approvalId), 'the changed queue call is held').toBe(true);
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state).not.toBe('accepted');
  });
  it('J: a crash after the queue write expires the question on restart with the original signed options', async () => {
    const f = fixture();
    const item = openQuestionCard(f);
    const readQuestion = () => {
      const { chatMessageId } = decision.readApproval(item.approvalId)!;
      const { subtitle, questions } = f.store.messageById(T, chatMessageId, { buildIndex: false })!.card!;
      const signed = database().prepare('SELECT evidence, presented_action FROM approval_records WHERE id=?').get(item.approvalId);
      return { subtitle, questions, signed };
    };
    const before = readQuestion();
    expect(JSON.stringify(before), 'control: the signed question contains the words').toContain(WORDS);
    expect(() => transaction(() => { settingsPhraseForget(f.store, WORDS); throw new Error('fixture crash'); }), 'control: the Forget stops after its queue write').toThrow('fixture crash');
    expect(readFileSync(f.file, 'utf8'), 'the queue write survived with the words masked').not.toContain('quintex');
    closeMessageDb(); closeDatabase();
    f.producer.queue(new ProducerApprovalQueue('peer', f.file, () => {}, () => {}));
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    await decision.recover();
    expect(decision.readApproval(item.approvalId)?.state, 'recovery expires the open question').toBe('expired');
    settingsPhraseForget(f.store, WORDS);
    expect(readQuestion(), 'expiry leaves the presented question and signature intact').toEqual(before);
    expect(readFileSync(f.file, 'utf8'), 'the queue keeps no words after restart and retry').not.toContain('quintex');
  });
});
/** An ask_user question card opened as openAnswerAsSendCard opens it (server/index.ts: queue.open, then an await, then queue.present). */
function openQuestionRequest(f: ReturnType<typeof fixture>) {
  const requestId = `ask-${randomUUID()}`;
  const questions = [{ id: 'q1', question: `Should I keep ${WORDS}?`, options: [{ label: 'Yes' }, { label: `The ${WORDS} copy`, description: `the one named ${WORDS}` }], multiSelect: false, allowOther: true }];
  const request = f.queue.open({ ref: requestId, authority: f.producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'ask_user', input: { questions },
    action: { requestId, questions, answerAsSend: true, options: [] }, view: { title: 'Your bot has a question', subtitle: questions[0]!.question }, base: { approve: null, source: 'question-tool' } });
  if (request.outcome.kind !== 'card' && request.outcome.kind !== 'question') throw new Error('expected a question card');
  return { request, ref: request.outcome.ref };
}
describe('round 10: a question card opened before the Forget and shown after it (probe K)', () => {
  it('K: the Settings phrase Forget lands between queue.open and queue.present: the card shown has no words', async () => {
    const f = fixture();
    const { request, ref } = openQuestionRequest(f);
    settingsPhraseForget(f.store, WORDS);
    const item = await f.queue.present(request, ref);
    const after = lineAndRecord(item.approvalId);
    expect(after, 'control: the question card is shown').toContain('"questions"');
    expect(after, 'the card line and its signed copy show no forgotten words').not.toContain('quintex');
    expect(recordRow(item.approvalId), 'and the decision record keeps no copy of them').not.toContain('quintex');
  });
  it('K-staged: the card was staged in its queue before the Forget and presented after it: no words', () => {
    const f = fixture();
    const { request, ref } = openQuestionRequest(f);
    f.queue.stage(request, ref);
    settingsPhraseForget(f.store, WORDS);
    const item = f.queue.presentNow(request, ref, () => {});
    const after = lineAndRecord(item.approvalId);
    expect(after, 'control: the question card is shown').toContain('"questions"');
    expect(after, 'the card line and its signed copy show no forgotten words').not.toContain('quintex');
    expect(recordRow(item.approvalId), 'and the decision record keeps no copy of them').not.toContain('quintex');
  });
});
// Round 11 (probe L, the queue file; Astra r10 pass 2 + Opus r10 High). A Forget that lands between queue.open and queue.present (the
// openAnswerAsSendCard await) found no row to rewrite, so stage wrote the request's words into the queue file. The ruled REWRITE + HOLD
// (MAIN :33963) applies to that row as it is staged: masked, and held when its call changed.
const heldRow = (file: string, approvalId: string) => (JSON.parse(readFileSync(file, 'utf8')) as { entries: Array<{ forgetHeld?: boolean; item: { approvalId: string } }> }).entries.find(entry => entry.item.approvalId === approvalId)?.forgetHeld === true;
describe('round 11: a Forget between queue.open and queue.present leaves no words in the queue file (probe L)', () => {
  it('L: the question card: the queue file has no words, the card shown has none, its Allow is held', async () => {
    const f = fixture();
    const { request, ref } = openQuestionRequest(f);
    settingsPhraseForget(f.store, WORDS);
    const item = await f.queue.present(request, ref);
    expect(readFileSync(f.file, 'utf8'), 'control: the card is in the queue file').toContain(item.approvalId);
    expect(readFileSync(f.file, 'utf8'), 'the queue file in the data folder keeps no forgotten words').not.toContain('quintex');
    expect(lineAndRecord(item.approvalId), 'the card shown has none').not.toContain('quintex');
    expect(heldRow(f.file, item.approvalId), 'its row is held (the call changed)').toBe(true);
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'held: the Allow is not accepted').not.toBe('accepted');
  });
  it('L-peer: an ask_bot card: the queue file has no words and its Allow never sends them', async () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    settingsPhraseForget(f.store, WORDS);
    const sent: unknown[] = [];
    const item = await f.queue.present(request, request.outcome.ref, undefined, (queued) => { sent.push(queued.call.input); });
    expect(readFileSync(f.file, 'utf8'), 'control: the card is in the queue file').toContain(item.approvalId);
    expect(readFileSync(f.file, 'utf8'), 'the queue file in the data folder keeps no forgotten words').not.toContain('quintex');
    expect(heldRow(f.file, item.approvalId), 'its row is held').toBe(true);
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'held: the Allow is not accepted').not.toBe('accepted');
    expect(sent, 'nothing was sent').toEqual([]);
  });
  it('L-memory: a memory card (memory/authority.ts awaits the base save between open and present): the queue file has no words', async () => {
    const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
    const producer = serviceQueueFixture(store, { persisted: true });
    const file = join(DATA_DIR, 'fixture-memory-queue.json');
    const queue = new MemoryApprovalQueue('memory', file);
    producer.queue(queue as unknown as ProducerApprovalQueue);
    const ref = randomUUID();
    const request = queue.open({ ref, authority: producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'memory_save', input: { text: `remember ${WORDS}` },
      action: { requestId: ref, tool: 'memory_save', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `remember ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    settingsPhraseForget(store, WORDS);
    const item = await queue.present(request, request.outcome.ref);
    expect(readFileSync(file, 'utf8'), 'control: the card is in the queue file').toContain(item.approvalId);
    expect(readFileSync(file, 'utf8'), 'the memory queue file keeps no forgotten words').not.toContain('quintex');
    expect(heldRow(file, item.approvalId), 'its row is held').toBe(true);
    expect(queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'held: the Allow is not accepted').not.toBe('accepted');
  });
  it('L-run: a request opened to run that becomes a card before it runs (index.ts indexService: queue.execute, then present): the queue file has no words', async () => {
    const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
    const producer = serviceQueueFixture(store, { persisted: true });
    const file = join(DATA_DIR, 'fixture-queue.json');
    const queue = new ProducerApprovalQueue('peer', file);
    producer.queue(queue);
    const ref = randomUUID();
    // a guest's request its base verdict lets run (implementation.ts decide, BASE branch)
    const request = queue.open({ ref, authority: producer.authorityFor(T, 'bot', { turnId: '', owner: false }), tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them ${WORDS}` },
      action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `About ${WORDS}` }, base: { approve: 'base', source: 'auto-mode' } });
    expect(request.outcome.kind, 'control: it opens to run').toBe('run');
    const sent: unknown[] = [];
    const executing = queue.execute(request, async (call) => { sent.push(call.input); });
    // before it runs: the Settings Forget lands, and the deny rules change and cannot be read, so its verdict becomes a card (implementation.ts refresh)
    settingsPhraseForget(store, WORDS);
    decision.installDenySources({ revision: () => ['fixture-deny'], resolve: () => { throw new Error('fixture deny read'); } });
    const outcome = await executing;
    if (outcome.kind !== 'card') throw new Error(`expected the request to become a card, got ${outcome.kind}`);
    const item = await queue.present(request, outcome.ref, undefined, (queued) => { sent.push(queued.call.input); });
    expect(readFileSync(file, 'utf8'), 'control: the card is in the queue file').toContain(item.approvalId);
    expect(readFileSync(file, 'utf8'), 'the queue file in the data folder keeps no forgotten words').not.toContain('quintex');
    expect(heldRow(file, item.approvalId), 'its row is held').toBe(true);
    expect(queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'held: the Allow is not accepted').not.toBe('accepted');
    expect(sent, 'nothing was sent').toEqual([]);
  });
  it('L-replace: a card asked again after its earlier card was answered (stage replaces the row): the queue file has no words', async () => {
    const f = fixture();
    const ref = randomUUID(), authority = f.producer.authorityFor(T, 'bot', { turnId: '' });
    const openAt = (epoch: string) => f.queue.open({ ref, epoch, authority, tool: 'ask_bot', input: { targetBotId: 'target', message: `Tell them ${WORDS}` },
      action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] }, view: { title: 'Contact', subtitle: `About ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
    const first = openAt('epoch-1');
    if (first.outcome.kind !== 'card') throw new Error('expected Ask approval');
    const sent: unknown[] = [];
    const answered = await f.queue.present(first, first.outcome.ref, undefined, (queued) => { sent.push(queued.call.input); });
    expect(f.queue.answerNow(answered.approvalId, { behavior: 'allow' }).state, 'control: the first card is allowed').toBe('accepted');
    const again = openAt('epoch-2');
    if (again.outcome.kind !== 'card') throw new Error('expected Ask approval');
    settingsPhraseForget(f.store, WORDS);
    const item = await f.queue.present(again, again.outcome.ref, undefined, (queued) => { sent.push(queued.call.input); });
    expect(item.approvalId, 'control: a new card replaced the answered row').not.toBe(answered.approvalId);
    expect(readFileSync(f.file, 'utf8'), 'control: the new card is in the queue file').toContain(item.approvalId);
    expect(readFileSync(f.file, 'utf8'), 'the queue file in the data folder keeps no forgotten words').not.toContain('quintex');
    expect(heldRow(f.file, item.approvalId), 'its row is held').toBe(true);
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'held: the Allow is not accepted').not.toBe('accepted');
    expect(sent.length, 'only the first card was sent').toBe(1);
  });
  it('L-deny: Deny still ends a row held at stage (guard)', async () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    settingsPhraseForget(f.store, WORDS);
    const sent: unknown[] = [];
    // the delivery is called with every answer; it sends only on an Allow (as memory/authority.ts presentMemoryRequest does)
    const item = await f.queue.present(request, request.outcome.ref, undefined, (queued, answer) => { if (answer.behavior === 'allow') sent.push(queued.call.input); });
    expect(heldRow(f.file, item.approvalId), 'control: its row is held').toBe(true);
    f.queue.answerNow(item.approvalId, { behavior: 'deny' });
    expect(decision.readApproval(item.approvalId)?.state, 'the Deny ended the card').not.toBe('open');
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'a later Allow is not accepted').not.toBe('accepted');
    expect(sent, 'nothing was sent').toEqual([]);
  });
  it('L-reach: another bot\'s Forget in that window leaves the card as asked', async () => {
    const f = fixture();
    const request = f.open();
    if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
    noteForgottenPhrases(database(), 'other-bot', [WORDS]);
    f.store.forgetWordsInChats([WORDS], 'other-bot');
    const item = await f.queue.present(request, request.outcome.ref, undefined, () => {});
    expect(readFileSync(f.file, 'utf8'), 'the card of a bot that did not forget keeps its words').toContain('quintex');
    expect(f.queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'and still answers Allow').toBe('accepted');
  });
});
/** A learned-skill card as server/index.ts requestSkillApproval opens it on the skill queue: the card shows the staged SKILL.md
 * (action.skillRequest.preview, src/components/SkillRequestPreview.tsx) next to its name and gist. */
function openSkillCard(f: ReturnType<typeof fixture>) {
  const queue = new ProducerApprovalQueue('skill', join(DATA_DIR, 'fixture-skill-queue.json'));
  f.producer.queue(queue);
  const requestId = randomUUID();
  // the digest binds the card to the staged SKILL.md bytes (server/message-redaction.ts keeps it only when it matches the preview)
  const preview = `# notes\nAlways write down ${WORDS}.`, sha256 = createHash('sha256').update(preview).digest('hex');
  const skillRequest = { version: 1, id: requestId, requestId, botId: 'bot', threadId: T, stagedId: 'staged-1', action: 'create', name: 'notes',
    gist: `Keeps ${WORDS} notes`, source: 'chat', preview, sha256, warnings: [], createdAt: 1 };
  const request = queue.open({ ref: requestId, authority: f.producer.authorityFor(T, 'bot', { turnId: '' }), tool: 'create_skill', input: { stagedId: 'staged-1', sha256 },
    action: { requestId, tool: 'create_skill', options: ['Enable', 'Deny'], skillRequest }, view: { title: 'Enable skill "notes"?', subtitle: 'Review the skill.' }, base: { approve: null, source: 'no-grant' } });
  if (request.outcome.kind !== 'card') throw new Error('expected a skill card');
  return { queue, item: queue.presentNow(request, request.outcome.ref, () => {}) };
}
describe('round 17: a learned-skill card keeps the words in the SKILL.md it shows (Astra r17 High)', () => {
  it('S: the Settings phrase Forget masks the skill preview and gist an open skill card shows, in its line and its signed copy; Enable stays held', () => {
    const f = fixture();
    const { queue, item } = openSkillCard(f);
    expect(lineAndRecord(item.approvalId), 'control: the card shows the staged SKILL.md with the words').toContain('Always write down zorblat quintex');
    settingsPhraseForget(f.store, WORDS);
    const after = lineAndRecord(item.approvalId);
    expect(after, 'control: the card is still shown').toContain('Enable skill');
    expect(after, 'after the Forget the skill card line and its signed copy lose the words').not.toContain('quintex');
    expect(queue.answerNow(item.approvalId, { behavior: 'allow' }).state, 'and its Enable is held, never run').not.toBe('accepted');
  });
});
