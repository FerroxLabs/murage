// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :36440 on ASTRA :36434 (owners: this hold and its witnesses = q1026-t2fix, intake = q1026-final, the Forget promise = Sean).
// A held venue post (index.ts serveVenuePost) keeps its words in venue_posts; its queued card carries only { heldId } in the call and a
// preview in the view. The Settings phrase Forget masks the preview, but the call does not change, so before this fix its "Post it" still
// posted the stored words (venue-post.ts answerHeldVenuePost). Invariant: after a Forget of words the stored post holds, its Allow is held
// (never posts), in this session and recovered after a restart, also when the words sit past the 280-character preview; Deny and Cancel
// still end the card; a Forget of other words leaves Post it working. Made-up words only.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from './config.ts';
import { closeDatabase, database } from './database.ts';
import * as decision from './decision/index.ts';
import { closeMessageDb } from './message-db.ts';
import { noteForgottenPhrases } from './memory/forgotten-phrases.ts';
import { WritetimeFixture } from './memory/testing/writetime-fixture.ts';
import { ProducerApprovalQueue } from './narrow-denials.ts';
import { Store } from './store.ts';
import { removeTempDirSync } from './testing/cleanup.ts';
import { serviceQueueFixture } from './testing/service-queue-fixture.ts';
import { heldVenuePost, holdVenuePost, moveVenuePost, venuePostRequestId } from './venue-post-held.ts';

const WORDS = 'zorblat quintex', T = 'source-thread';
const releases: Array<() => void> = [];
beforeEach(() => {
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  new WritetimeFixture(database()).cert(true);
});
afterEach(() => { for (const release of releases.splice(0)) release(); });

/** The publish queue as index.ts:17586 fills it: the post's words go to venue_posts, the call names only the held row. */
function fixture(text: string) {
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const producer = serviceQueueFixture(store, { persisted: true });
  const file = join(DATA_DIR, 'fixture-publish-queue.json');
  const posted: string[] = [];
  // index.ts acceptIndexVenuePost -> answerHeldVenuePost: Allow posts the stored row's text, Deny declines it
  const accept = (item: { call: { input: unknown } }, answer: { behavior: string }) => {
    const heldId = (item.call.input as { heldId: string }).heldId, row = heldVenuePost(database(), heldId)!;
    if (answer.behavior === 'allow') { moveVenuePost(database(), heldId, 'held', 'posted'); posted.push(row.text); }
    else moveVenuePost(database(), heldId, 'held', 'declined');
  };
  const queue = new ProducerApprovalQueue('publish', file, accept, accept);
  producer.queue(queue);
  const authority = producer.authorityFor(T, 'bot', { turnId: '' });
  const heldId = `vpost-${randomUUID()}`;
  holdVenuePost(database(), { id: heldId, botId: 'bot', threadId: T, origin: 'desktop', requestMessageId: 'req-1', requestHash: 'hash-1',
    venueId: 'room-1', targetThreadId: 'room-thread', text, stableId: heldId, lineage: '[]' });
  const ref = venuePostRequestId(heldId);
  const request = queue.open({ ref, authority, tool: 'venue_post', input: { heldId },
    action: { requestId: ref, tool: 'venue_post', publish: { opId: ref }, options: ['Post it', "Don't post"] },
    view: { title: 'Bot wants to post in Room', subtitle: text.length > 280 ? `${text.slice(0, 280)}…` : text }, base: { approve: null, source: 'no-grant' } });
  if (request.outcome.kind !== 'card') throw new Error('expected the held post card');
  const item = queue.presentNow(request, request.outcome.ref, accept);
  return { store, producer, queue, file, item, heldId, posted, accept };
}
/** memory/settings.ts memcoreChats for an owner phrase Forget from Settings (botId null): every bot's forgotten list, then every chat. */
function settingsPhraseForget(store: Store, phrase: string): void {
  for (const bot of store.bots.map(entry => entry.id).concat('bot')) noteForgottenPhrases(database(), bot, [phrase]);
  store.forgetPhraseInChats(phrase, null);
}
async function restart(f: ReturnType<typeof fixture>): Promise<ProducerApprovalQueue> {
  const reopened = new ProducerApprovalQueue('publish', f.file, f.accept, f.accept);
  f.producer.queue(reopened);
  releases.push(decision.installDecisionHost({ store: f.store, view: () => ({ title: 'Fixture action', subtitle: 'Fixture' }) }));
  await decision.recover();
  return reopened;
}

describe('a held venue post card after the Settings phrase Forget of words its stored post holds', () => {
  it('this session: Post it is held, nothing is posted', () => {
    const f = fixture(`Meeting notes: ${WORDS} at noon`);
    settingsPhraseForget(f.store, WORDS);
    const delivery = f.queue.answerNow(f.item.approvalId, { behavior: 'allow' });
    expect(f.posted, 'held: the stored words were not posted').toEqual([]);
    expect(delivery.state, 'held: the Allow is not accepted').not.toBe('accepted');
    expect(heldVenuePost(database(), f.heldId)?.state, 'the post is still held').toBe('held');
  });
  it('recovered after a restart: Post it is held, nothing is posted', async () => {
    const f = fixture(`Meeting notes: ${WORDS} at noon`);
    settingsPhraseForget(f.store, WORDS);
    const reopened = await restart(f);
    const recovered = reopened.pendingApprovals();
    expect(recovered, 'the card is recovered').toHaveLength(1);
    await reopened.answer(recovered[0]!.approvalId, { behavior: 'allow' }).catch(() => undefined);
    expect(f.posted, 'held: the recovered card posted nothing').toEqual([]);
  });
  it('the words sit past the 280-character preview (the card view does not change): Post it is held', () => {
    const f = fixture(`${'a long and ordinary paragraph. '.repeat(12)}${WORDS}`);
    settingsPhraseForget(f.store, WORDS);
    f.queue.answerNow(f.item.approvalId, { behavior: 'allow' });
    expect(f.posted, 'held: the words past the preview were not posted').toEqual([]);
  });
  it('the same past the preview, recovered after a restart: Post it is held', async () => {
    const f = fixture(`${'a long and ordinary paragraph. '.repeat(12)}${WORDS}`);
    settingsPhraseForget(f.store, WORDS);
    const reopened = await restart(f);
    const recovered = reopened.pendingApprovals();
    expect(recovered, 'the card is recovered').toHaveLength(1);
    await reopened.answer(recovered[0]!.approvalId, { behavior: 'allow' }).catch(() => undefined);
    expect(f.posted, 'held: the recovered card posted nothing').toEqual([]);
  });
});

describe('guards: Deny and Cancel still end a held post card; another Forget leaves Post it working', () => {
  it("Don't post (Deny) still ends the held card and declines the post", async () => {
    const f = fixture(`Meeting notes: ${WORDS} at noon`);
    settingsPhraseForget(f.store, WORDS);
    await f.queue.answer(f.item.approvalId, { behavior: 'deny' });
    expect(decision.readApproval(f.item.approvalId)?.state, 'the card ended').not.toBe('open');
    expect(heldVenuePost(database(), f.heldId)?.state, 'the post is declined').toBe('declined');
    expect(f.posted).toEqual([]);
  });
  it('Cancel still ends the held card', async () => {
    const f = fixture(`Meeting notes: ${WORDS} at noon`);
    settingsPhraseForget(f.store, WORDS);
    await decision.cancelRequests({ kind: 'thread', threadId: T }, 'cancelled');
    expect(decision.readApproval(f.item.approvalId)?.state, 'the card ended').not.toBe('open');
    expect(f.posted).toEqual([]);
  });
  it('a Forget of words the post does not hold: Post it posts as asked', () => {
    const f = fixture('Meeting notes: lunch at noon');
    settingsPhraseForget(f.store, WORDS);
    f.queue.answerNow(f.item.approvalId, { behavior: 'allow' });
    expect(f.posted, 'not held: the post went out').toEqual(['Meeting notes: lunch at noon']);
  });
});
