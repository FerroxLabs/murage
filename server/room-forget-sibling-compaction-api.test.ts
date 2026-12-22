// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/index.ts room dispatch: proveRetainedSession, memcoreRoomForgot,
// roomMemoryReset; server/drivers/claude.ts compact_boundary and the session id it reports after a compaction): q1024-memforget and the
// WARM-DRIVER builder; ruling owner: MAIN.
//
// W6b (MAIN c) COMPACTION: the room's Claude engine compacts its conversation and reports a NEW native session id (the real CLI's second
// system/init inside the turn, fake-claude-cli.ts __fixture_compact_new_id__), after it took the owner's two-fact line. The compaction
// summary lives in the engine's session. The owner then forgets one fact of the pair: the next room turn resets the session or carries no
// resume cursor, and no engine context it is played in (the compacted session included) holds the forgotten words.
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMPACT_MARKER, engineContext, expectEngineWithout, launchForgetSiblingClaudeRoom } from '../test/forget-sibling/claude-room.ts';
import { GONE, GONE_WORD, SIB } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingClaudeRoom>>;
beforeAll(async () => { room = await launchForgetSiblingClaudeRoom({ FAKE_CLAUDE_PRECOMPACT: '1', FAKE_CLAUDE_PRECOMPACT_MARKER: COMPACT_MARKER }); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W6b FORGETSIB-COMPACTION: a compacted engine session after a sibling forget in a room', () => {
  it.skipIf(process.platform !== 'linux')('W6b the next room turn does not continue the compacted session that holds the forgotten fact', async () => {
    const chat = await room.newRoom('Forgetsib compaction');
    room.plan({ saves: [GONE, SIB] });
    const pair = await room.say(chat, `Please remember these notes. ${GONE} ${SIB}`);
    expect(pair.turns[0]?.saved?.map(one => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(pair.turns[0])?.slice(0, 600)}`).toEqual([[200, 'active'], [200, 'active']]);
    const goneId = String(pair.turns[0]!.saved![0]!.result.candidateId);
    // the engine compacts on the next turn and reports a new session id
    room.plan({});
    const compacted = await room.say(chat, `Thanks. Anything else on your list?\n${COMPACT_MARKER}`);
    expect(compacted.turns.length, 'setup: the compacting turn ran').toBeGreaterThan(0);
    const summaries = room.cli().slice(compacted.cliFrom).flatMap(entry => entry.summary ?? []);
    expect(summaries, 'setup: the CLI compacted the conversation with both notes in its summary').toEqual(expect.arrayContaining([GONE, SIB]));
    const third = await room.say(chat, 'Good. One more thing?');
    const kept = third.turns.at(-1)!;
    console.log(`CONTROL ${JSON.stringify({ afterCompaction: { resumeCursor: kept.resumeCursor, sessionReset: kept.sessionReset }, cli: room.cli().map(entry => ({ pid: entry.pid, session: entry.sessionId })) })}`);
    expect(engineContext(room.cli(), room.cli().length - 1).includes(GONE_WORD), 'setup: after the compaction the engine still holds the pair line').toBe(true);
    await room.forgetRecord(goneId);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    const all = room.cli();
    console.log(`MEASURE ${JSON.stringify({ driver: next.turns.map(one => ({ resumeCursor: one.resumeCursor, sessionReset: one.sessionReset })), cli: all.slice(next.cliFrom).map(entry => ({ pid: entry.pid, session: entry.sessionId, resume: entry.resume })), pids: all.map(entry => entry.pid) })}`);
    expectEngineWithout(next, all, GONE_WORD);
  }, 420000);
});
