// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// F32 Q3 (MAIN-RULING 2026-12-01T12:29:44Z, BROWSER SWARM B2): the Browser panel's header is the route line of the conversation being
// viewed. On a stepped-down turn the extension panel keeps its place under it, with no live view of the bot's own browser.
// Real path: the production BrowserPopout reads the bot from GET /api/bots/:id (BrowserStoreProvider) and renders UnifiedBrowserPanel;
// the lines are minted by the server's own producers (server/browser-ladder.ts), the record the server stores on the task.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount } from '../testing/dom-harness';
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from '../../shared/engine-close-copy';
import { BrowserStoreProvider, useStore } from '@/state/store';
import { StopTurn } from './StopTurn';
import { BrowserPopout } from './BrowserPopout';
import { climbRouteLine } from '../../server/browser-ladder';

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());

const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }));
let bot: Record<string, unknown>;
let fetched: string[] = [];
const interrupt = vi.fn<(init?: RequestInit) => Promise<Response>>();
const settleAll = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const header = () => document.querySelector('[data-route-line]')?.textContent ?? null;
// MAIN-RULING :32647 removed the step-down and its producer; a task record 1.0.25 stored before the upgrade still carries this line.
const steppedDown = { state: 'stepped-down', rung: 1, code: 'host_offline', button: 'reconnect-browser', text: "Used Dax's browser: your browser isn't answering, so Dax isn't signed in as you." };
const climbed = climbRouteLine('challenge', 'shop.example');
// A task saved before 1.0.26 can still carry the old screen line.
const screen = { state: 'screen', rung: 3, code: 'builtin_check_failed', text: "Switching to the computer: the browser is not available this turn, so I'll use the screen instead." } as const;

beforeEach(() => {
  vi.useFakeTimers();
  fetched = [];
  document.title = '';
  interrupt.mockReset().mockImplementation(async () => Response.json({ error: ENGINE_STOP_UNCONFIRMED_SENTENCE }, { status: 409 }));
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetched.push(url);
    if (url === '/api/bots/b1/interrupt') return interrupt(init);
    if (url.startsWith('/api/bots/b1?messages=0')) return json({ bot });
    if (url.startsWith('/api/config')) return json({ surface: 'desktop', composio: {} });
    if (url.startsWith('/api/browser-choice/setup-list')) return json({ bots: [] });
    if (url === '/api/bots/b1/browser-extension/mode') return json({ mode: 'step' });
    if (url.startsWith('/api/bots/b1/browser-extension')) return json({ profiles: [], bindings: [], helper: { running: false }, storeUrl: null });
    if (url.startsWith('/api/bots/b1/browser') && !url.includes('extension')) return json({ generation: 1, held: false, connected: true, protectedDocument: false, url: 'about:blank' });
    return json({});
  }) as typeof fetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const base = { id: 'b1', name: 'Dax', threadId: 't1', messages: [], modelSelection: { instanceId: 'i1' } };
// q1026-browser-ui: an authorized extension bot (paired profile); an unpaired one shows the connect row instead of the extension panel.
const extensionBot = (tasks: unknown[]) => ({ ...base, useMyChrome: true, browserTransport: 'extension', browserExtensionProfileId: 'p1', tasks });
const ownBrowserBot = (tasks: unknown[]) => ({ ...base, tasks });

describe('F32 Q3: the route line is the Browser panel header', () => {
  it('Q3-W1 stepped-down turn: the line heads the panel, the extension panel keeps its place, no live view of the bot\'s own browser', async () => {
    bot = extensionBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: steppedDown }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(header()).toBe("Used Dax's browser: your browser isn't answering, so Dax isn't signed in as you.");
    expect(document.querySelector('main')!.firstElementChild!.hasAttribute('data-route-line')).toBe(true);
    expect(fetched.filter(url => url.startsWith('/api/bots/b1/browser/frame'))).toEqual([]);
    expect(fetched.some(url => url.startsWith('/api/bots/b1/browser-extension'))).toBe(true);
  });
  it('Q3-W2 climbed turn on a bot whose own browser is selected: the line heads the panel', async () => {
    bot = ownBrowserBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: climbed }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(header()).toBe('Used your browser: shop.example blocks bot browsers.');
  });
  it('Q3-W3 only the viewed conversation\'s line: a newer conversation listed first with its own line does not take the header', async () => {
    bot = extensionBot([{ threadId: 't2', title: 'b', createdAt: 2, routeLine: climbed }, { threadId: 't1', title: 'a', createdAt: 1, routeLine: steppedDown }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(header()).toBe("Used Dax's browser: your browser isn't answering, so Dax isn't signed in as you.");
  });
  it('Q3-W4 the header follows the stored record: a new request\'s line replaces the old one, a cleared line removes it', async () => {
    bot = extensionBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: steppedDown }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    bot = extensionBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: climbed }]);
    await settleAll(2500);
    expect(header()).toBe('Used your browser: shop.example blocks bot browsers.');
    bot = extensionBot([{ threadId: 't1', title: 'a', createdAt: 1 }]);
    await settleAll(2500);
    expect(header()).toBeNull();
  });
  it('W-R4 rung 3 (MAIN-RULING n4:15728, q1025-rung3): the move to this computer heads the panel with the server-written line', async () => {
    bot = ownBrowserBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: screen }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(header()).toBe("Switching to the computer: the browser is not available this turn, so I'll use the screen instead.");
  });
  it('DOM (arb-rung3a B3, q1025-rung3): a legacy mid-turn screen line with empty text renders no header', async () => {
    bot = ownBrowserBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: { state: "screen", rung: 3, code: "midturn_screen", text: "" } }]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(document.querySelector('[data-route-line]'), 'DOM an empty mid-turn line rendered a header').toBeNull();
  });
  it('Q3-W5 the viewed conversation is outside the task window (asked for since): its line still heads the panel', async () => {
    bot = { ...extensionBot([{ threadId: 't2', title: 'b', createdAt: 2 }]), extraTasks: [{ threadId: 't1', title: 'a', createdAt: 1, routeLine: steppedDown }] };
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(document.title).toBe('Dax · Browser'); // setup: the popout loaded the bot from GET /api/bots/b1
    expect(header()).toBe("Used Dax's browser: your browser isn't answering, so Dax isn't signed in as you.");
  });
});

const activeTask = (threadId: string, turnStartedAt: number, routeLine = climbed) =>
  ({ threadId, title: threadId, createdAt: 1, activity: 'working', busy: true, turnStartedAt, routeLine });

describe.each(['builtin', 'chrome-direct', 'chrome-extension'] as const)('%s pop-out', mode => {
  const running = (threadId: string, tasks: unknown[]) => ({
    ...(mode === 'chrome-extension' ? extensionBot(tasks) : ownBrowserBot(tasks)),
    browserMode: mode, useMyChrome: mode !== 'builtin', threadId, busy: true, activity: 'working',
  });

  it('cannot stop another chat after a switch', async () => {
    const tasks = [activeTask('t1', 12), activeTask('t2', 13, screen)];
    bot = running('t1', tasks);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(header()).toBe(climbed.text);
    bot = running('t2', tasks);
    await settleAll(2100);
    expect(header()).toBe(screen.text);
    const stop = document.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]');
    act(() => stop?.click());
    await settleAll(1);
    expect(interrupt).not.toHaveBeenCalled();
    expect(stop).toBeNull();
  });

  it('cannot stop a queued replacement between polls or carry a refusal into it', async () => {
    bot = running('t1', [activeTask('t1', 12)]);
    mount(h(BrowserPopout, { botId: 'b1' }));
    await settleAll(1500);
    expect(header()).toBe(climbed.text);
    const stop = document.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]');
    bot = running('t1', [activeTask('t1', 13, screen)]);
    act(() => stop?.click());
    await settleAll(2100);
    expect(header()).toBe(screen.text);
    expect.soft(interrupt).not.toHaveBeenCalled();
    expect.soft(document.querySelector('[role="alert"]')).toBeNull();
    expect(stop).toBeNull();
  });
});

it('pop-out store ignores even a mounted chat Stop', async () => {
  bot = { ...base, busy: true, activity: 'working', tasks: [activeTask('t1', 12)] };
  function ChatStop() {
    const { state } = useStore();
    return h('div', null, h(StopTurn, { bot: state.bots[0], noHeader: true }), state.error);
  }
  const { container } = mount(h(BrowserStoreProvider, { botId: 'b1', children: h(ChatStop) }));
  await settleAll(1);
  const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]');
  expect(stop).toBeTruthy();
  act(() => stop!.click());
  await settleAll(1);
  expect(interrupt).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(ENGINE_STOP_UNCONFIRMED_SENTENCE);
});

it.each(["builtin", "extension"])("pop-out Stop targets only the mounted turn through a chat switch (%s)", async mode => {
  const view = mode === "builtin" ? ownBrowserBot : extensionBot;
  const mounted = { threadId: 't1', title: 'First', createdAt: 1, busy: true, turnStartedAt: 10, browserMounted: true };
  const sibling = { threadId: 't2', title: 'Second', createdAt: 2, busy: true, turnStartedAt: 20 };
  const posts: unknown[] = [];
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== "/api/bots/b1/interrupt") return original(url, init);
    posts.push([init?.method, JSON.parse(String(init?.body))]);
    return new Response(JSON.stringify({ error: "Still working", code: "provider_stop_unconfirmed" }), { status: 409 });
  });
  const button = () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]');
  bot = { ...view([mounted, sibling]), busy: true };
  mount(h(BrowserPopout, { botId: "b1" }));
  await settleAll(500);
  bot = { ...bot, threadId: sibling.threadId };
  await settleAll(2200);
  expect(button()).toBeTruthy();
  await act(async () => button()!.click());
  await settleAll(100);
  expect(posts).toEqual([["POST", { threadId: "t1", queueIds: [], turnStartedAt: 10 }]]);
  expect(document.body.textContent).toContain("Still working");
  const old = button();
  bot = { ...bot, tasks: [{ ...mounted, turnStartedAt: 30 }, sibling] };
  await settleAll(2200);
  expect(button()).not.toBe(old);
  expect(document.body.textContent).not.toContain("Still working");
  old?.click();
  expect(posts).toHaveLength(1);
  await act(async () => button()!.click());
  expect(posts.at(-1)).toEqual(["POST", { threadId: "t1", queueIds: [], turnStartedAt: 30 }]);
  for (const tasks of [[sibling], [{ ...mounted, turnStartedAt: undefined }], [mounted, { ...sibling, browserMounted: true }]]) {
    bot = { ...bot, tasks };
    await settleAll(2200);
    expect(button()).toBeNull();
  }
});
