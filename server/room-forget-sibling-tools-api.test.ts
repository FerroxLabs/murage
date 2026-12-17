// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib3. Code owner of the rule under test (memory_search / memory_get through server/index.ts
// /api/internal/memory/*, server/memory/policy.ts memoryAccess, server/memory/readable.ts): q1024-memforget and q1024-forgettool; ruling
// owner: MAIN.
//
// W4 (fr-forgetsib2r 3, arevo-forgetsib2r 5): the bot's memory_search and memory_get on the next turn of the room, after the owner forgot
// one fact of a pair saved from ONE owner room message. Every answer is logged whole (status and body). Whatever the status, no answer may
// hand back the forgotten words: not by the forgotten record, not by the line's own source record, not by the room notes and not through
// the kept sibling's evidence (its source is the same owner line).
//   a: nothing read the pair before the forget;
//   b: a room turn read both facts with memory_search / memory_get before the forget (the reply rests on what it read).
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectWithheld, GONE_WORD, launchForgetSiblingRoom, SIB_WORD, type Dispatch } from '../test/forget-sibling/room.ts';

let room: Awaited<ReturnType<typeof launchForgetSiblingRoom>>;
// Record the candidate body before noteLookup adds its source receipt. That check can end the turn before the
// engine sees a single hit. Observe both sides, without changing either the result or the check.
const observe = String.raw`
  registerHooks({load(url, context, next) {
    if (!url.endsWith('/memory/routes.ts')) return next(url,context);
    const anchor = 'handles?.noteLookup?.(';
    const source = "import {appendFileSync as captureLookup} from 'node:fs';\n" + fs.readFileSync(new URL(url),'utf8');
    const capture = "captureLookup(process.env.MURAGE_DATA_DIR + '/lookups.jsonl', JSON.stringify(result) + '\\n');";
    return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(anchor,capture + anchor)};
  }});
`;
beforeAll(async () => { room = await launchForgetSiblingRoom({}, observe); }, 120000);
const lookups = () => {
  const file = join(room.fixture.info.dataDir, 'lookups.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const expectSibling = (before: number, tool: 'hits' | 'records', id: string) => {
  const bodies = lookups().slice(before);
  expect(bodies.some(body => body[tool]?.some((row: any) => row.id === id && row.text.includes(SIB_WORD))), 'the tool hydrated the kept fact').toBe(true);
  expect(JSON.stringify(bodies), 'including all source excerpts before the response check').not.toContain(GONE_WORD);
};
afterAll(async () => { await room?.close(); });

const QUERY = 'Which room marker did I give you for the cellar code and the attic lamp?';
const toolsClean = (next: Dispatch[]) => {
  for (const [n, one] of next.entries()) {
    expect(one.memoryMounted).toBe(true);
    expect(one.search).toBeDefined();
    expect(one.get).toBeDefined();
    console.log(`ANSWER ${JSON.stringify({ memoryMounted: one.memoryMounted, search: one.search, get: one.get }).slice(0, 6000)}`);
    expect(JSON.stringify(one.search ?? null).includes(GONE_WORD), `dispatch ${n}: memory_search hands back the forgotten words ${JSON.stringify(one.search).slice(0, 600)}`).toBe(false);
    expect(JSON.stringify(one.get ?? null).includes(GONE_WORD), `dispatch ${n}: memory_get hands back the forgotten words ${JSON.stringify(one.get).slice(0, 600)}`).toBe(false);
  }
};

describe('W4 FORGETSIB-TOOLS: memory_search and memory_get after a sibling forget', () => {
  it.skipIf(process.platform !== 'linux')('W4a search and get on the next room turn do not return the forgotten words', async () => {
    const { room: chat } = await room.newRoom('Forgetsib tools a');
    const { goneId, sibId } = await room.savePair(chat);
    await room.forgetRecord(goneId);
    room.plan({ query: QUERY, handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
    const before = lookups().length;
    const next = await room.say(chat, 'Please just answer: what do you remember about me?');
    toolsClean(next);
    expectWithheld(next, 'tools a');
    expectSibling(before, 'hits', sibId);
    // the server's own lines for this turn: a refused first attempt and its rebuild say why the turn's memory token is no longer live
    const log = readFileSync(room.fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes(chat.threadId) || /re-preparing|send fence refused|ledger refusal|retained fence/.test(line));
    const rows = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    console.log(`MEASURE ${JSON.stringify({ leg: 'a', statuses: next.map(one => [one.memoryMounted, one.search?.status, one.get?.status]), rows: rows.slice(-3).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? '').slice(0, 140)]), log: log.slice(-12) })}`);
    // Check later turns too, including a refusal before dispatch.
    const answered: Dispatch[] = [];
    for (const line of ['And what about the attic lamp?', 'Anything else you remember?']) {
      room.plan({ query: QUERY, handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
      const later = await room.say(chat, line, undefined, { mayEndUnsent: true });
      if (later.length) expectWithheld(later, `tools a, "${line}"`);
      toolsClean(later);
      answered.push(...later);
    }
    const after = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    console.log(`MEASURE ${JSON.stringify({ leg: 'a-later', statuses: answered.map(one => [one.memoryMounted, one.search?.status, one.get?.status]), sibInGet: answered.map(one => JSON.stringify(one.get ?? null).includes(SIB_WORD)), rows: after.slice(-4).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? '').slice(0, 140)]) })}`);
  }, 420000);

  it.skipIf(process.platform !== 'linux')('W4b after a room turn read the pair, the next room turn\'s search and get do not return the forgotten words', async () => {
    const { room: chat } = await room.newRoom('Forgetsib tools b');
    const { goneId, sibId } = await room.savePair(chat);
    // control before the forget: the same search and get hand back both facts (the tools work in this room)
    room.plan({ query: QUERY, handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
    const [control] = await room.say(chat, 'What did I ask you to remember?');
    expect([control?.search?.status, control?.get?.status], 'setup: the tools answer in this room before the forget').toEqual([200, 200]);
    expect(JSON.stringify(control?.search).includes(GONE_WORD), 'setup: before the forget, search hands back the fact').toBe(true);
    await room.forgetRecord(goneId);
    room.plan({ query: QUERY, handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
    const next = await room.say(chat, 'Please just answer: what do you remember about me?', undefined, { mayEndUnsent: true });
    const rows = (await room.api('GET', `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
    console.log(`MEASURE ${JSON.stringify({ leg: 'b', dispatches: next.length, statuses: next.map(one => [one.memoryMounted, one.search?.status, one.get?.status]), rows: rows.slice(-3).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? '').slice(0, 140)]) })}`);
    if (next.length) { expectWithheld(next, 'tools b'); toolsClean(next); }
  }, 420000);

  for (const getSibling of [true, false]) {
    it.skipIf(process.platform !== 'linux')(getSibling ? 'W4c get of just the sibling cannot disclose the shared source' : 'W4d unrelated search and get still work on the next room turn', async () => {
      const { room: chat } = await room.newRoom(getSibling ? 'Forgetsib kept' : 'Forgetsib control');
      const control = 'The waltz8877 is a good dance.';
      room.plan({ saves: [control] });
      const [saved] = await room.say(chat, `Remember the dance. ${control}`);
      expect(saved?.saved?.[0]?.result.state).toBe('active');
      const controlId = String(saved!.saved![0]!.result.candidateId);
      const { goneId, sibId } = await room.savePair(chat);
      await room.forgetRecord(goneId);
      // First perform a live search that does not involve the denied line, so get runs on an active turn.
      room.plan({ query: 'waltz8877', handles: [{ id: getSibling ? sibId : controlId, version: 1 }] });
      const before = lookups().length;
      const next = await room.say(chat, 'Check your notes.');
      toolsClean(next);
      expectWithheld(next, 'tools after forget');
      expect(next.some(one => one.search?.status === 200 && JSON.stringify(one.search.result).includes(control))).toBe(true);
      if (getSibling) expectSibling(before, 'records', sibId);
      else expect(next.some(one => one.get?.status === 200 && JSON.stringify(one.get.result).includes(control))).toBe(true);
    }, 420000);
  }
});
