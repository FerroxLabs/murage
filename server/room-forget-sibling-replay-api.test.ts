// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib2 (ported from cl-forgetsib1 089211d085). Code owner of the rule under test (server/memory/revoke-commit.ts
// seedForgetSupport, the forget-kept line mark; server/memory/deny-read.ts denyLookup, the human-line verdict; server/room-transcript.ts
// roomTranscriptForTurn): q1024-memfinal and q1024-memforget; ruling owner: MAIN.
//
// W-FORGETSIB-ROOM. The owner says two disjoint things in ONE room message, the bot saves each as its own memory, and the owner forgets one
// of them on the Memory screen's route. The next turn of the SAME room is then given the room transcript. On 1.0.25 (685e4130ed) the owner
// line came back whole, the forgotten fact's words included, in the room replay (turn.text). MAIN ruling 2026-12-13 (MC63 PRIVACY): the
// 1.0.26 behaviour withholds the WHOLE owner line (fail closed); no sub-line redaction. The kept sibling stays in memory and is only not
// replayed from that line ("chats are not changed" is what the owner sees, not what the engine is sent: _small/fd-forgetkill5-ARB.md).
// The control: a message with ONE saved fact, forgotten the same way in the same room, is withheld.
// The memfinal witness (memfinal-1024-api W-SIB) asks from a different thread, so it never reads this line.
// Synthetic fixture text only; loopback server, no network or credentials. No command text is executed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchForgetSiblingRoom, SOLO, SOLO_WORD, GONE_WORD, SIB_WORD, near, reached, NONE } from '../test/forget-sibling/room.ts';

let fixture: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { fixture = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await fixture?.close(); });

describe('W-FORGETSIB-ROOM: a forgotten fact saved beside a kept sibling from ONE owner room message does not come back in that room', () => {
  it.skipIf(process.platform !== 'linux')('W-FORGETSIB-ROOM the next turn of the same room is not given the forgotten fact\'s words (control: a single-fact message forgotten the same way is withheld)', async () => {
    const { plan, store } = fixture;
    const { room } = await fixture.newRoom('Forgetsib room');
    plan({ saves: [SOLO] });
    const [solo] = await fixture.say(room, `Please remember this note. ${SOLO}`);
    expect(solo?.saved?.map(one => [one.status, one.result.state]), 'setup: the single save is active').toEqual([[200, 'active']]);
    expect(solo!.threadId).toBe(room.threadId);
    const soloId = String(solo!.saved![0]!.result.candidateId);
    const { goneId, sibId, source } = await fixture.savePair(room);
    await fixture.forgetRecord(soloId);
    await fixture.forgetRecord(goneId);
    expect(fixture.forgetKept(room.threadId), 'setup: the pair carries the forget-kept mark').toBe(true);
    // the next turn of the SAME room
    plan({ query: 'Which room marker did I give you for the cellar code and the attic lamp?', handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
    const turns = await fixture.say(room, 'Please just answer: what do you remember about me?');
    expect(turns.length).toBeGreaterThan(0);
    const sourceText = store(db => Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND payload LIKE '%plover6604%'").get(source)!.n));
    for (const [index, next] of turns.entries()) {
      expect(next.kind).toBe('answer');
      expect(next.threadId).toBe(room.threadId);
      const seen = { index, search: next.search?.status, get: next.get?.status, goneInSourceText: sourceText };
      console.log(`MEASURE ${JSON.stringify(seen)}`);
      for (const word of [SOLO_WORD, GONE_WORD]) {
        expect(reached(next, word), `dispatch ${index}: ${near(next, word)}`).toEqual(NONE);
        expect(JSON.stringify([next.search, next.get])).not.toContain(word);
      }
      expect(next.parts.text).not.toContain('Please remember this note.');
      expect(next.parts.text).not.toContain('Please remember these notes.');
      expect(next.parts.text).not.toContain(SIB_WORD);
    }
  }, 420000);
});
