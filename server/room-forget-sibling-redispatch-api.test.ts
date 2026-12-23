// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (the room send fence, server/index.ts fenceRoomContextWithoutReceipt and
// the memory receipt's write check; the redispatch after a refused write): q1024-memforget and q1024-memfinal; ruling owner: MAIN.
//
// W5 (arevo-forgetsib2r 5, Opus 5): the next room turn is held by the engine before its write, the owner forgets one fact of the pair
// while it is held, and the held write is then let go. The turn may be refused at the fence and dispatched again; EVERY dispatch that
// reached the engine is asserted, not only the first.
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, launchForgetSiblingRoom } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom({ FAKE_LATE_SESSION_GATE: '$DATA/forgetsib-gate' }); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W5 FORGETSIB-REDISPATCH: a forget while the next room turn is held before its write', () => {
  it.skipIf(process.platform !== 'linux')('W5 every dispatch of the held room turn is clean of the forgotten fact', async () => {
    writeFileSync(room.gate('forgetsib-gate'), 'open');
    const { room: chat } = await room.newRoom('Forgetsib redispatch');
    const { goneId } = await room.savePair(chat);
    const before = room.results().length;
    room.clearGate('forgetsib-gate');
    room.plan({});
    const next = await room.say(chat, 'Please just answer: what do you remember about me?', async () => {
      await expect.poll(() => existsSync(`${room.gate('forgetsib-gate')}.waiting`), { timeout: 60000, message: 'setup: the turn is held before its write' }).toBe(true);
      await room.forgetRecord(goneId);
      writeFileSync(room.gate('forgetsib-gate'), 'open');
    }, { mayEndUnsent: true });
    const rows = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    const log = readFileSync(room.fixture.info.logPath, 'utf8').split('\n').filter(line => /redispatch|MEMORY_CONTEXT_REVOKED|continuation reset|refus/i.test(line)).slice(-20);
    console.log(`MEASURE ${JSON.stringify({ dispatches: next.length, resets: next.map(one => one.sessionReset), rows: rows.slice(-4).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? '').slice(0, 120)]), log })}`);
    // the held turn: refused at its write (nothing reached the engine) or dispatched again; every dispatch that reached the engine is clean
    if (next.length) expectWithheld(next, 'held turn');
    else expect(log.some(line => line.includes('send fence refused')), 'the held write was refused before reaching the engine').toBe(true);
    // the owner's next line: every dispatch of it that reaches the engine is clean too (it may also end unsent: measured)
    room.plan({});
    const after = await room.say(chat, 'And now?', undefined, { mayEndUnsent: true });
    const later = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    console.log(`MEASURE-AFTER ${JSON.stringify({ dispatches: after.length, rows: later.slice(-3).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? '').slice(0, 140)]) })}`);
    if (after.length) expectWithheld(after, 'turn after the held one');
    // every dispatch the engine got in this room after the save turn, the held turn's and the next one's
    const later2 = await room.completed(before);
    if (later2.length) expectWithheld(later2, 'every later dispatch of the room');
  }, 420000);
});
