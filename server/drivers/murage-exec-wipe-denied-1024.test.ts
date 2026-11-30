// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-gh52 (issue 52: the owner pressed Run on a command card and it said "denied"). Owner: lane q1024-gh52 owns this witness and the
// source change in murage-exec-wipe.ts askExecWipe; the card reads `request.resolved` (server/index.ts, source user = the owner's own answer).
import { expect, it } from 'vitest';
import type { RuntimeEvent } from '../contracts.ts';
import { askExecWipe } from './murage-exec-wipe.ts';

const request = { command: 'fixture', cardCommand: 'fixture', cwd: '/fixture', targets: [] as string[] };
function card(isLive: () => boolean) {
  const events: RuntimeEvent[] = [], stop = new AbortController(); let finish!: (behavior: string, source?: 'user' | 'timeout' | 'system') => Promise<boolean>;
  const answer = askExecWipe({ provider: 'fixture', emit: e => { events.push(e); }, register: (_id, fn) => { finish = fn; }, remove: () => {}, confirm: () => {}, canAllow: () => true },
    'fixture-thread', 'fixture-turn', isLive, request, stop.signal);
  return { events, answer, finish: (behavior: string) => finish(behavior) };
}

it('RUN-ENDED Run pressed after the turn ended: the card is closed by the system, never recorded as the owner denying it', async () => {
  let live = true;
  const c = card(() => live);
  live = false;
  expect(await c.finish('allow')).toBe(true);
  expect(await c.answer).toBe('deny');
  // base 7d1749151b: source 'user' (the card then reads "Denied" for a command the owner allowed)
  expect(c.events.at(-1)).toMatchObject({ type: 'request.resolved', behavior: 'deny', source: 'system' });
});

it('RUN-LIVE Run pressed on a live turn is allowed as the owner\'s answer', async () => {
  const c = card(() => true);
  expect(await c.finish('allow')).toBe(true);
  expect(await c.answer).toBe('allow');
  expect(c.events.at(-1)).toMatchObject({ type: 'request.resolved', behavior: 'allow', source: 'user' });
});

it('NO-LIVE the owner\'s own No stays the owner\'s answer', async () => {
  const c = card(() => true);
  expect(await c.finish('deny')).toBe(true);
  expect(c.events.at(-1)).toMatchObject({ type: 'request.resolved', behavior: 'deny', source: 'user' });
});
