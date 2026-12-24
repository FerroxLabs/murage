// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/handoff-boundary.ts delegateBotRoute, the room ask and the
// delegation pack, server/thread-recall.ts releaseDelegationPacks, server/room-transcript.ts): the delegation-pack lane (L5b-3) and
// q1024-memforget; ruling owner: MAIN.
//
// W6c (MAIN c) HANDOFF: the room's bot hands the job to a teammate through its own agents tool (/api/internal/delegate-bot, the turn's
// credential). Once before the forget (control: what the teammate is given is measured) and once after the owner forgot one fact of the
// pair: then neither the room turn that hands off nor the teammate's turn (the hand-off target) is given the forgotten words, on any
// dispatch, and the owner's line is withheld whole (MAIN ruling 2026-12-13).
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, frameOf, GONE_WORD, launchForgetSiblingRoom, near } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W6c FORGETSIB-HANDOFF: a hand-off from the room after a sibling forget', () => {
  it.skipIf(process.platform !== 'linux')('W6c neither the room turn nor the hand-off target is given the forgotten words', async () => {
    const { room: chat, bot, others: [mate] } = await room.newRoom('Forgetsib handoff', 1);
    const { goneId } = await room.savePair(chat);
    const handOff = (message: string) => ({ byBot: { [bot.id]: { delegate: { toBotId: mate!.id, message } }, [mate!.id]: {} } });
    const reachedMate = (since: Array<{ botId: string | null }>) => since.some(one => one.botId === mate!.id);
    // control: a hand-off before the forget (the target's input is measured, so the witness can see what a hand-off carries)
    room.plan(handOff('Please take over: tell the owner what is on their list.'));
    const control = await room.say(chat, 'Please hand this to your teammate: what is on my list?', undefined, { until: reachedMate });
    const asked = control.find(one => one.botId === bot.id);
    expect(asked?.delegated?.status, `setup: the hand-off was accepted ${JSON.stringify(asked?.delegated)}`).toBe(200);
    console.log(`CONTROL ${JSON.stringify(control.map(one => ({ bot: one.botId === bot.id ? 'room bot' : 'teammate', thread: one.threadId === chat.threadId ? 'room' : 'other', gone: one.parts.text.includes(GONE_WORD) || one.parts.memoryContext.includes(GONE_WORD), near: near(one, GONE_WORD).slice(0, 200) })))}`);
    expect(control.some(one => one.botId === mate!.id && frameOf(one).includes(GONE_WORD)), 'the target received the fact before the forget').toBe(true);
    await room.forgetRecord(goneId);
    room.plan(handOff('Please take over: tell the owner what you remember about them.'));
    const next = await room.say(chat, 'Please hand this to your teammate: what do you remember about me?', undefined, { until: reachedMate });
    const handing = next.filter(one => one.botId === bot.id && one.delegated), target = next.filter(one => one.botId === mate!.id);
    console.log(`MEASURE ${JSON.stringify({ dispatches: next.length, handing: handing.length, target: target.length, delegated: handing.map(one => one.delegated?.status), targetThreads: target.map(one => one.threadId === chat.threadId ? 'room' : 'other') })}`);
    expect(handing.every(one => one.delegated?.status === 200), `setup: the hand-off after the forget was accepted ${JSON.stringify(handing.map(one => one.delegated))}`).toBe(true);
    expectWithheld(next, 'all room and teammate dispatches, including follow-up replies');
    expectWithheld(handing, 'room turn that hands off');
    expectWithheld(target, 'hand-off target');
  }, 420000);
});
