// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/index.ts room dispatch: memcoreRoomForgot, proveRetainedSession,
// roomMemoryReset and the turn's resumeCursor / sessionReset; server/drivers/claude.ts warm process and --resume): q1024-memforget and the
// WARM-DRIVER builder; ruling owner: MAIN.
//
// W2 (arevo-forgetsib2r 2, Opus 2): the native engine session. A real engine keeps what it was sent in its own session, so a clean room
// replay is not enough: if the next turn resumes the session that took the owner's two-fact line, the forgotten words are still in the
// engine's context. This runs the REAL Claude driver over the fake Claude CLI process (test/forget-sibling/claude-room.ts). After
// the forget, the next room turn either resets the session or carries no resume cursor, and its engine context holds no forgotten word.
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { engineContext, expectEngineWithout, launchForgetSiblingClaudeRoom } from '../test/forget-sibling/claude-room.ts';
import { GONE, GONE_WORD, SIB } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingClaudeRoom>>;
beforeAll(async () => { room = await launchForgetSiblingClaudeRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W2 FORGETSIB-RESUME: the native engine session after a sibling forget in a room', () => {
  it.skipIf(process.platform !== 'linux')('W2 the next room turn does not continue the engine session that holds the forgotten fact', async () => {
    const chat = await room.newRoom('Forgetsib resume');
    room.plan({ saves: [GONE, SIB] });
    const pair = await room.say(chat, `Please remember these notes. ${GONE} ${SIB}`);
    expect(pair.turns[0]?.saved?.map(one => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(pair.turns[0])?.slice(0, 600)}`).toEqual([[200, 'active'], [200, 'active']]);
    const goneId = String(pair.turns[0]!.saved![0]!.result.candidateId);
    expect(engineContext(room.cli(), room.cli().length - 1).includes(GONE_WORD), 'setup: the save turn gave the engine the owner line').toBe(true);
    // a plain second turn: the engine session is continued (so a later reset is the forget's doing, not every turn's)
    room.plan({});
    const second = await room.say(chat, 'Thanks. Anything else on your list?');
    const kept = second.turns.at(-1)!;
    const continued = kept.resumeCursor !== null && !kept.sessionReset;
    expect(continued, 'setup: the ordinary second turn continues the session').toBe(true);
    expect(engineContext(room.cli(), room.cli().length - 1).includes(GONE_WORD), `setup: before the forget the engine still holds the pair line (continued=${continued})`).toBe(true);
    await room.forgetRecord(goneId);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    const all = room.cli();
    console.log(`MEASURE ${JSON.stringify({ continuedBefore: continued, driver: next.turns.map(one => ({ resumeCursor: one.resumeCursor, sessionReset: one.sessionReset })), cli: all.slice(next.cliFrom).map(entry => ({ pid: entry.pid, session: entry.sessionId, resume: entry.resume })), pids: all.map(entry => entry.pid) })}`);
    expectEngineWithout(next, all, GONE_WORD);
  }, 420000);
});
