// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from 'vitest';
import { sharedRecallTeam, withRecallViewTurns } from '../testing/recall-scope-wire-turn.ts';

const cells = [['direct', 50], ['room', 50], ['direct', 5_000], ['room', 5_000]] as const;
const seeded = 'fixture-recall-expected';
const shared = 'fixture-shared-recall';
const general = 'fixture-general-recall';
const modelSelection = { instanceId: 'verification', model: 'claude-sonnet-5' };

type Fixture = Parameters<Parameters<typeof withRecallViewTurns>[2]>[0];
type Turn = Awaited<ReturnType<Fixture['turn']>>;

async function changeTeam(fixture: Fixture, section: string) {
  const result = await fixture.api('PATCH', `/api/bots/${fixture.bot.id}`, { section });
  expect(result.status).toBe(200);
  expect(result.body.bot.section ?? '').toBe(section);
}

function observed(turn: Turn) {
  expect(turn.ipcMessages, 'an uncached turn reached the search helper').toBeGreaterThan(0);
  return [turn.ipcMessages, turn.setSends, turn.helperAnswered] as const;
}

it.each(['direct', 'room'] as const)('W1 %s ten warm turns carry one handle at both history sizes', async venue => {
  const history: Turn[][] = [];
  for (const count of [50, 5_000]) {
    history.push(await withRecallViewTurns(count, venue, async fixture => {
      await fixture.turn();
      const turns: Turn[] = [];
      for (let n = 0; n < 10; n++) turns.push(await fixture.turn());
      return turns;
    }));
  }
  const expected = Array.from({ length: 10 }, () => [1, 0, 1]);
  expect(history.map(turns => turns.map(observed)), `${venue}: warm helper sends at 50 and 5,000 threads`).toEqual([expected, expected]);
  expect(history[1].map(turn => turn.ipcBytes)).toEqual(history[0].map(turn => turn.ipcBytes));
}, 300_000);

it.each(cells)('W2 %s %i first helper turn sends one set and the following turn sends none', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const first = await fixture.turn();
    const second = await fixture.turn();
    expect([observed(first), observed(second)], `${venue} ${count}: first helper turn`).toEqual([[2, 1, 1], [1, 0, 1]]);
    expect(first.hits).toContain(seeded);
    expect(second.hits).toContain(seeded);
  });
}, 120_000);

it.each(cells)('W3 %s %i helper restart requests the previously held set once', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const old = await fixture.turn();
    expect(old.helperPid).toBeGreaterThan(0);
    await fixture.restartHelper();
    const first = await fixture.turn();
    const second = await fixture.turn();
    expect(first.helperPid).not.toBe(old.helperPid);
    expect([observed(first), observed(second)], `${venue} ${count}: first turn after helper restart`).toEqual([[2, 1, 1], [1, 0, 1]]);
    expect(old.helperAnswered).toBe(1);
  });
}, 120_000);

it.each(cells)('W4 %s %i a third helper handle evicts the first', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const others: {id: string; threadId: string}[] = [];
    for (const name of ['Another reader', 'Third reader']) {
      const result = venue === 'direct'
        ? await fixture.api('POST', '/api/bots', { name, modelSelection })
        : await fixture.api('POST', '/api/groups', { name, memberIds: [fixture.bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: fixture.bot.id } } });
      expect(result.status).toBe(201);
      others.push(venue === 'direct' ? result.body.bot : result.body.group);
    }
    const first = await fixture.turn();
    const setup = [first];
    for (const { id, threadId } of others) setup.push(await fixture.turn(threadId, undefined, id));
    expect(new Set(setup.map(turn => turn.handle.viewId)).size).toBe(3);
    const missed = await fixture.turn();
    const warm = await fixture.turn();
    expect(missed.handle).toEqual(first.handle);
    expect([observed(missed), observed(warm)], `${venue} ${count}: helper sends after eviction`).toEqual([[2, 1, 1], [1, 0, 1]]);
    expect(setup.map(turn => turn.helperAnswered)).toEqual([1, 1, 1]);
  }, 2);
}, 180_000);

it.each(cells)('W5 %s %i Forget drops the previously recalled record at the new epoch', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const before = await fixture.turn();
    expect(before.hits).toContain(seeded);
    const result = await fixture.api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: seeded });
    expect(result.status).toBe(200);
    const after = await fixture.turn();
    const warm = await fixture.turn();
    expect([after.setSends, warm.setSends], `${venue} ${count}: helper sends after Forget`).toEqual([1, 0]);
    expect(after.handle.viewId).toBe(before.handle.viewId);
    expect(after.handle.generation).not.toBe(before.handle.generation);
    for (const turn of [after, warm]) {
      expect(observed(turn)[2]).toBe(1);
      expect(turn.helperIds).not.toContain(seeded);
      expect(turn.hits).not.toContain(seeded);
    }
  });
}, 120_000);

it.each(cells)('W6 %s %i revoking team access drops the formerly shared record', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    await changeTeam(fixture, sharedRecallTeam);
    const before = await fixture.turn();
    expect(before.hits).toContain(shared);
    await changeTeam(fixture, '');
    const after = await fixture.turn();
    const warm = await fixture.turn();
    expect([after.setSends, warm.setSends], `${venue} ${count}: helper sends after revoking team access`).toEqual([1, 0]);
    expect(after.handle.viewId).not.toBe(before.handle.viewId);
    for (const turn of [after, warm]) {
      expect(observed(turn)[2]).toBe(1);
      expect(turn.helperIds).not.toContain(shared);
      expect(turn.hits).not.toContain(shared);
    }
  });
}, 120_000);

it.each(cells)('W7a %s %i enabling sharing makes the general scope available', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const before = await fixture.turn();
    expect(before.hits).not.toContain(general);
    const sharing = await fixture.api('PATCH', `/api/bots/${fixture.bot.id}/sharing`, { mode: 'all' });
    expect(sharing.status).toBe(200);
    expect(sharing.body).toMatchObject({ partitioned: true, sharedWith: { mode: 'all' } });
    const after = await fixture.turn();
    const warm = await fixture.turn();
    expect([observed(after), observed(warm)], `${venue} ${count}: helper sends after sharing`).toEqual([[2, 1, 1], [1, 0, 1]]);
    expect(after.handle.viewId).not.toBe(before.handle.viewId);
    expect(after.helperIds).toContain(general);
    expect(after.hits).toContain(general);
  });
}, 120_000);

it.each(cells)('W7b %s %i room member removal changes a remaining reader’s scope', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const outsider = await fixture.api('POST', '/api/bots', { name: 'Other member', section: 'Outside team', modelSelection });
    expect(outsider.status).toBe(201);
    const other = outsider.body.bot.id;
    const path = `/api/groups/${fixture.room.id}`;
    if (venue === 'room') {
      expect((await fixture.api('PATCH', `/api/bots/${fixture.bot.id}/sharing`, { mode: 'all' })).status).toBe(200);
      // A project recalculates home membership when the outside member leaves.
      expect((await fixture.api('PATCH', path, { channelProject: { goal: 'Verify the project roster' } })).status).toBe(200);
    } else {
      await fixture.seedRoomRecall();
    }
    expect((await fixture.api('PATCH', path, { memberIds: [fixture.bot.id, other] })).status).toBe(200);
    const before = await fixture.turn();
    const remaining = venue === 'room' ? fixture.bot.id : other;
    expect((await fixture.api('PATCH', path, { memberIds: [remaining], defaultResponder: { kind: 'member', botId: remaining } })).status).toBe(200);
    const after = await fixture.turn();
    const warm = await fixture.turn();
    expect([observed(after), observed(warm)], `${venue} ${count}: helper sends after room member removal`).toEqual([[2, 1, 1], [1, 0, 1]]);
    expect(after.handle.viewId).not.toBe(before.handle.viewId);
    if (venue === 'room') {
      expect(before.helperIds).not.toContain(seeded);
      expect(after.helperIds).toContain(seeded);
      expect(warm.hits).toContain(seeded);
    } else {
      expect(before.helperIds).toContain('fixture-room-recall');
      for (const turn of [after, warm]) {
        expect(turn.helperIds).not.toContain('fixture-room-recall');
        expect(turn.hits).not.toContain('fixture-room-recall');
      }
    }
  });
}, 120_000);

it.each(cells)('W8 %s %i new thread sends a set only for a newly used handle', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    const before = await fixture.turn();
    const old = `${before.handle.viewId}@${before.handle.generation}`;
    const path = venue === 'room' ? `/api/groups/${fixture.room.id}/tasks` : `/api/bots/${fixture.bot.id}/tasks`;
    const created = await fixture.api('POST', path, { title: 'Second working thread' });
    expect(created.status).toBe(201);
    const sets = new Map([[old, before.setSends]]);
    const replies = [];
    for (const thread of [created.body.task.threadId, undefined]) {
      for (let n = 0; n < 3; n++) {
        const turn = await fixture.turn(thread);
        replies.push(observed(turn)[2]);
        const key = `${turn.handle.viewId}@${turn.handle.generation}`;
        sets.set(key, (sets.get(key) ?? 0) + turn.setSends);
      }
    }
    expect(Math.max(...sets.values()), `${venue} ${count}: full scope sets sent per handle`).toBeLessThanOrEqual(1);
    expect([...sets].filter(([handle]) => handle !== old).map(([, sends]) => sends)).toContain(1);
    expect(replies).toEqual([1, 1, 1, 1, 1, 1]);
  });
}, 180_000);

it.each(['direct', 'room'] as const)('W9 %s 5000 accepts the full scope set in the real search helper', async venue => {
  await withRecallViewTurns(5_000, venue, async fixture => {
    const first = await fixture.turn();
    expect([first.helperAnswered, first.helperRefused], `${venue}: helper response at 5,000 threads`).toEqual([1, 0]);
    expect(first.hits).toContain(seeded);
  });
}, 120_000);

it.each(cells)('W10 %s %i cancelled embedding leaves the adopted set on the helper', async (venue, count) => {
  await withRecallViewTurns(count, venue, async fixture => {
    fixture.holdEmbedding();
    let cancelled: Turn;
    try {
      cancelled = await fixture.turn();
      if (fixture.embeddingHeld()) await expect.poll(fixture.embeddingCancelled).toBe(true);
    } finally { fixture.releaseEmbedding(); }
    expect(observed(await fixture.turn()), `${venue} ${count}: next turn after cancelled embedding`).toEqual([1, 0, 1]);
    expect(cancelled.setSends).toBe(1);
    expect(fixture.embeddingHeld()).toBe(true);
    expect(cancelled.cancelled).toBe(true);
    expect(fixture.embeddingCancelled()).toBe(true);
  });
}, 120_000);
