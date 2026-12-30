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
const DETAIL = { kind: 'command', tool: 'Bash', request: [{ label: 'command', commandString: true, value: { text: 'ls notes' } }], result: { text: OUT, left: 40, tail: 'the end' } };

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

import { StepsLine } from './StepsLine';
import { setLocale } from '@/lib/i18n';

const claim = 'look at <a href="/">orders</a> [here](https://example.org)';
const names = (data: Record<string, unknown>, body = { ...DETAIL, purpose: claim }) =>
  api.mockImplementation(async (path: string) => path.includes('/step-labels?') ? data : body);
const keptStep = (n: number, ended = 'done') => step(n, 'Bash', {
  kept: true, ok: ended === 'done', step: { ended, endedAt: T0 + (n + 6) * 1000 },
});
const running = (n: number) => step(n, 'Bash', { ok: undefined });
async function card(messages: Message[], live = false, waiting = false) {
  mount(h(StepsLine, { item: { kind: 'steps', id: 'group', at: T0, messages, complete: true },
    botName: 'Nova', threadId: 'thread', live, waiting, toolCalls: true, reviewId: 'held', reviewMessageId: 'ask' } as any));
  await settle();
}

it('keeps the bot claim literal and apart from the result, with attribution, command copy and no tick', async () => {
  names({ s1: { action: 'purpose', text: claim } });
  await card([keptStep(1, 'failed'), step(2, 'Read')]);
  expect.soft(row('s1').textContent).toContain(claim);
  expect.soft(row('s1').textContent).toContain('Did not work');
  await press(row('s1').querySelector('button')!);
  expect.soft(detail()!.textContent).toContain("The bot's own words");
  expect.soft(detail()!.textContent).toContain('Stopped with an error after 6s');
  expect.soft(detail()!.textContent).toContain('What came back');
  expect(detail()!.querySelector('a, .lucide-check')).toBeNull();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const copy = button('Copy');
  if (copy) await press(copy);
  expect(writeText).toHaveBeenCalledWith('ls notes');
});

it('names files, folders and program fallbacks, distinguishes Murage from the engine', async () => {
  names({ s1: { action: 'read', text: 'form.js', folder: 'shop/pages' }, s2: { action: 'install' },
    s3: { action: 'pipeline', text: 'sort', n: 2 } }, { ...DETAIL, purpose: '' });
  await card([step(1, 'Read', { kept: true }), keptStep(2, 'failed'), step(4, 'Edit'), keptStep(3)]);
  expect.soft(row('s1').textContent).toContain('Read form.js');
  expect.soft(row('s1').textContent).toContain('in shop/pages');
  expect.soft(row('s2').textContent).toContain('Tried to install packages');
  expect.soft(row('s3').textContent).toContain('Ran sort and 2 more programs');
  await press(row('s2').querySelector('button')!);
  expect.soft(detail()!.textContent).toContain("Murage's reading of the command. This engine sent no purpose.");
  expect(detail()!.textContent).toContain('Install packages');
});

it.each([
  ['finished', false, false, 'Last command'], ['running', true, false, 'Installing packages'],
  ['failed', true, false, '1 did not work: Check orders'], ['waiting', true, true, '1 waiting for you: Wants to install packages'],
] as const)('a %s group tells the most important step only while closed', async (state, live, waiting, expected) => {
  names({ s1: { action: 'program', text: 'sort' }, s2: { action: 'purpose', text: 'Check orders' },
    s3: { action: 'program', text: 'wc' }, s4: live ? { action: 'install' } : { action: 'purpose', text: 'Last command' } });
  await card([keptStep(1), keptStep(2, ['failed', 'waiting'].includes(state) ? 'failed' : 'done'), keptStep(3), live ? running(4) : keptStep(4)], live, waiting);
  const fold = document.querySelector<HTMLButtonElement>('[data-testid="step-fold"] button')!;
  expect.soft(fold?.textContent).toContain(expected);
  if (live && !waiting) expect.soft(line().getAttribute('aria-label')).toContain('Installing packages');
  if (!fold) return;
  await press(fold);
  expect(fold.textContent).not.toContain(expected);
  expect(row('s4')).toBeTruthy();
  if (waiting) {
    const panel = document.createElement('section');
    panel.dataset.approvalPanel = ''; panel.dataset.approvalRequest = 'held'; panel.tabIndex = -1;
    document.body.append(panel);
    const review = row('s4').querySelector('button')!;
    expect(review?.textContent).toContain('Review');
    await press(review);
    expect(document.activeElement).toBe(panel);
  }
});

it('Forget keeps a denied command in the denied tense on the single line', async () => {
  names({ s1: { action: 'cleared' } });
  await card([keptStep(1, 'denied')]);
  expect(line().getAttribute('aria-label')).toContain('Wanted to run a command');
  expect(line().textContent).toContain('Cleared by Forget');
});

it('Forget keeps a waiting row in the waiting tense with Review', async () => {
  names({ s1: { action: 'cleared' } });
  await card([running(1), step(2, 'Read')], true, true);
  expect(row('s1').textContent).toContain('Wants to run a command');
  expect(row('s1').textContent).toContain('Review');
});

it('Forget explains an open running step without offering Copy', async () => {
  names({ s1: { action: 'cleared' } });
  await card([running(1), step(2, 'Read')], true);
  await press(row('s1').querySelector('button')!);
  expect(detail()?.textContent).toContain('cleared when you used Forget');
  expect(button('Copy')).toBeUndefined();
});

it('Forget drops a closed label and ignores a late answer, restart never claims Forget', async () => {
  names({ s1: { action: 'purpose', text: claim } });
  await card([keptStep(1)]);
  expect.soft(line().getAttribute('aria-label')).toContain(claim);
  let late: (body: unknown) => void = () => {};
  api.mockImplementation(() => new Promise(resolve => { late = resolve; }));
  act(() => learnForgetStamp('step-change')); await settle();
  expect(document.body.innerHTML).not.toContain(claim);
  names({ s1: { action: 'cleared' } });
  act(() => learnForgetStamp('step-changed-again')); await settle();
  await act(async () => late({ s1: { action: 'purpose', text: claim } }));
  expect(document.body.innerHTML).not.toContain(claim);
  expect.soft(line().textContent).toContain('Cleared by Forget');
  names({});
  act(() => stamps.learnServerRun('new-run')); await settle();
  expect(line().textContent).not.toContain('Cleared by Forget');
});

it.each([
  ['en', 'Installing packages'], ['de', 'Pakete werden installiert'], ['es', 'Instalando paquetes'],
  ['fr', 'Installation des paquets'], ['pt-br', 'Instalando pacotes'], ['hi', 'पैकेज इंस्टॉल हो रहे हैं'],
  ['ja', 'パッケージをインストール中'], ['zh', '正在安装软件包'],
])('%s names the live action in the screen reader label', async (locale, words) => {
  await setLocale(locale);
  try {
    names({ s1: { action: 'install' } });
    await card([running(1), step(2, 'Read')], true);
    await expect.poll(async () => { await settle(); return line().getAttribute('aria-label'); }).toContain(words);
  } finally { cleanup(); await setLocale('en'); }
});

it('a parallel approval keeps the other command live and Review on the waiting step only', async () => {
  names({ s1: { action: 'program', text: 'rsync', reviewMessageId: 'ask' }, s2: { action: 'install' } });
  await card([running(1), running(2)], true, true);
  expect(row('s1').textContent).toContain('Wants to run rsync');
  expect(row('s1').textContent).toContain('Review');
  expect(row('s2').textContent).not.toContain('Review');
  expect(line().getAttribute('aria-label')).toContain('Installing packages');
});

it('a short group of unnamed commands still shows its last known purpose', async () => {
  names({ s3: { action: 'purpose', text: 'Restore order settings' } });
  await card([step(1, 'Bash'), step(2, 'Bash'), keptStep(3)]);
  const fold = document.querySelector('[data-testid="step-fold"]')!;
  expect(fold.textContent).toContain('Ran 3 commands');
  expect(fold.textContent).toContain('Restore order settings');
});
