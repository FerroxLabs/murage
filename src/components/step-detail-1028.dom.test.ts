// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28 the second click on a step (spec/STEPS.md "The row detail", "Raw") through the real MessagesList: a row opens only when something
// is kept behind it, nothing is asked of the server before the click, and Raw shows the same kept text and no other.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { MessagesList } from './ChatView';
import type { Message } from '@/state/store';
import { learnForgetStamp } from '@/lib/forget-stamp';
import * as stamps from '@/lib/forget-stamp';

const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [{ instanceId: 'fixture', driverKind: 'fuigoAgent' }], bots: [], focusMessage: null } as any, dispatch: () => {} }));
const api = vi.hoisted(() => vi.fn());
vi.mock('@/state/store', async original => ({ ...(await original<typeof import('@/state/store')>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }), useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state, api }));
vi.mock('@/lib/use-surface', async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock('@/lib/bot-email', () => ({ useEmailStatus: () => ({ kind: 'off' }) }));
vi.mock('@/lib/learning-counts', async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock('./SettingsPanel', () => ({ SettingsPanel: () => null }));

const T0 = Date.parse('2026-12-20T10:00:00Z');
const BOT: any = { id: 'bot', name: 'Nova', threadId: 'thread', modelSelection: { instanceId: 'fixture', model: 'fixture' } };
const step = (n: number, name: string, tool: Record<string, unknown> = {}): Message => ({ id: `s${n}`, at: T0 + n * 1000, role: 'bot', kind: 'activity', turnId: 'T', tool: { name, ok: true, ...tool } } as Message);
const ask: Message = { id: 'u', at: T0, role: 'user', kind: 'text', text: 'Please do it' };
const done: Message = { id: 'z', at: T0 + 99_000, role: 'bot', kind: 'text', turnId: 'T', text: 'All done.', turnTerminal: true } as Message;
const OUT = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n');
const DETAIL = { kind: 'command', tool: 'Bash', request: [{ label: 'command', value: { text: 'ls notes' } }], result: { text: OUT, left: 40, tail: 'the end' } };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { api.mockReset(); api.mockImplementation(async (path: string) => (path.includes('/steps/') ? DETAIL : {})); });
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });
const asked = () => api.mock.calls.map(([path]) => path as string).filter(path => path.includes('/steps/'));
const press = async (node: Element) => { act(() => (node as HTMLElement).click()); await settle(); };
const key = async (node: Element, name: string) => { act(() => { node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); }); await settle(); };
const line = () => document.querySelector<HTMLElement>('[data-run-toggle]')!;
const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="step-row"][data-mid="${id}"]`)!;
const detail = () => document.querySelector<HTMLElement>('[data-testid="step-detail"]');
const button = (text: string) => [...document.querySelectorAll('button')].find(one => one.textContent === text)!;
async function render(messages: Message[], show = false) {
  fixture.state.showToolCalls = show; fixture.state.config = { features: { showToolCalls: show } };
  mount(h(MessagesList, { messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false, bot: { ...BOT, messages }, editingId: null, editDrafts: {}, canRetryLast: false } as any));
  await expect.poll(async () => { await settle(); return document.querySelectorAll('[data-testid="steps"]').length; }, { timeout: 10_000 }).toBe(1);
}

it('only a step with something kept opens, and the server is asked on that click and not before', async () => {
  await render([ask, step(1, 'Read'), step(2, 'Bash', { kept: true }), step(3, 'Grep'), done], true);
  expect(line().getAttribute('aria-expanded')).toBe('true');
  expect(asked()).toEqual([]);
  expect(row('s1').querySelector('button')).toBeNull();
  await press(row('s2').querySelector('button')!);
  expect(asked()).toEqual(['/api/threads/thread/steps/s2/detail']);
  expect(detail()!.querySelector('dt')!.textContent).toBe('Command');
  expect(detail()!.querySelector('dd')!.textContent).toBe('ls notes');
  expect(detail()!.textContent).not.toContain('Bash');
});

it('a long result is cut at five lines with a button for all of them, and says what was not kept', async () => {
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read'), done]);
  await press(line()); await press(row('s1').querySelector('button')!);
  expect(detail()!.querySelector('.steps-clip')).not.toBeNull();
  await press(button('Show all 11 lines'));
  expect(detail()!.querySelector('.steps-clip')).toBeNull();
  expect(detail()!.textContent).toContain('line 9\n(40 lines not kept)\nthe end');
});

it('Raw is the third click, holds the tool name and the same kept text, and copies it', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read'), done]);
  await press(line()); await press(row('s1').querySelector('button')!);
  expect(document.querySelector('[data-testid="step-raw"]')).toBeNull();
  await press(button('Raw'));
  const raw = document.querySelector('[data-testid="step-raw"] pre')!.textContent!;
  const [call, result] = raw.split('\n\n');
  expect(JSON.parse(call!)).toEqual({ tool: 'Bash', request: { command: 'ls notes' } });
  expect(result).toBe(`${OUT}\n(40 lines not kept)\nthe end`);
  await press(button('Copy'));
  expect(writeText).toHaveBeenCalledWith(raw);
  expect(asked()).toHaveLength(1);
});

it('Escape closes the step, then the list, and the focus goes back each time', async () => {
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read'), done]);
  await press(line()); const opener = row('s1').querySelector('button')!; await press(opener);
  await key(detail()!, 'Escape');
  expect(detail()).toBeNull(); expect(document.activeElement).toBe(opener);
  await key(opener, 'Escape');
  expect(row('s1')).toBeNull(); expect(document.activeElement).toBe(line());
});

it('the line of a single step opens to its detail, never by itself; a fold of nameless steps opens when one of them is kept', async () => {
  await render([ask, step(1, 'Bash', { kept: true }), done], true);
  expect(line().getAttribute('aria-expanded')).toBe('false'); expect(asked()).toEqual([]);
  await press(line());
  expect(detail()!.textContent).toContain('ls notes');
  cleanup(); document.body.replaceChildren();
  await render([ask, ...[1, 2, 3, 4].map(n => step(n, 'Bash', { kept: n === 3 })), done]);
  await press(line()); await press(document.querySelector('[data-testid="step-fold"] button')!);
  expect([1, 2, 3, 4].map(n => Boolean(row(`s${n}`).querySelector('button')))).toEqual([false, false, true, false]);
});

it('details that have gone say so, and a failed read says something else; the time a step took shows when it is known', async () => {
  api.mockImplementation(async (path: string) => { if (path.includes('/steps/')) throw Object.assign(new Error('no'), { status: path.includes('s1') ? 404 : 503 }); return {}; });
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read', { kept: true }), done]);
  await press(line()); await press(row('s1').querySelector('button')!); await press(row('s2').querySelector('button')!);
  expect(row('s1').textContent).toContain('no longer kept'); expect(row('s2').textContent).toContain('could not be loaded');
  cleanup(); document.body.replaceChildren();
  api.mockImplementation(async (path: string) => (path.includes('/steps/') ? DETAIL : {}));
  await render([ask, step(1, 'Bash', { kept: true, step: { endedAt: T0 + 5_000 } }), done]);
  await press(line());
  expect(document.querySelector('.steps-foot')!.textContent).toMatch(/· 4s/);
});

it('a Forget made anywhere takes an open detail off this screen, its Raw and Copy with it, and an answer still on its way', async () => {
  act(() => learnForgetStamp('stamp-1'));
  let late: (detail: unknown) => void = () => {};
  api.mockImplementation((path: string) => (path.includes('/s2/') ? new Promise(resolve => { late = resolve; }) : Promise.resolve(path.includes('/steps/') ? DETAIL : {})));
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read', { kept: true }), done]);
  await press(line()); await press(row('s1').querySelector('button')!); await press(button('Raw')); await press(row('s2').querySelector('button')!);
  act(() => learnForgetStamp('stamp-1')); await settle();
  expect(document.querySelector('[data-testid="step-raw"]'), 'the same stamp again is no Forget').not.toBeNull();
  // the server's details are gone before it says the new stamp
  api.mockImplementation(async () => { throw Object.assign(new Error('no'), { status: 404 }); });
  act(() => learnForgetStamp('stamp-2')); await settle();
  await act(async () => late(DETAIL)); await settle();
  expect(document.querySelector('[data-testid="step-raw"]')).toBeNull();
  expect(button('Raw')).toBeUndefined(); expect(button('Copy')).toBeUndefined();
  expect(document.body.textContent).not.toMatch(/ls notes|line 1|the end/);
  for (const id of ['s1', 's2']) { expect(row(id).textContent).toContain('no longer kept'); expect(row(id).querySelector('.steps-foot')!.textContent, 'the time it began stays').toMatch(/\d\d/); }
});

it('an open detail stays open, its Raw with it, when a stamp comes and the server still has the details', async () => {
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read'), done]);
  await press(line()); await press(row('s1').querySelector('button')!); await press(button('Raw'));
  act(() => learnForgetStamp('stamp-first')); await settle();
  expect(document.querySelector('[data-testid="step-raw"]')!.textContent).toContain('ls notes');
  expect(row('s1').textContent).not.toContain('no longer kept');
});

it.each<[string, () => void]>([
  ['a new Forget stamp', () => learnForgetStamp(`stamp-${Math.random()}`)],
  ['another run of the server', () => (stamps as { learnServerRun?: (run: unknown) => void }).learnServerRun?.(`run-${Math.random()}`)],
])('%s hides an open detail at once, its Raw and Copy with it, while the server is asked again', async (_name, tell) => {
  await render([ask, step(1, 'Bash', { kept: true }), step(2, 'Read'), done]);
  await press(line()); await press(row('s1').querySelector('button')!); await press(button('Raw'));
  expect(button('Copy'), 'setup: the words can be copied').toBeTruthy();
  // the answer never comes
  api.mockImplementation(() => new Promise(() => {}));
  act(tell);
  expect(document.body.textContent).not.toMatch(/ls notes|line 1|the end/);
  expect([button('Raw'), button('Hide raw'), button('Copy')]).toEqual([undefined, undefined, undefined]);
  expect(document.querySelector('[data-testid="step-raw"]')).toBeNull();
  expect(detail()!.getAttribute('aria-busy')).toBe('true');
});

it('1B6 retries just the failed read and Forget still wins over its late answer', async () => {
  await render([ask, step(1, 'Bash', { kept: true }), done]);
  api.mockRejectedValueOnce({ status: 503 });
  await press(line());
  expect(button('Retry')).toBeDefined();
  await press(button('Retry'));
  expect(asked()).toEqual(['/api/threads/thread/steps/s1/detail', '/api/threads/thread/steps/s1/detail']);
  expect(detail()?.textContent).toContain('ls notes');
  api.mockRejectedValueOnce({ status: 503 });
  act(() => learnForgetStamp('retry-refresh')); await settle();
  let resolve!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockRejectedValueOnce({ status: 404 });
  await press(button('Retry'));
  act(() => learnForgetStamp('retry-forgotten')); await settle();
  await act(async () => resolve(DETAIL));
  expect(detail()?.textContent).toContain('no longer kept');
  expect(button('Retry')).toBeUndefined();
  expect(detail()?.textContent).not.toContain('ls notes');
});
