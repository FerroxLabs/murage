// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H45 (CHATS-FINDABILITY-DESIGN 3.1, slice 3 item 8): the Mod+K palette leads to All chats. An empty palette starts with a
// fixed "All chats" row; a typed query ends with "See all results for <query>", which opens All chats with the query
// carried over. Driven through the real palette host, the real reducer and the real All chats page.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { CommandPaletteHost } from './CommandPaletteHost';
import { OPEN_PALETTE_EVENT } from '../lib/app-events';
import { shellNav } from './shell/shell-nav';
import { GroupTaskPicker, TaskPicker } from './TaskPicker';
import { Sidebar } from './Sidebar';
import { WhatsNewHost } from './WhatsNewHost';
import type { AppState } from '../state/store';

const fixture = vi.hoisted(() => ({ state: undefined as unknown as AppState, dispatch: vi.fn(), api: vi.fn() }));
vi.mock('../state/store', async (actual) => ({
  ...(await actual<typeof import('../state/store')>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock('../lib/use-surface', async (actual) => ({ ...(await actual<typeof import('../lib/use-surface')>()), useDesktopSurface: () => false }));
vi.mock('../lib/updater', () => ({ useUpdaterState: () => ({ status: 'idle', version: 'fixture' }) }));
// The installed version is the fixture: the 1.0.15 What's New page carries the All chats tile.
vi.mock('../lib/whats-new', async (actual) => {
  const real = await actual<typeof import('../lib/whats-new')>();
  return { ...real, whatsNewTarget: () => real.whatsNewTarget('1.0.15') };
});
const { initialState, reducer } = await vi.importActual<typeof import('../state/store')>('../state/store');
// SAFETY: the palette reads id, name, title and hidden of a bot.
const bots = [{ id: 'ember', name: 'Ember', threadId: 'ember-main', tasks: [] }] as unknown as AppState['bots'];
const office = { id: 'office', name: 'Office', threadId: 'office-main', memberIds: [], tasks: [] } as unknown as AppState['groups'][number];
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); vi.clearAllMocks(); document.body.replaceChildren(); });

async function openPalette(query: string) {
  fixture.state = { ...initialState, bots };
  fixture.api.mockResolvedValue({ hits: [] });
  mount(h(CommandPaletteHost));
  act(() => { window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT, { detail: { query } })); });
  await act(async () => { await import('./CommandPalette'); }); await settle();
  return document.querySelector<HTMLInputElement>('[aria-label="Command palette"] input')!;
}
const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Command palette"] button'));
const opened = () => fixture.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === 'showAllChats');

describe('H45 palette leads to All chats', () => {
  it('an empty palette starts with All chats; Enter opens it unfiltered and with no query', async () => {
    const input = await openPalette('');
    expect(rows()[0]?.textContent).toBe('All chats');
    act(() => { press('Enter', input); }); await settle();
    expect(opened()).toEqual([{ type: 'showAllChats' }]);
    const state = reducer(fixture.state, opened()[0]);
    expect(state.activeView).toBe('all-chats');
    expect(state.allChatsScope).toBeUndefined();
  });

  it('a typed query keeps Enter on the best match and ends with See all results, which carries the query into All chats', async () => {
    const input = await openPalette('austin lease');
    expect(rows()[0]?.textContent).not.toBe('All chats');
    const footer = rows().at(-1);
    expect(footer?.textContent).toBe('See all results for “austin lease”');
    act(() => { footer!.click(); }); await settle();
    expect(opened()).toEqual([{ type: 'showAllChats', query: 'austin lease' }]);
    expect(document.querySelector('[aria-label="Command palette"]')).toBeNull();
    // The real reducer and the real page: the search box opens holding the query.
    cleanup(); await settle();
    fixture.state = reducer({ ...initialState, bots }, opened()[0]);
    expect(fixture.state.activeView).toBe('all-chats');
    const { AllChatsPage } = await import('./AllChatsPage');
    mount(h(AllChatsPage)); await settle();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Search all chats"]')?.value).toBe('austin lease');
    // The list asks the server for the carried query once its 250 ms debounce has passed.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); }); await settle();
    expect(fixture.api.mock.calls.some(([url]) => String(url).startsWith('/api/chats?') && String(url).includes('q=austin'))).toBe(true);
    void input;
  });

  it('a second See all results while All chats is open replaces the query on the open page', async () => {
    fixture.state = reducer({ ...initialState, bots }, { type: 'showAllChats', query: 'austin lease' } as never);
    fixture.api.mockResolvedValue({ hits: [] });
    const { AllChatsPage } = await import('./AllChatsPage');
    const page = mount(h(AllChatsPage)); await settle();
    const search = () => document.querySelector<HTMLInputElement>('input[aria-label="Search all chats"]')!;
    fixture.state = reducer(fixture.state, { type: 'showAllChats', query: 'office move' } as never);
    page.rerender(h(AllChatsPage)); await settle();
    expect(search().value).toBe('office move');
  });

  // Non-regression guard (green on base by construction: base has no lead row). Proven by mutant M7.
  it('with a typed query, Enter still opens the best-matching bot', async () => {
    const input = await openPalette('ember');
    act(() => { press('Enter', input); }); await settle();
    expect(fixture.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === 'select' || action.type === 'showAllChats')).toEqual([{ type: 'select', id: 'ember' }]);
  });

  // Base cannot carry a palette query, so it cannot leave one stale (green on base by construction). Proven by mutant M8.
  it('the palette All chats row clears a search the open page was carrying', async () => {
    fixture.state = reducer({ ...initialState, bots }, { type: 'showAllChats', query: 'austin lease' } as never);
    fixture.api.mockResolvedValue({ hits: [] });
    const { AllChatsPage } = await import('./AllChatsPage');
    const page = mount(h(AllChatsPage)); await settle();
    fixture.state = reducer(fixture.state, { type: 'showAllChats' });
    page.rerender(h(AllChatsPage)); await settle();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Search all chats"]')!.value).toBe('');
  });

  // A new navigation into the open All chats page is a fresh view: filters set by hand on the old view go, and only the
  // new scope's bot or channel stays. Rows = every way a showAllChats reaches an already-open page (SITES.md), each
  // driven through its own control: the palette (footer click / Enter on the All chats row), TaskPicker's Expand in the
  // bot and channel chat lists, the Sidebar rail's Chats door, the What's New All chats tile and the shell nav. The
  // action that control dispatched then goes through the real reducer into the mounted page.
  // The two plain-All-chats-onto-a-bot/channel-page rows are green on base by construction (base's botId/groupId-keyed
  // effect already reset them); mutant M13 proves them. The door and tile rows land on a query-scoped page, RED on base.
  const click = async (selector: string) => {
    const target = document.querySelector<HTMLElement>(selector);
    expect(target, selector).not.toBeNull();
    act(() => { target!.click(); }); await settle();
  };
  const tile = async (title: string) => {
    for (let page = 0; page < 8; page++) {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes(title));
      if (button) { act(() => { button.click(); }); await settle(); return; }
      const next = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === 'Next');
      expect(next, `What's New tile "${title}"`).toBeDefined();
      act(() => { next!.click(); }); await settle();
    }
  };
  type Via = { palette: string } | { shell: true } | { open: () => Promise<void> };
  async function navigate(via: Via) {
    if ('shell' in via) { const sent: object[] = []; shellNav(action => sent.push(action)).openChats(); return sent[0]; }
    fixture.state = { ...initialState, bots, groups: [office] };
    fixture.api.mockResolvedValue({ hits: [] });
    if ('open' in via) await via.open();
    else {
      const input = await openPalette(via.palette);
      act(() => { if (via.palette) rows().at(-1)!.click(); else press('Enter', input); }); await settle();
    }
    const action = opened().at(-1);
    cleanup(); await settle(); fixture.dispatch.mockClear(); document.body.replaceChildren();
    return action;
  }
  const expand = (picker: ReturnType<typeof h>) => async () => {
    mount(picker); await settle();
    await click('button[aria-label="Chat list"]');
    await click('button[aria-label="Expand to All chats"]');
  };
  it.each([
    { site: 'palette See all results onto an unscoped page', first: { type: 'showAllChats' }, chip: 'Pinned', gone: ['pinned=1'], keeps: 'q=office', via: { palette: 'office move' } },
    { site: 'TaskPicker Expand in the bot chat list onto a bot-scoped page', first: { type: 'showAllChats', botId: 'ember' }, chip: 'Unread', gone: ['unread=1'], keeps: 'bot=ember', via: { open: expand(h(TaskPicker, { bot: bots[0] })) } },
    { site: 'GroupTaskPicker Expand in the channel chat list onto a channel-scoped page', first: { type: 'showAllChats', groupId: 'office' }, chip: 'Archived', gone: ['archived=1'], keeps: 'group=office', via: { open: expand(h(GroupTaskPicker, { group: office })) } },
    { site: 'a second palette See all results onto a query-scoped page', first: { type: 'showAllChats', query: 'austin lease' }, chip: 'Pinned', gone: ['pinned=1'], keeps: 'q=office', via: { palette: 'office move' } },
    { site: 'palette All chats row onto a bot-scoped page', first: { type: 'showAllChats', botId: 'ember' }, chip: 'Pinned', gone: ['pinned=1', 'bot=ember'], keeps: 'limit=', via: { palette: '' } },
    { site: 'shell nav All chats onto a channel-scoped page', first: { type: 'showAllChats', groupId: 'office' }, chip: 'Unread', gone: ['unread=1', 'group=office'], keeps: 'limit=', via: { shell: true } },
    { site: 'Sidebar rail Chats door onto a query-scoped page', first: { type: 'showAllChats', query: 'austin lease' }, chip: 'Unread', gone: ['unread=1', 'q=austin'], keeps: 'limit=', via: { open: async () => { mount(h(Sidebar, { open: true, onClose: vi.fn() })); await settle(); await click('[data-rail-doors] button[data-door="chats"]'); } } },
    { site: "What's New All chats tile onto a query-scoped page", first: { type: 'showAllChats', query: 'austin lease' }, chip: 'Archived', gone: ['archived=1', 'q=austin'], keeps: 'limit=', via: { open: async () => { mount(h(WhatsNewHost, { whatsNew: { open: true, close: vi.fn() }, onNavigate: vi.fn() })); await settle(); await act(async () => { await import('./WhatsNewDialog'); }); await settle(); await tile('All chats, easier to get around'); } } },
  ] as Array<{ site: string; first: object; chip: string; gone: string[]; keeps: string; via: Via }>)('$site drops the filters set by hand', async ({ first, chip, gone, keeps, via }) => {
    const next = await navigate(via);
    expect(next).toMatchObject({ type: 'showAllChats' });
    fixture.state = reducer({ ...initialState, bots }, first as never);
    fixture.api.mockResolvedValue({ hits: [] });
    const { AllChatsPage } = await import('./AllChatsPage');
    const page = mount(h(AllChatsPage)); await settle();
    const button = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find(b => b.textContent === chip)!;
    act(() => { button().click(); }); await settle();
    expect(button().getAttribute('aria-pressed')).toBe('true');
    fixture.state = reducer(fixture.state, next as never);
    page.rerender(h(AllChatsPage)); await settle();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); }); await settle();
    const last = fixture.api.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith('/api/chats?')).at(-1) ?? '';
    expect(last).toContain(keeps);
    for (const param of gone) expect(last).not.toContain(param);
  });
});

describe('Chats search recovery', () => {
  async function emptySearch(withChief = true) {
    const { chatsGenHello } = await import('../lib/chats-gen');
    const { AllChatsPage } = await import('./AllChatsPage');
    const gen = { epoch: 'search', rev: 1 };
    chatsGenHello(gen);
    const chief = { ...bots[0]!, id: 'lead', name: 'Sable', threadId: 'private', chiefOfStaff: true, chiefScope: 'workspace' as const, hidden: !withChief };
    fixture.state = reducer({ ...initialState, bots: [...bots, chief] }, { type: 'showAllChats', query: 'supplier price list' });
    fixture.api.mockResolvedValue({ gen, chats: [], total: 0, next: null, hits: [] });
    mount(h(AllChatsPage));
    const scope = document.querySelector<HTMLSelectElement>('[aria-label="Bot"]')!;
    act(() => { scope.value = 'ember'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    expect(scope.value).toBe('ember');
    expect(document.querySelector<HTMLInputElement>('[aria-label="Search all chats"]')?.value).toBe('supplier price list');
    return (name: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name);
  }

  it('only sends the search words to the workspace chief on an explicit press', async () => {
    const button = await emptySearch();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    const ask = button('Ask Sable to find it');
    expect(ask).toBeDefined();
    act(() => ask!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'select', id: 'lead' }));
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'send', botId: 'lead', threadId: 'private', noSteer: true,
      text: 'Find the chat about “supplier price list”.',
    }));
  });

  it('clears both the search and its scope without sending to a substitute bot', async () => {
    const button = await emptySearch(false);
    expect(document.body.textContent).not.toMatch(/Ask (Sable|Ember) to find it/);
    const clear = button('Clear filters');
    expect(clear).toBeDefined();
    act(() => clear!.click());
    expect(document.querySelector<HTMLInputElement>('[aria-label="Search all chats"]')?.value).toBe('');
    expect(document.querySelector<HTMLSelectElement>('[aria-label="Bot"]')?.value).toBe('');
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it('searches all chats with the words intact and no bot filter', async () => {
    const button = await emptySearch();
    const all = button('Search all chats');
    expect(all).toBeDefined();
    act(() => all!.click());
    expect(document.querySelector<HTMLInputElement>('[aria-label="Search all chats"]')?.value).toBe('supplier price list');
    expect(document.querySelector<HTMLSelectElement>('[aria-label="Bot"]')?.value).toBe('');
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});

it('Escape leaves a search like Back, only after the top menu closes', async () => {
  const { AllChatsPage } = await import('./AllChatsPage');
  fixture.state = reducer({ ...initialState, bots }, { type: 'showAllChats', query: 'plans' });
  const close = vi.fn();
  mount(h<{ onClose: () => void }>(AllChatsPage, { onClose: close }));
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  document.body.append(menu);
  press('Escape');
  expect(close).not.toHaveBeenCalled();
  menu.remove();
  press('Escape');
  expect(close).toHaveBeenCalled();
});

it('palette announces the option that Enter will open after an arrow key', async () => {
  const input = await openPalette('');
  press('ArrowDown', input);
  const active = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
  expect(active?.getAttribute('aria-selected')).toBe('true');
  expect(active?.textContent).toContain('Ember');
  press('Enter', input);
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'select', id: 'ember' });
});
