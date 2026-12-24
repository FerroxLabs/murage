// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/memory/readable.ts checkpoint lines quoting a forgotten source,
// server/memory/forget-siblings.ts sourcesOfForgotten, the room's memory frame): q1024-memforget and q1024-forgettool; ruling owner: MAIN.
//
// W6a (MAIN c) CHECKPOINT / ROOM NOTES: the room's checkpoint (its notes, rolled by the memory worker from the captured lines) quotes the
// owner's two-fact line. The owner then forgets one fact of the pair. The next room turn may be given the room's notes in its memory frame;
// the forgotten words reach the engine by no part, on any dispatch, and the owner's line is withheld whole (MAIN ruling 2026-12-13).
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, frameOf, GONE_WORD, launchForgetSiblingRoom, near, type Dispatch } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W6a FORGETSIB-CHECKPOINT: the room notes quote the line of a forgotten fact', () => {
  it.skipIf(process.platform !== 'linux')('W6a the next room turn is not given the forgotten words through the room notes', async () => {
    const { room: chat } = await room.newRoom('Forgetsib notes');
    const { goneId } = await room.savePair(chat);
    // the room's notes quote the owner's line (the memory worker rolled the room checkpoint over it)
    const notes = () => room.store(db => db.prepare(`SELECT r.id, r.text FROM memory_records r WHERE r.kind='checkpoint' AND r.state='active' AND r.text LIKE '%${GONE_WORD}%'`).all() as Array<{ id: string; text: string }>);
    await expect.poll(() => notes().length, { timeout: 60000, message: 'setup: the room notes quote the pair line' }).toBeGreaterThan(0);
    // control: the room's next turn before the forget (what the memory frame carries is measured)
    room.plan({});
    const [control] = await room.say(chat, 'Anything else on your list?');
    // the room notes ride the turn's input (its remembered context) and quote the forgotten words there (so the witness can see them)
    const notesQuote = (one: Dispatch) => /Working evidence[^]*?Owner statement \(recorded\): \\*"Please remember these notes\. The room fixture marker plover6604/.test(frameOf(one));
    console.log(`CONTROL ${JSON.stringify({ notesQuote: notesQuote(control!), near: near(control!, GONE_WORD).slice(0, 300) })}`);
    expect(notesQuote(control!), `setup: before the forget the room notes quoting the pair line reach the engine ${near(control!, GONE_WORD)}`).toBe(true);
    await room.forgetRecord(goneId);
    room.plan({});
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    console.log(`MEASURE ${JSON.stringify({ dispatches: next.length, notesInFrame: next.map(one => frameOf(one).includes('Working evidence')), notesStillQuote: notes().length })}`);
    expectWithheld(next, 'room notes');
  }, 420000);
});
