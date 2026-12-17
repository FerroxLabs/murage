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
import { BrowserPopout } from './BrowserPopout';
import { climbRouteLine } from '../../server/browser-ladder';
import { midturnRouteLine } from '../../server/computer-handover';

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());

const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }));
let bot: Record<string, unknown>;
let fetched: string[] = [];
const settleAll = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const header = () => document.querySelector('[data-route-line]')?.textContent ?? null;
// MAIN-RULING :32647 removed the step-down and its producer; a task record 1.0.25 stored before the upgrade still carries this line.
const steppedDown = { state: 'stepped-down', rung: 1, code: 'host_offline', button: 'reconnect-browser', text: "Used Dax's browser: your browser isn't answering, so Dax isn't signed in as you." };
const climbed = climbRouteLine('challenge', 'shop.example');
// A task saved before 1.0.26 can still carry the old screen line.
const screen = { state: 'screen', rung: 3, code: 'builtin_check_failed', text: "Switching to the computer: the browser is not available this turn, so I'll use the screen instead." };

beforeEach(() => {
  vi.useFakeTimers();
  fetched = [];
  document.title = '';
  vi.stubGlobal('fetch', ((input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    if (url.startsWith('/api/bots/b1?messages=0')) return json({ bot });
    if (url.startsWith('/api/config')) return json({ surface: 'desktop', composio: {} });
    if (url.startsWith('/api/browser-choice/setup-list')) return json({ bots: [] });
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
  it('DOM (arb-rung3a B3, q1025-rung3): the mid-turn screen line with no words yet (COPY-PENDING-SEAN) renders no header', async () => {
    bot = ownBrowserBot([{ threadId: 't1', title: 'a', createdAt: 1, routeLine: midturnRouteLine(undefined) }]);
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
