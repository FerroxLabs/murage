// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :33839 (owners: this witness = q1026-racesvc; the S1 design = q1026-revokesimple; the Forget promise = Sean). Under
// DESIGN-REVOKE-SIMPLE-1026 S1 a card in another chat that quotes forgotten words is caught by the Settings phrase Forget. A queued service
// card keeps its view in the durable queue, written before the Forget. Invariant: the card line the owner is shown after the Forget, at its
// first presentation or when recovery presents it after a restart, never holds the words (store.ts appendApprovalCard). Made-up words only.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import * as decision from '../decision/index.ts';
import { closeMessageDb } from '../message-db.ts';
import { ProducerApprovalQueue } from '../narrow-denials.ts';
import { Store } from '../store.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { serviceQueueFixture } from '../testing/service-queue-fixture.ts';
import { noteForgottenPhrases } from './forgotten-phrases.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const WORDS = 'zorblat quintex', T = 'fixture-thread';
const releases: Array<() => void> = [];
beforeEach(() => {
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  new WritetimeFixture(database()).cert(true);
});
afterEach(() => { for (const release of releases.splice(0)) release(); });

function fixture() {
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const producer = serviceQueueFixture(store, { persisted: true });
  const file = join(DATA_DIR, 'fixture-queue.json');
  const queue = new ProducerApprovalQueue('peer', file);
  producer.queue(queue);
  const authority = producer.authorityFor(T, 'bot', { turnId: '' });
  const ref = randomUUID();
  const request = queue.open({ ref, authority, tool: 'ask_bot', input: { targetBotId: 'target', message: 'Fixture contact' },
    action: { requestId: ref, tool: 'ask_bot', options: ['Allow', 'Deny'] },
    view: { title: `Contact ${WORDS}`, subtitle: `About ${WORDS}`, detail: `Detail ${WORDS}` }, base: { approve: null, source: 'no-grant' } });
  if (request.outcome.kind !== 'card') throw new Error('expected Ask approval');
  queue.stage(request, request.outcome.ref); // durable in the queue before the Forget
  return { store, producer, queue, file, request, ref: request.outcome.ref };
}
/** memory/settings.ts memcoreChats for a Settings phrase Forget (botId null): every bot's forgotten list, then every chat. */
function settingsPhraseForget(store: Store): void {
  for (const bot of store.bots.map(entry => entry.id).concat('bot')) noteForgottenPhrases(database(), bot, [WORDS]);
  store.forgetPhraseInChats(WORDS, null);
}
/** The card line the owner is shown: its stored row in messages.db. */
function cardLine(approvalId: string): string {
  const record = decision.readApproval(approvalId);
  const row = record ? database().prepare('SELECT json FROM messages WHERE thread_id=? AND id=?').get(record.threadId, record.chatMessageId) as { json: string } | undefined : undefined;
  expect(row?.json, 'the card line is written (control: its subtitle prefix)').toContain('About');
  return row!.json;
}

describe('a queued service card after the Settings phrase Forget of words its view quotes', () => {
  it('is shown at its first presentation without the words', () => {
    const f = fixture();
    settingsPhraseForget(f.store);
    const item = f.queue.presentNow(f.request, f.ref, () => {});
    const line = cardLine(item.approvalId);
    expect(line, 'the card the owner is shown').not.toContain('quintex');
    expect(line, 'the words are marked as forgotten').toContain('[forgotten]');
  });
  it('is shown after a restart, presented by recovery, without the words', async () => {
    const f = fixture();
    settingsPhraseForget(f.store);
    const reopened = new ProducerApprovalQueue('peer', f.file);
    f.producer.queue(reopened);
    releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
    expect(decision.openApprovals(), 'nothing was presented before the restart').toEqual([]);
    await decision.recover();
    const recovered = reopened.pendingApprovals();
    expect(recovered).toHaveLength(1);
    expect(decision.readApproval(recovered[0]!.approvalId)?.state, 'recovery presented the queued card').toBe('open');
    expect(cardLine(recovered[0]!.approvalId), 'the recovered card the owner is shown').not.toContain('quintex');
  });
  it('control: a card with no forgotten words is shown as written', () => {
    const f = fixture();
    const item = f.queue.presentNow(f.request, f.ref, () => {});
    expect(cardLine(item.approvalId), 'no Forget, nothing masked').toContain(`About ${WORDS}`);
  });
});
