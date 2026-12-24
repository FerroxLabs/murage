// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/handoff-boundary.ts delegateBotRoute, the room ask and the
// delegation pack, server/thread-recall.ts releaseDelegationPacks, server/room-transcript.ts): the delegation-pack lane (L5b-3) and
// q1024-memforget; ruling owner: MAIN.
//
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, GONE, GONE_WORD, launchForgetSiblingRoom, PAIR_LINE, SIB } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W6d FORGETSIB-PACK: lent chat rows after a sibling forget', () => {
  // packSourceEligible excludes rooms. Exercise actual lent rows from the same member's eligible one-to-one chat.
  it.skipIf(process.platform !== 'linux')('W6d a delegation pack with the pair in its refs does not give the target the forgotten words', async () => {
    const { bot, others } = await room.newRoom('Forgetsib pack', 2);
    room.plan({ saves: [GONE, SIB] });
    const [pair] = await room.sayDirect(bot, PAIR_LINE);
    expect(pair?.saved?.map(save => [save.status, save.result.state]), JSON.stringify({kind: pair?.kind, same: pair?.threadId === bot.threadId, saved: pair?.saved})).toEqual([[200, 'active'], [200, 'active']]);
    const [goneId, sibId] = pair!.saved!.map(save => String(save.result.candidateId));
    const sources = room.store(db => db.prepare('SELECT DISTINCT source_id FROM memory_evidence WHERE record_id IN (?,?)').all(goneId!, sibId!));
    expect(sources).toHaveLength(1);
    const lineId = String(sources[0]!.source_id).split(':').at(-1);
    const delegate = async (target: string) => {
      const before = room.results().length;
      room.plan({ byBot: { [bot.id]: { delegate: { toBotId: target, message: 'Please summarise these notes.' } } } });
      const [sent] = await room.sayDirect(bot, 'Share the notes with your teammate.');
      expect(sent?.delegated?.status).toBe(200);
      const captures = () => room.results().slice(before);
      await expect.poll(() => captures().some(one => one.botId === target), { timeout: 60000 }).toBe(true);
      await expect.poll(async () => (await room.api('GET', '/api/bots?messages=0')).body.bots.some((b: any) => [bot.id, target].includes(b.id) && b.busy), { timeout: 60000 }).toBe(false);
      const pack = room.store(db => db.prepare('SELECT refs FROM delegation_packs WHERE source_thread_id=? AND target_bot_id=? ORDER BY rowid DESC LIMIT 1').get(bot.threadId, target));
      expect(JSON.parse(String(pack?.refs ?? '[]')), 'pack includes the original line reference').toContain(lineId);
      return room.completed(before);
    };
    const control = await delegate(others[0]!.id);
    expect(control.some(one => one.botId === others[0]!.id && one.parts.text.split('kind=delegation-context>>')[1]?.includes(GONE_WORD)), 'the first pack lends the pair').toBe(true);
    await room.forgetRecord(goneId!);
    const next = await delegate(others[1]!.id);
    expectWithheld(next, 'delegation pack source and target');
    expect(next.some(one => one.botId === others[1]!.id && one.parts.text.includes('kind=delegation-context>>')), 'the target received a pack').toBe(true);
  }, 420000);
});
