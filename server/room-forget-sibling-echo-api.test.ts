// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/memory/replay-lineage.ts forgottenMessageSources and the
// made-with-memory range, server/memory/revoke-commit.ts writeRange, server/room-transcript.ts): q1024-memforget and q1024-forgettool;
// ruling owner: MAIN.
//
// W3 (fr-forgetsib2r 2b, arevo-forgetsib2r 3): the bot ECHOES the forgotten fact. In the save turn the bot's reply repeats both facts
// verbatim. KEPT_WITH_FORGOTTEN_WORDS (replay-lineage.ts) matches only a line that carries an evidence span, which the bot line does not.
// After the owner forgets one fact of the pair, the bot's echo line must not reach the engine on the next turn of the same room (any part,
// any dispatch), and the owner's line is withheld whole (MAIN ruling 2026-12-13).
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, GONE, GONE_WORD, launchForgetSiblingRoom, SIB, SIB_WORD } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

const ECHO = `Saved both notes for you: ${GONE} ${SIB}`;

describe('W3 FORGETSIB-ECHO: the bot reply that repeated the forgotten fact', () => {
  it.skipIf(process.platform !== 'linux')('W3 the bot line that echoed the forgotten fact does not reach the next room turn', async () => {
    const { room: chat } = await room.newRoom('Forgetsib echo');
    const { goneId } = await room.savePair(chat, ECHO);
    const rows = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    expect(rows.some(row => row.role === 'bot' && String(row.text ?? '').includes(GONE_WORD)), 'setup: the bot line echoes the forgotten fact').toBe(true);
    // control before the forget: the echo is replayed to the next turn (so the witness can see it)
    room.plan({});
    const control = await room.say(chat, 'Anything else on your list?');
    expect(control.some(one => one.parts.text.includes(`Saved both notes for you: ${GONE}`)), `setup: before the forget the bot's echo line is replayed ${JSON.stringify(control.map(one => one.parts.text.slice(-600)))}`).toBe(true);
    await room.forgetRecord(goneId);
    room.plan({});
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    expect(next.every(one => one.threadId === chat.threadId), 'setup: the next turn is the same room').toBe(true);
    expectWithheld(next, 'echo');
    expect(next.some(one => one.parts.text.includes('Saved both notes for you')), 'the bot\'s echo line is withheld').toBe(false);
    console.log(`MEASURE ${JSON.stringify({ dispatches: next.length, sibInPrompt: next.some(one => one.parts.text.includes(SIB_WORD)) })}`);
  }, 420000);
});
