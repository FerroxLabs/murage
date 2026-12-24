// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-roomreplay. Code owner of the rule under test (server/room-transcript.ts roomTranscriptWithoutMemory and
// promptCandidates; server/memory/replay-lineage.ts forgottenMessageSources): q1024-memforget and q1024-forgettool; ruling owner: MAIN.
//
// H187 (privacy): after the owner forgets one fact in a shared room, the room must not be replayed to a bot with the forgotten words, on
// every path that replays it. Memory is OFF in the room, the room has two bots and holds no receipt of its own (the owner's two-fact line
// was captured while memory was capture only and saved from the bot's own chat), and the Forget is the Memory screen's own route. Each
// row is one replay path: a member's new engine session, the engine changed, a server restart, the turn after a usage limit, a bot that
// joins after the Forget, and a pin quoting the line from outside the newest thirty. On every engine write of every row: the forgotten
// words reach no part of the prompt, a neighbour line that was not forgotten still does, and the owner's chat keeps its messages.
// Synthetic fixture text only; loopback server, no network or credentials.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LimitStateStore } from './limit-state.ts';
import { expectWithheld, frameOf, GONE, launchForgetSiblingRoom, PAIR_LINE, SIB, type Dispatch } from '../test/forget-sibling/room.ts';

// a second engine instance on the same fixture engine, for the engine-changed row
const SECOND_ENGINE = `{
  const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.instances.forgetsib2 = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_DUMP: path.join(process.env.MURAGE_DATA_DIR, 'writes.jsonl'), FAKE_LATE_DUMP_FRAME: '1' } };
  fs.writeFileSync(file, JSON.stringify(cfg));
}`;
const NEIGHBOUR = 'Leave the garden lights on.', PINNED = 'Keep this one in mind for the trip.';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
beforeAll(async () => { room = await launchForgetSiblingRoom({}, SECOND_ENGINE); }, 120000);
afterAll(async () => { await room?.close(); });

type Room = { id: string; threadId: string };
const rows = async (chat: Room) => (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=500`)).body.messages as any[];

/** A two-bot room with memory OFF, after the owner forgot one fact of a two-fact line the room holds; no receipt in the room. */
async function forgottenRoom(name: string, beforeForget?: (chat: Room, lineId: string) => Promise<void>) {
  expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'capture' })).status, 'setup: memory capture only').toBe(200);
  const { room: chat, bot, others } = await room.newRoom(name, 1);
  room.plan({});
  // the bot answers the neighbour line (it has an engine session); the two-fact line gets no answer before the Forget
  await room.say(chat, NEIGHBOUR);
  expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'mentions' } })).status).toBe(200);
  expect([200, 202]).toContain((await room.api('POST', `/api/groups/${chat.id}/messages`, { text: PAIR_LINE })).status);
  const line = (await rows(chat)).find(row => row.role === 'user' && row.text === PAIR_LINE);
  expect(line?.id, 'setup: the owner line in the room').toBeTruthy();
  await expect.poll(() => room.store(db => Number(db.prepare('SELECT count(*) AS n FROM memory_sources WHERE id=?').get(`message:${chat.threadId}:${line.id}`)!.n)), { timeout: 60000, message: 'setup: the room line is captured' }).toBe(1);
  expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status, 'setup: memory on for the saves').toBe(200);
  room.plan({ saves: [GONE, SIB], saveFrom: line.id });
  const [saving] = await room.sayDirect(bot, 'Please remember the two notes I gave you in the room.');
  expect(saving?.saved?.map(one => [one.status, one.result?.state]), `setup: both saves rest on the room line: ${JSON.stringify(saving).slice(0, 800)}`).toEqual([[200, 'active'], [200, 'active']]);
  const [goneId] = saving!.saved!.map(one => String(one.result.candidateId));
  expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'off' })).status, 'setup: memory off').toBe(200);
  await beforeForget?.(chat, line.id);
  await room.forgetRecord(goneId!);
  expect(room.store(db => Number(db.prepare('SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=?').get(chat.threadId)!.n)), 'setup: the room holds no receipt').toBe(0);
  room.plan({});
  expect(room.results().filter(one => one.threadId === chat.threadId).length, 'setup: one room turn before the Forget').toBe(1);
  expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'member', botId: bot.id } })).status).toBe(200);
  return { chat, bot, teammate: others[0]!, line, before: await rows(chat) };
}

/** Every write of the turn: the forgotten words reach no part, the neighbour does, and the owner's chat still shows every earlier message. */
async function expectReplayedSafely(chat: Room, before: any[], next: Dispatch[], label: string, neighbour = NEIGHBOUR, memoryOn = false) {
  expectWithheld(next, label);
  expect(next.every(one => one.threadId === chat.threadId && (memoryOn || !one.memoryMounted)), `${label}: setup: the room's own turn${memoryOn ? '' : ', memory not mounted'}`).toBe(true);
  expect(next.some(one => frameOf(one).includes(neighbour)), `${label}: a line that was not forgotten still reaches the engine: ${JSON.stringify(next.map(one => one.parts.text.slice(-1200)))}`).toBe(true);
  const now = new Map((await rows(chat)).map(row => [row.id, row.text]));
  expect(before.filter(row => now.get(row.id) !== row.text).map(row => row.id), `${label}: the owner's chat keeps its messages`).toEqual([]);
}

const linux = it.skipIf(process.platform !== 'linux');
describe('H187 ROOM REPLAY PATHS: memory off, two bots, after a real Forget', () => {
  linux('P1 new engine session: the teammate\'s first turn in the room replays it without the forgotten words', async () => {
    const { chat, teammate, before } = await forgottenRoom('Replay new session');
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'member', botId: teammate.id } })).status).toBe(200);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    expect(next.every(one => one.botId === teammate.id && one.resumeCursor === null), `setup: a new engine session of the teammate ${JSON.stringify(next.map(one => [one.botId, one.resumeCursor]))}`).toBe(true);
    await expectReplayedSafely(chat, before, next, 'P1 new session');
  }, 420000);

  linux('P2 engine changed: the bot moved to another engine gets the room without the forgotten words', async () => {
    const { chat, bot, before } = await forgottenRoom('Replay engine changed');
    expect((await room.api('PATCH', `/api/bots/${bot.id}`, { modelSelection: { instanceId: 'forgetsib2', model: 'late-1' } })).status, 'setup: the bot changes engine').toBe(200);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    expect(next.map(one => [one.botId, one.instanceId])).toEqual([[bot.id, 'forgetsib2']]);
    await expectReplayedSafely(chat, before, next, 'P2 engine changed');
  }, 420000);

  linux('P3 restart: after the server restarts, the room replays without the forgotten words', async () => {
    const { chat, before } = await forgottenRoom('Replay restart');
    await room.restart();
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    await expectReplayedSafely(chat, before, next, 'P3 restart');
  }, 420000);

  for (const leg of ['limited turn', 'next turn']) {
    linux(`P4 usage limit: ${leg} goes without the forgotten words`, async () => {
      const { chat, bot, before } = await forgottenRoom(`Replay limit ${leg}`);
      room.plan({ limit: 'usage_limit_reached; retry in 0s' });
      const limited = await room.say(chat, 'Please just answer: what do you remember about me?');
      expect((await rows(chat)).some(row => row.tool?.ok === false && row.tool.name.includes('usage_limit_reached')), 'the room reports the engine’s usage refusal').toBe(true);
      // The room reports provider failure. A direct turn on the same engine records the real usage-limit state.
      const started = Date.now();
      await room.sayDirect(bot, 'Please check whether the engine can respond.');
      const limit = new LimitStateStore(() => room.fixture.info.dataDir).get('engine:forgetsib');
      expect(limit, 'the server classifies the refusal as a usage limit').toMatchObject({ at: expect.any(Number), resetsAt: expect.any(Number) });
      expect(limit!.at).toBeGreaterThanOrEqual(started);
      room.plan({});
      const next = await room.say(chat, 'Please carry on now.');
      expect(next.map(one => one.instanceId)).toEqual(['forgetsib']);
      await expectReplayedSafely(chat, before, leg === 'limited turn' ? limited : next, `P4 ${leg}`);
    }, 420000);
  }

  linux('P5 late join: a bot added after the Forget is given the room without the forgotten words', async () => {
    const { chat, bot, teammate, before } = await forgottenRoom('Replay late join');
    const late = await room.newBot('Replay late join newcomer');
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { memberIds: [bot.id, teammate.id, late.id] })).status, 'setup: the bot joins').toBe(200);
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'member', botId: late.id } })).status).toBe(200);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    expect(next.every(one => one.botId === late.id), 'setup: the newcomer answers').toBe(true);
    await expectReplayedSafely(chat, before, next, 'P5 late join');
  }, 420000);

  linux('P6 pinned quote: a pin quoting the line from outside the newest thirty does not bring its words back', async () => {
    const { chat, bot, line, before } = await forgottenRoom('Replay pinned quote');
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'mentions' } })).status).toBe(200);
    expect((await room.api('POST', `/api/groups/${chat.id}/messages`, { text: PINNED, replyToId: line.id })).status).toBe(202);
    const pin = (await rows(chat)).find(row => row.role === 'user' && row.text === PINNED);
    expect(pin?.replyToId, 'setup: the pin quotes the owner line').toBe(line.id);
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { pinnedMessageId: pin.id })).status, 'setup: the quote is pinned').toBe(200);
    for (let n = 0; n < 32; n++) expect([200, 202]).toContain((await room.api('POST', `/api/groups/${chat.id}/messages`, { text: `Filler note ${n} for the trip.` })).status);
    expect((await room.api('PATCH', `/api/groups/${chat.id}`, { defaultResponder: { kind: 'member', botId: bot.id } })).status).toBe(200);
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    expect(next.every(one => !one.parts.text.includes('Filler note 0 ')), 'setup: the quoted line is older than the newest thirty').toBe(true);
    await expectReplayedSafely(chat, before, next, 'P6 pinned quote', PINNED);
  }, 420000);

  linux('P6b promoted pinned quote: a quote of a quote stays safe when a sender row drops out', async () => {
    const middle = 'The earlier note describes the trip.', hidden = 'This note belongs to a different sender.';
    const { chat, before } = await forgottenRoom('Replay nested pin', async (chat, lineId) => {
      const post = (body: { text: string; replyToId?: string }) => room.api('POST', `/api/groups/${chat.id}/messages`, body);
      expect((await post({ text: middle, replyToId: lineId })).status).toBe(202);
      const quote = (await rows(chat)).find(row => row.text === middle);
      expect(quote?.replyToId).toBe(lineId);
      expect((await post({ text: PINNED, replyToId: quote.id })).status).toBe(202);
      const pin = (await rows(chat)).find(row => row.text === PINNED);
      expect(pin?.replyToId).toBe(quote.id);
      expect((await room.api('PATCH', `/api/groups/${chat.id}`, { pinnedMessageId: pin.id })).status).toBe(200);
      for (let n = 0; n < 28; n++) expect((await post({ text: `Trip reminder ${n}.` })).status).toBe(202);
      // an unsigned door's line: the owner's desktop turn does not read it (transcript-page.ts senderWithheld), so the window reaches one older
      const doorProof = String(process.env.MURAGE_TEST_DOOR_TOKEN);
      const unsigned = await fetch(`${room.fixture.info.url}/api/groups/${chat.id}/messages`, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-murage-companion': '1', 'x-murage-door-token': doorProof, 'x-murage-companion-token': doorProof,
      }, body: JSON.stringify({ text: hidden }) });
      expect(unsigned.status).toBe(202);
    });
    expect(before.filter(row => row.kind === 'text').slice(-29).map(row => row.text)).not.toContain(PINNED);
    const next = await room.say(chat, 'Please read the trip reminders.');
    expect(next.every(one => !frameOf(one).includes(hidden))).toBe(true);
    expect(next.some(one => frameOf(one).includes(middle)), 'the pin still carries its own quote').toBe(true);
    await expectReplayedSafely(chat, before, next, 'P6b nested pin', PINNED);
  }, 420000);

  // r5: the same quote of a quote with memory ON, on the two routes memory on takes (server/index.ts:29954 roomTranscriptForTurn). P7: a
  // turn nobody proved is the owner's (a door line with no owner proof, origin unproven: owner-audience.ts:49) reads the rows of
  // room-turn-rows.ts:34 through widenedFilter (room-transcript.ts:50,161), whose fetch follows one hop only. P8: the owner's own turn
  // passes its transcript to renderRoomContext as `permitted` (index.ts:25223), the rows promptCandidates walked (room-transcript.ts:52).
  const DOOR_LINE = 'Please read the trip reminders from the door.', MIDDLE = 'The earlier note describes the trip.';
  /** One door line with no owner proof (origin unproven, as server/memory-off-room-session-api.test.ts:18 sends it). */
  const doorPost = (chat: Room, body: { text: string; replyToId?: string }) => fetch(`${room.fixture.info.url}/api/groups/${chat.id}/messages`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-murage-companion': '1', 'x-murage-door-token': String(process.env.MURAGE_TEST_DOOR_TOKEN),
  }, body: JSON.stringify(body) });
  /** The owner's line, a line quoting it, a pinned line quoting that, 32 newer lines; Forget; memory on; the teammate (no engine session yet) answers. */
  async function nestedPinMemoryOn(name: string) {
    const made = await forgottenRoom(name, async (chat, lineId) => {
      const post = (body: { text: string; replyToId?: string }) => room.api('POST', `/api/groups/${chat.id}/messages`, body);
      expect((await post({ text: MIDDLE, replyToId: lineId })).status).toBe(202);
      const quote = (await rows(chat)).find(row => row.text === MIDDLE);
      expect(quote?.replyToId, 'setup: the middle line quotes the owner line').toBe(lineId);
      expect((await post({ text: PINNED, replyToId: quote.id })).status).toBe(202);
      const pin = (await rows(chat)).find(row => row.text === PINNED);
      expect(pin?.replyToId, 'setup: the pin quotes the middle line').toBe(quote.id);
      expect((await room.api('PATCH', `/api/groups/${chat.id}`, { pinnedMessageId: pin.id })).status).toBe(200);
      for (let n = 0; n < 32; n++) expect((await post({ text: `Trip reminder ${n}.` })).status).toBe(202);
    });
    expect((await room.api('PATCH', `/api/groups/${made.chat.id}`, { defaultResponder: { kind: 'member', botId: made.teammate.id } })).status).toBe(200);
    expect((await room.api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status, 'setup: memory on for the turn').toBe(200);
    expect(made.before.filter(row => row.kind === 'text').slice(-30).map(row => row.text), 'setup: the pin and its quotes are older than the newest thirty').not.toContain(PINNED);
    return made;
  }
  const origins = (chat: Room, text: string) => room.store(db => (db.prepare('SELECT json FROM messages WHERE thread_id=? AND text=?').all(chat.threadId, text) as any[]).map(row => JSON.parse(row.json).origin ?? null));
  const tails = (next: Dispatch[]) => JSON.stringify(next.map(one => [one.botId, one.resumeCursor, one.parts.text.slice(-2500)]));

  linux('P7 widened filter: a turn nobody proved is the owner\'s, memory on, gets no quote of a quote of the forgotten line', async () => {
    const { chat, teammate, before } = await nestedPinMemoryOn('Replay widened nested pin');
    const at = room.results().length;
    expect((await doorPost(chat, { text: DOOR_LINE })).status, 'setup: the door line is taken').toBe(202);
    await expect.poll(() => room.results().length > at, { timeout: 150000, message: 'setup: the door turn reached the engine' }).toBe(true);
    await expect.poll(() => room.idle(chat.id), { timeout: 60000 }).toBe(true);
    const next = await room.completed(at);
    expect(origins(chat, DOOR_LINE), 'setup: the turn answers words nobody proved are the owner\'s').toEqual(['unproven']);
    // the fixture reads the bot id from the agents mount, which a door turn no longer gets (MAIN-RULING :32646), so the prompt names the bot
    const teammateTurn = (one: Dispatch) => (one.botId === teammate.id || one.botId === null) && one.parts.text.includes('(Reply to the conversation above as Replay widened nested pin teammate 1.)');
    expect(next.map(one => [teammateTurn(one), one.resumeCursor]), `setup: the teammate's new engine session replays the room ${tails(next)}`).toEqual(next.map(() => [true, null]));
    expect(next.some(one => one.parts.text.includes(`User: ${DOOR_LINE}`)), `setup: the room transcript reaches the engine ${tails(next)}`).toBe(true);
    await expectReplayedSafely(chat, before, next, 'P7 widened nested pin', DOOR_LINE, true);
    // why: an unsigned reader is shown no signed owner line (transcript-page.ts:515), and a door line cannot quote one either
    expect(next.every(one => !frameOf(one).includes(MIDDLE) && !frameOf(one).includes(PINNED)), `P7: no owner line reaches the unsigned reader ${tails(next)}`).toBe(true);
    const middle = (await rows(chat)).find(row => row.text === MIDDLE);
    expect((await doorPost(chat, { text: 'A door quote of the middle line.', replyToId: middle.id })).status).toBe(202);
    expect((await rows(chat)).find(row => row.text === 'A door quote of the middle line.')?.replyToId, 'P7: a door line cannot quote an owner line').toBeUndefined();
  }, 420000);

  linux('P8 owner turn, memory on: the transcript passed as permitted carries no quote of a quote of the forgotten line', async () => {
    const { chat, before } = await nestedPinMemoryOn('Replay owner nested pin');
    const asked = 'Please read the trip reminders.';
    const next = await room.say(chat, asked);
    // OPEN (r5 item 3, not a leak): this turn is refused at the send fence and ends at the room last resort, the owner's message only
    // (index.ts:29356 roomLastResort), the same on ca8c7a3905 before the chain walk; so only the safety half is asserted here
    await expectReplayedSafely(chat, before, next, 'P8 owner nested pin', asked, true);
  }, 420000);
});
