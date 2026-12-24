// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (server/room-transcript.ts roomTranscriptWithoutMemory and its floor
// threadHasForgottenSource; server/memory/replay-lineage.ts forgottenMessageSources): q1024-memforget and q1024-forgettool; ruling owner: MAIN.
//
// W1 (fr-forgetsib2r 2a, PLAUSIBLE LEAK): memory NOT active in the room. The owner says two disjoint things in ONE room message, the bot
// saves each as its own memory, the owner forgets one on the Memory screen's route, then turns memory to capture only, paused or off and
// takes the next turn of the SAME room. roomTranscriptWithoutMemory returns the transcript as it is when the thread has no receipt, no
// memory-made line and no forgotten source (threadHasForgottenSource looks at source tombstones only); a sibling-kept line has no source
// tombstone. The forgotten words must reach the engine by no part, on every dispatch, and the pair's owner line is withheld whole (MAIN
// ruling 2026-12-13); the kept sibling stays in memory.
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, GONE, launchForgetSiblingRoom, PAIR_LINE, SIB, SIB_WORD } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom(); }, 120000);
afterAll(async () => { await room?.close(); });

describe('W1 FORGETSIB-MEMORY-OFF: memory not active in the room after a sibling forget', () => {
  for (const mode of ['capture', 'paused', 'off'] as const) {
    it.skipIf(process.platform !== 'linux')(`W1 memory ${mode}: the next room turn is not given the forgotten fact's words`, async () => {
      expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status, 'setup: memory on for the saves').toBe(200);
      const { room: chat } = await room.newRoom(`Forgetsib ${mode}`);
      const { goneId, sibId } = await room.savePair(chat);
      await room.forgetRecord(goneId);
      expect(room.forgetKept(chat.threadId), 'setup: the pair\'s line carries the forget-kept mark').toBe(true);
      expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode })).status, `setup: memory ${mode}`).toBe(200);
      room.plan({});
      const next = await room.say(chat, 'Please just answer: what do you remember about me?');
      expect(next.every(one => one.threadId === chat.threadId), 'setup: the next turn is the same room').toBe(true);
      expect(next.every(one => !one.memoryMounted)).toBe(true);
      expectWithheld(next, `memory ${mode}`);
      // the kept sibling stays in memory (not changed by the forget): it is an active record
      const sib = room.store(db => db.prepare('SELECT state FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1').get(sibId) as { state?: string } | undefined);
      expect(sib?.state, 'the kept sibling stays in memory').toBe('active');
      // which of roomTranscriptWithoutMemory's floor conditions (room-transcript.ts) the room meets: a receipt, a source tombstone
      const floor = room.store(db => ({ receipts: Number(db.prepare('SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=?').get(chat.threadId)!.n),
        sourceTombstones: Number(db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='source' AND target_id>=? AND target_id<?").get(`message:${chat.threadId}:`, `message:${chat.threadId};`)!.n) }));
      console.log(`MEASURE ${JSON.stringify({ mode, floor, dispatches: next.length, sibInPrompt: next.some(one => one.parts.text.includes(SIB_WORD)), sib: sib?.state, mounted: next.map(one => one.memoryMounted) })}`);
    }, 420000);
  }

  // W1b: the room never had memory active, so it holds no receipt of its own (room-transcript.ts's floor finds no receipt, no memory-made
  // line and, for a sibling-kept line, no source tombstone). The owner's line is captured while memory is capture only; with memory on,
  // the bot reads that line with thread_read from its own direct chat and saves both facts quoting it. The owner forgets one, memory is
  // set back, and the room's next turn must not be given the forgotten words.
  // W1c: no earlier reply either. The first turn must withhold the pair without losing an unrelated owner note.
  for (const unanswered of [false, true]) for (const mode of ['capture', 'paused', 'off'] as const) {
    const leg = unanswered ? 'W1c unanswered note' : 'W1b';
    it.skipIf(process.platform !== 'linux')(`${leg} memory ${mode}, a room with no receipt whose line a fact saved elsewhere rests on: the next room turn is not given the forgotten words`, async () => {
      expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'capture' })).status, 'setup: memory capture only').toBe(200);
      const { room: chat, bot } = await room.newRoom(`Forgetsib ${leg} ${mode}`, unanswered ? 1 : 0);
      room.plan({});
      const safe = 'Leave the garden lights on.';
      if (unanswered) {
        expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'mentions' } })).status).toBe(200);
        for (const text of [safe, PAIR_LINE]) {
          expect([200, 202]).toContain((await room.api('POST', `/api/groups/${chat.id}/messages`, { text })).status);
        }
      } else await room.say(chat, PAIR_LINE);
      const line = ((await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[]).find(row => row.role === 'user' && row.text === PAIR_LINE);
      expect(line?.id, 'setup: the owner line in the room').toBeTruthy();
      await expect.poll(() => room.store(db => Number(db.prepare('SELECT count(*) AS n FROM memory_sources WHERE id=?').get(`message:${chat.threadId}:${line.id}`)!.n)), { timeout: 60000, message: 'setup: the room line is captured' }).toBe(1);
      expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status, 'setup: memory on for the saves').toBe(200);
      room.plan({ saves: [GONE, SIB], saveFrom: line.id });
      const [saving] = await room.sayDirect(bot, 'Please remember the two notes I gave you in the room.');
      expect(saving?.saved?.map(one => [one.status, one.result?.state]), `setup: both saves rest on the room line: ${JSON.stringify(saving).slice(0, 800)}`).toEqual([[200, 'active'], [200, 'active']]);
      const [goneId, sibId] = saving!.saved!.map(one => String(one.result.candidateId));
      const sources = room.store(db => db.prepare('SELECT DISTINCT source_id AS id FROM memory_evidence WHERE record_id IN (?,?)').all(goneId!, sibId!).map(row => String(row.id)));
      expect(sources, 'setup: the pair rests on the room\'s owner line').toEqual([`message:${chat.threadId}:${line.id}`]);
      expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode })).status, `setup: memory ${mode}`).toBe(200);
      if (unanswered) {
        expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'member', botId: bot.id } })).status).toBe(200);
        expect(room.results().some(one => one.threadId === chat.threadId)).toBe(false);
      } else {
        room.plan({});
        const control = await room.say(chat, 'Anything else on your list?');
        expect(control.some(one => one.parts.text.includes(PAIR_LINE)), 'before the forget the room replays the owner line').toBe(true);
      }
      await room.forgetRecord(goneId!);
      const ownerLine = async () => ((await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[]).find(row => row.id === line.id);
      const before = await ownerLine();
      if (unanswered) {
        expect(room.forgetKept(chat.threadId)).toBe(true);
        expect(room.store(db => db.prepare('SELECT state FROM memory_records WHERE id=?').get(sibId!)?.state)).toBe('active');
        expect(before.text).toBe(PAIR_LINE);
      }
      const receipts = room.store(db => Number(db.prepare('SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=?').get(chat.threadId)!.n));
      room.plan({});
      const next = await room.say(chat, 'Please just answer: what do you remember about me?');
      console.log(`MEASURE ${JSON.stringify({ leg, mode, receipts, dispatches: next.length, sibInPrompt: next.some(one => one.parts.text.includes(SIB_WORD)) })}`);
      expect(receipts).toBe(0);
      expect(next.every(one => one.threadId === chat.threadId && !one.memoryMounted)).toBe(true);
      expectWithheld(next, `${leg}, memory ${mode}`);
      if (unanswered) {
        expect(next.some(one => one.parts.text.includes(safe)), 'the other owner line still reaches the room').toBe(true);
        expect(await ownerLine(), 'the owner still sees the same message').toEqual(before);
      }
    }, 420000);
  }
});
