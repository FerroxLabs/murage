// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.28 design lock, the left sidebar on the real component: three layouts and the kept choice, the Chief's card (three
// lines, each opening what it says), one source for the count, "you are here", and no extra work per message.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, useSyncExternalStore } from 'react';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { Sidebar } from './Sidebar';
import { NewRoomPanel } from './NewRoomPanel';
import { takeDictationRequest } from '../lib/composer-focus';
import { initialState, reducer, type Action, type AppState } from '../state/store';
import { AUTO_RAIL_QUERY, SIDEBAR_COLLAPSED_SECTIONS_KEY, SIDEBAR_DENSITY_KEY, resetSidebarDensityState } from '../lib/sidebar-preferences';
import { userSectionId } from '../lib/sidebar-layout';

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>, listeners: new Set<() => void>(), api: vi.fn(async () => ({})), dispatch: vi.fn(),
  faces: [] as string[], desktop: undefined as boolean | undefined, dictates: false,
}));
vi.mock('../lib/use-surface', async original => {
  const real = await original<typeof import('../lib/use-surface')>();
  return { ...real, useDesktopSurface: () => fixture.desktop ?? real.useDesktopSurface() };
});
vi.mock('./DesktopCapabilities', async original => {
  const real = await original<typeof import('./DesktopCapabilities')>();
  return { ...real, useDesktopCapabilities: () => {
    const desk = real.useDesktopCapabilities();
    return fixture.dictates ? { ...desk, capabilities: { ...desk.capabilities, dictation: { available: true, engine: 'apple-speech' as const, onDevice: true } } } : desk;
  } };
});
vi.mock('../lib/updater', () => ({ useUpdaterState: () => ({ status: 'idle', version: 'fixture' }) }));
vi.mock('./Avatar', async original => {
  const real = await original<typeof import('./Avatar')>();
  return { ...real, BotAvatar: (props: Parameters<typeof real.BotAvatar>[0]) => { fixture.faces.push((props.bot as unknown as { id: string }).id); return h('i'); } };
});
vi.mock('../state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: useSyncExternalStore(cb => { fixture.listeners.add(cb); return () => fixture.listeners.delete(cb); }, () => fixture.state), dispatch: fixture.dispatch }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }), useStoreActions: () => ({ dispatch: fixture.dispatch }), api: fixture.api,
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
type B = Record<string, unknown>;
const bot = (id: string, name: string, more: B = {}): B => ({ id, name, threadId: `t-${id}`, tasks: [], messages: [], createdAt: 1, ...more });
const CHIEF = bot('sable', 'Sable', { chiefOfStaff: true, chiefScope: 'workspace' });
beforeEach(() => {
  fixture.state = { ...initialState, connected: true, hydrated: true, activeView: 'today', bots: [CHIEF, bot('moss', 'Moss'), bot('wren', 'Wren'), bot('s1', 'Pike', { section: 'Sales' }), bot('d1', 'Reed', { section: 'Desk' })] };
  fixture.dispatch.mockReset(); fixture.faces.length = 0; fixture.dictates = false; fixture.listeners.clear();
  fixture.api.mockReset().mockResolvedValue({ bots: [], groups: [], playbooks: [], routines: [], skills: [], templates: [] });
});
afterEach(async () => { fixture.desktop = undefined; cleanup(); await settle(); document.body.replaceChildren(); localStorage.clear(); });

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
async function open(density?: string, props: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  if (density) localStorage.setItem(SIDEBAR_DENSITY_KEY, density);
  resetSidebarDensityState();
  mount(h(Sidebar, { open: true, onClose: vi.fn(), ...props })); await settle();
}
const update = (next: Partial<typeof fixture.state>) => act(() => { fixture.state = { ...fixture.state, ...next }; fixture.listeners.forEach(listener => listener()); });
const click = async (el: HTMLElement | null) => { expect(el).not.toBeNull(); await act(async () => { el!.click(); }); await settle(); };
const sent = (type: string) => fixture.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === type);
const line = () => $('.sb-chief .sb-line')!;

describe('three layouts', () => {
  it.each([['compact', 'w-[280px]', true], ['comfortable', 'w-[320px]', true], ['names', 'w-[280px]', false], ['icons', 'w-[72px]', false]] as const)(
    'a saved "%s" opens as it was saved (%s)', async (saved, width, second) => {
      await open(saved);
      expect(document.body.innerHTML).toContain(width);
      expect(Boolean($('[data-sidebar-bot-row="moss"] .sb-row__body:not(.hidden) .sb-row__line'))).toBe(second);
      expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe(saved);
    });

  it('View offers the three, marks the current one, and remembers the choice in the setting of today', async () => {
    await open('compact');
    await click($('[data-sidebar-view]'));
    await vi.waitFor(() => expect(document.querySelectorAll('#sidebar-list-menu [role^="menuitem"]')).toHaveLength(3));
    const rows = [...document.querySelectorAll<HTMLElement>('#sidebar-list-menu [role^="menuitem"]')];
    expect(rows.map(row => row.textContent)).toEqual([expect.stringMatching(/^Names/), expect.stringMatching(/^Names and last message/), expect.stringMatching(/^Pictures only/)]);
    expect(rows.map(row => row.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    await click(rows[0]!);
    expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe('names');
    expect($('[data-sidebar-bot-row="moss"] .sb-row__line')).toBeNull();
  });

  it('Escape closes View and puts the focus back on its button', async () => {
    await open('compact');
    $('[data-sidebar-view]')!.focus();
    await click($('[data-sidebar-view]'));
    await vi.waitFor(() => expect($('#sidebar-list-menu')).not.toBeNull());
    press('Escape'); await settle();
    expect($('#sidebar-list-menu')).toBeNull();
    expect(document.activeElement).toBe($('[data-sidebar-view]'));
  });

  it('Pictures only keeps every other bot one press away, and says how many wait there', async () => {
    fixture.state = { ...fixture.state, bots: (fixture.state.bots as B[]).map(b => b.id === 's1' ? { ...b, activity: 'waiting-on-you' } : b) };
    await open('icons');
    expect($('[data-sidebar-bot-row="moss"]')).not.toBeNull();
    expect($('[data-sidebar-bot-row="s1"]')).toBeNull();
    const groups = $('[data-sidebar-groups]')!;
    expect(groups.querySelector('.sb-num')?.textContent).toBe('1');
    expect(groups.getAttribute('aria-label')).toContain('1 waiting for you');
    await click(groups);
    await vi.waitFor(() => expect($('#sidebar-list-menu')?.textContent).toContain('Pike'));
    expect($('#sidebar-list-menu')!.textContent).toContain('Reed');
    await click([...document.querySelectorAll<HTMLElement>('#sidebar-list-menu [role^="menuitem"]')].find(row => row.textContent!.includes('Pike'))!);
    expect(JSON.stringify(fixture.dispatch.mock.calls)).toContain('"s1"');
  });
});

describe("the Chief's card opens what it says", () => {
  it('something waits: the number of the Needs you badge, and it opens Needs you', async () => {
    fixture.state = { ...fixture.state, bots: [{ ...CHIEF, busy: true }, bot('moss', 'Moss')] };
    await open('compact', { needs: { count: 6, stale: false } });
    expect(line().dataset.line).toBe('need');
    expect(line().textContent).toBe('1 bot working · 6 need you');
    expect($('[data-needs-you-count]')!.textContent).toBe('6');
    await click(line().querySelector('button'));
    expect(sent('showNeedsYou')).toHaveLength(1);
    expect(sent('select')).toHaveLength(0);
  });

  it('drops live work on disconnect while keeping the warning and folded questions', async () => {
    fixture.state = { ...fixture.state, bots: [
      { ...CHIEF, busy: true, tasks: [{ threadId: 'running', title: 'Review', busy: true, turnStartedAt: 5 }] },
      bot('moss', 'Moss', { section: 'Sales', busy: true }),
      bot('fern', 'Fern', { section: 'Sales', activity: 'waiting-on-you' }),
    ] };
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([userSectionId('Sales')]));
    await open('compact', { needs: { count: 2, stale: true } });
    expect(line().querySelector('[data-chief="stop"]')).toBeTruthy();
    update({ connected: false });
    expect.soft(line().querySelector('[data-chief="stop"]')).toBeNull();
    expect.soft(line().textContent).toBe('2 ? need you');
    expect($('[data-section="Sales"]')!.textContent).toContain('1 waiting for you');
    expect($('[data-section="Sales"]')!.textContent).not.toContain('working');
  });

  it('nothing waits and it works: what it does, Stop beside it, and Stop stops that conversation only', async () => {
    fixture.state = { ...fixture.state, bots: [{ ...CHIEF, tasks: [{ threadId: 't-9', title: 'Weekly report', busy: true, turnStartedAt: 5 }] }, bot('moss', 'Moss')] };
    await open('compact', { needs: { count: 0, stale: false } });
    expect(line().dataset.line).toBe('work');
    const [what, stop] = [...line().querySelectorAll('button')];
    expect(what!.textContent).toBe('1 bot working · Weekly report');
    expect(what!.contains(stop!)).toBe(false);
    await click(stop!);
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toContainEqual({ type: 'interrupt', botId: 'sable', threadId: 't-9', turnStartedAt: 5, queueIds: [] });
    fixture.dispatch.mockClear();
    await click(what!);
    // Another of its conversations: the bot is switched to it on the server, as from Needs you.
    expect(JSON.stringify(fixture.api.mock.calls)).toContain('t-9');
    expect(sent('interrupt')).toHaveLength(0);
  });

  it('nothing waits, nothing runs: its next routine, never another bot’s and never one switched off', async () => {
    const soon = Date.now() + 3_600_000;
    const routine = (id: string, more: B) => ({ id, name: id, botId: 'sable', enabled: true, nextRunAt: soon, ...more });
    fixture.state = { ...fixture.state, routines: [routine('Later', { nextRunAt: soon + 9e6 }), routine('Evening note', {}), routine('Off', { nextRunAt: soon - 9e5, enabled: false }), routine('Other', { nextRunAt: soon - 9e5, botId: 'moss' })] };
    await open('compact', { needs: { count: 0, stale: false } });
    expect(line().dataset.line).toBe('idle');
    expect(line().textContent).toContain('Evening note');
    expect(line().querySelectorAll('button')).toHaveLength(1);
  });

  it('a count nobody knows shows no number anywhere', async () => {
    await open('compact', { needs: { count: undefined, stale: false } });
    expect(line().dataset.line).toBe('idle');
    expect(document.body.textContent).not.toMatch(/need you\b/);
  });

  it('is there once, in the layouts with words and as a picture, with its menu on right-click', async () => {
    for (const density of ['compact', 'icons']) {
      await open(density, { needs: { count: 2, stale: false } });
      expect(document.querySelectorAll('[data-sidebar-bot-row="sable"]')).toHaveLength(1);
      act(() => { $('[data-sidebar-bot-row="sable"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      expect($('[role="menu"]')).not.toBeNull();
      cleanup(); await settle(); document.body.replaceChildren();
    }
  });
});

describe('what waits is told where it stands', () => {
  // A team's project, as the server tells it: the same read, and the same number, as the project's own row.
  const teamProject = (id: string, needsYou: number) => {
    fixture.api.mockImplementation((async (path: string) => path.includes(id) ? { settings: {}, strip: { line: '', needsYou, usage: {} } } : {}) as never);
    fixture.state = {
      ...fixture.state, config: { features: { projectsLead: true, roomsQueue: true } },
      groups: [{ id, name: 'Spring launch', memberIds: ['s1'], messages: [], threadId: `t-${id}`, createdAt: 1, section: 'Sales', channelProject: { goal: 'Launch' } }],
    };
  };

  it('Pictures only: a team project that needs the person is counted and marked on Groups', async () => {
    teamProject('launch-a', 2);
    await open('icons');
    await vi.waitFor(() => expect($('[data-sidebar-groups] .sb-num')?.textContent).toBe('2'));
    expect($('[data-sidebar-groups]')!.getAttribute('aria-label')).toContain('2 waiting for you');
    await click($('[data-sidebar-groups]'));
    await vi.waitFor(() => expect($('#sidebar-list-menu')).not.toBeNull());
    const row = [...document.querySelectorAll<HTMLElement>('#sidebar-list-menu [role^="menuitem"]')].find(el => el.textContent!.includes('Spring launch'))!;
    expect(row.textContent).toContain('2 waiting for you');
  });

  it('a folded team says so too', async () => {
    teamProject('launch-b', 2);
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([userSectionId('Sales')]));
    await open('compact');
    await vi.waitFor(() => expect($('[data-section="Sales"]')!.textContent).toContain('2 waiting for you'));
  });

  it('Pictures only names the team lead in both the tooltip and the button', async () => {
    fixture.state = { ...fixture.state, bots: [CHIEF, bot('fern', 'Fern', { chiefOfStaff: true, section: 'Studio', unread: true })] };
    await open('icons');
    expect($('[data-sidebar-bot-row="fern"]')!.dataset.tip).toBe('Fern · Team lead · unread');
    expect($('[data-sidebar-select="fern"]')!.getAttribute('aria-label')).toBe('Fern · Team lead · Unread');
  });

  it('Pictures only: a press on the Chief opens what its name says', async () => {
    await open('icons', { needs: { count: 6, stale: false } });
    expect($('[data-sidebar-select="sable"]')!.getAttribute('aria-label')).toBe('Sable · Chief of Staff: 6 need you');
    expect($('.sb-chief')!.dataset.tip).toBe('Sable · Chief of Staff: 6 need you');
    await click($('[data-sidebar-select="sable"]'));
    expect(sent('showNeedsYou')).toHaveLength(1);
    expect(sent('select')).toHaveLength(0);
    cleanup(); await settle(); document.body.replaceChildren(); fixture.dispatch.mockClear();
    await open('icons', { needs: { count: 0, stale: false } });
    expect($('[data-sidebar-select="sable"]')!.getAttribute('aria-label')).not.toContain('need');
    expect($('.sb-chief')!.dataset.tip).toBe('Sable · Chief of Staff');
    expect($('.sb-chief')!.getAttribute('aria-label')).toBe('Sable · Chief of Staff');
    await click($('[data-sidebar-select="sable"]'));
    expect(sent('showNeedsYou')).toHaveLength(0);
    expect(JSON.stringify(fixture.dispatch.mock.calls)).toContain('"sable"');
  });

  it.each([undefined, 0])('the count is %s and the Chief itself waits: its line says so and opens the conversation that waits', async (count) => {
    const waits = { ...CHIEF, activity: 'waiting-on-you', tasks: [{ threadId: 't-sable', title: 'Chat' }, { threadId: 't-7', title: 'Supplier order', activity: 'waiting-on-you' }] };
    const routines = [{ id: 'r', name: 'Evening note', botId: 'sable', enabled: true, nextRunAt: Date.now() + 3_600_000 }];
    fixture.state = { ...fixture.state, bots: [waits, bot('moss', 'Moss')], routines };
    await open('compact', { needs: { count, stale: false } });
    expect(line().dataset.line).toBe('need');
    expect(line().textContent).toBe('Needs you');
    await click(line().querySelector('button'));
    expect(JSON.stringify(fixture.api.mock.calls)).toContain('t-7');
    cleanup(); await settle(); document.body.replaceChildren(); fixture.api.mockClear();
    await open('icons', { needs: { count, stale: false } });
    expect($('.sb-chief [data-chief-waits]')?.textContent).toBe('1');
    await click($('[data-sidebar-select="sable"]'));
    expect(JSON.stringify(fixture.api.mock.calls)).toContain('t-7');
  });

  const behind = (more: B = {}) => bot('moss', 'Moss', { unread: true, tasks: [{ threadId: 't-moss', title: 'Chat' }, { threadId: 't-8', title: 'Inbox sweep', busy: true, activity: 'working' }], ...more });
  it.each(['compact', 'names', 'icons'])('%s: work in another conversation shows its ring and leaves what is new to be seen', async (density) => {
    fixture.state = { ...fixture.state, bots: [CHIEF, behind()] };
    await open(density);
    const row = $('[data-sidebar-bot-row="moss"]')!;
    expect(row.querySelector('[data-sidebar-mark="working"]')).not.toBeNull();
    expect(row.querySelector('[data-sidebar-mark="unread"]')).not.toBeNull();
    expect(row.querySelector('.sb-row__name')!.className).toContain('font-bold');
    expect($('[data-sidebar-select="moss"]')!.getAttribute('aria-label')).toMatch(/Working, Unread/);
  });

  it('a folded team and Groups count work in another conversation', async () => {
    fixture.state = { ...fixture.state, bots: [CHIEF, bot('wren', 'Wren'), behind({ section: 'Sales' })] };
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([userSectionId('Sales')]));
    await open('compact');
    expect($('[data-section="Sales"]')!.textContent).toContain('1 unread, 1 working');
    cleanup(); await settle(); document.body.replaceChildren();
    await open('icons');
    await click($('[data-sidebar-groups]'));
    await vi.waitFor(() => expect($('#sidebar-list-menu')?.textContent).toContain('Working, Unread'));
  });
});

describe("Pictures only: a team member's own menu, from its row under Groups", () => {
  const room = { id: 'plan', name: 'Launch plan', threadId: 't-plan', memberIds: ['s1'], messages: [], section: 'Sales', createdAt: 1 };
  const row = async (name: string) => {
    fixture.state = { ...fixture.state, groups: [room] };
    await open('icons');
    await click($('[data-sidebar-groups]'));
    await vi.waitFor(() => expect($('#sidebar-list-menu')?.textContent).toContain(name));
    return [...document.querySelectorAll<HTMLElement>('#sidebar-list-menu .lk-menu-row')].find(item => item.textContent!.includes(name))!;
  };
  const ways: [string, (item: HTMLElement) => void][] = [
    ['its button', item => [...document.querySelectorAll<HTMLElement>('#sidebar-list-menu button')].find(b => b.getAttribute('aria-label') === `More actions for ${item.textContent}`)?.click()],
    ['a right-click', item => { item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); }],
    ['Shift+F10', item => { item.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })); }],
  ];
  it.each(ways)('a bot, by %s; Escape gives the focus back to Groups', async (_, way) => {
    const item = await row('Pike');
    await act(async () => { way(item); }); await settle();
    await vi.waitFor(() => expect($('[data-bot-menu]')?.getAttribute('aria-label')).toBe('Actions for Pike'));
    expect($('#sidebar-list-menu')).toBeNull();
    expect($('[data-bot-menu]')!.contains(document.activeElement)).toBe(true);
    press('Escape'); await settle();
    expect($('[data-bot-menu]')).toBeNull();
    expect(document.activeElement).toBe($('[data-sidebar-groups]'));
  });
  it('a channel too', async () => {
    const item = await row('Launch plan');
    await act(async () => { ways[0]![1](item); }); await settle();
    await vi.waitFor(() => expect($('[data-room-menu]')?.textContent).toContain('Copy conversation ID'));
  });
});

describe('the kept layout', () => {
  const choose = async (index: number) => {
    await click($('[data-sidebar-view]'));
    await vi.waitFor(() => expect(document.querySelectorAll('#sidebar-list-menu [role^="menuitem"]')).toHaveLength(3));
    await click(document.querySelectorAll<HTMLElement>('#sidebar-list-menu [role^="menuitem"]')[index]!);
  };
  it('whoever had the wide list gets it back under Names and last message, also after a restart', async () => {
    await open('comfortable');
    await choose(0);
    expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe('names');
    cleanup(); await settle(); document.body.replaceChildren();
    await open();
    await choose(1);
    expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe('comfortable');
    expect(document.body.innerHTML).toContain('w-[320px]');
    // And out of Pictures only, opened in it.
    await choose(2);
    cleanup(); await settle(); document.body.replaceChildren();
    await open();
    await click($('[aria-label="Expand sidebar"]'));
    expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe('comfortable');
  });

  it('nobody else is moved to the wide list', async () => {
    await open('compact');
    await choose(0); await choose(1);
    expect(localStorage.getItem(SIDEBAR_DENSITY_KEY)).toBe('compact');
  });

  it('choosing Pictures only leaves the focus on the button that brings the words back', async () => {
    await open('compact');
    $('[data-sidebar-view]')!.focus();
    await choose(2);
    expect($('[data-sidebar-view]')).toBeNull();
    expect(document.activeElement).toBe($('[aria-label="Expand sidebar"]'));
  });
});

describe('you are here', () => {
  it('marks exactly one thing: the place on a page, the row in a chat, the card in the Chief’s chat', async () => {
    await open('compact');
    const here = () => [...document.querySelectorAll<HTMLElement>('[data-door][aria-current], [data-sidebar-select][aria-current], [data-sidebar-select][aria-pressed="true"]')].map(el => el.dataset.door ?? el.dataset.sidebarSelect);
    expect(here()).toEqual(['today']);
    update({ activeView: 'chat', selectedId: 'moss' });
    expect(here()).toEqual(['moss']);
    update({ selectedId: 'sable' });
    expect(here()).toEqual(['sable']);
    expect($('.sb-chief')!.hasAttribute('data-here')).toBe(true);
    // Talk and call are in the chat itself then.
    expect($('[data-chief="talk"]') ?? $('[data-chief="call"]')).toBeNull();
  });

  it('a folded section holding the open chat is marked in its place', async () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([userSectionId('Sales')]));
    fixture.state = { ...fixture.state, activeView: 'chat', selectedId: 's1' };
    await open('compact');
    expect($('[data-section="Sales"]')!.hasAttribute('data-here')).toBe(true);
    expect($('[data-section="Desk"]')!.hasAttribute('data-here')).toBe(false);
  });
});

describe('a short list', () => {
  it('says how to get another bot, and stops saying it once there are sections', async () => {
    fixture.state = { ...fixture.state, bots: [CHIEF, bot('moss', 'Moss')] };
    await open('compact');
    expect($('.sb-new-bot')?.textContent).toBe('New bot');
    update({ bots: [CHIEF, bot('moss', 'Moss'), bot('s1', 'Pike', { section: 'Sales' })] });
    expect($('.sb-new-bot')).toBeNull();
  });
});

describe('100 bots', () => {
  it.each(['compact', 'names', 'icons'])('%s: a message for one bot draws that one bot again', async (density) => {
    const many = [CHIEF, ...Array.from({ length: 100 }, (_, i) => bot(`b${i}`, `Bot ${i}`))];
    fixture.state = { ...fixture.state, bots: many };
    await open(density);
    const one = document.querySelector<HTMLElement>('.sb-item--bot [data-sidebar-bot-row]')!.dataset.sidebarBotRow!;
    fixture.faces.length = 0;
    fixture.api.mockClear();
    for (let n = 1; n <= 10; n++) update({ bots: many.map(b => b.id === one ? { ...b, sidebarLine: { at: n, text: `line ${n}` } } : b) });
    expect(new Set(fixture.faces)).toEqual(new Set([one]));
    expect(fixture.faces.length).toBeLessThanOrEqual(10);
    expect(fixture.api).not.toHaveBeenCalled();
  });
});

describe('sidebar context menus', () => {
  afterEach(() => { fixture.desktop = undefined; });
  it.each([
    ['bot', '[data-sidebar-bot-row="moss"]'],
    ['room', '[title="Reports"]'],
  ])('non-desktop %s omits Snooze and dismisses on outside press from body focus', async (kind, selector) => {
    fixture.desktop = false;
    fixture.state = { ...fixture.state, groups: [{ id: 'group', name: 'Reports', threadId: 't-room', memberIds: ['s1'], messages: [], createdAt: 1 }] };
    await open('compact');
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    act(() => { $(selector)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    const menu = () => $(`[data-${kind}-menu]`);
    await vi.waitFor(() => expect(menu()?.textContent).toContain('Archive'));
    expect(menu()!.textContent).not.toContain('Snooze');
    act(() => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    expect(menu()).toBeNull();
  });
});

describe("a bot's settings, from its menu", () => {
  beforeEach(() => { fixture.desktop = true; });
  afterEach(() => { fixture.desktop = undefined; });
  const menu = async (name: string) => {
    await click($(`[aria-label="More actions for ${name}"]`));
    await vi.waitFor(() => expect($('[data-bot-menu]')).not.toBeNull());
    return [...document.querySelectorAll<HTMLElement>('[data-bot-menu] [role="menuitem"]')];
  };

  it('is the first item, named for the bot, and the other items stay', async () => {
    await open('compact');
    const rows = await menu('Moss');
    expect(rows[0]!.textContent).toBe("Settings");
    expect($('[data-bot-menu]')!.textContent).toContain("Moss");
    await click(rows.find(row => row.textContent === "More")!);
    const items = [...document.querySelectorAll('[data-bot-menu] [role=menuitem]')].map(item => item.querySelector('[dir=auto]')?.textContent);
    for (const name of ['Pin', 'Make Team leader', 'Move to team…', 'Mark as unread', 'Snooze…', 'Add a skill', 'Duplicate', 'Copy conversation ID', 'Hide from sidebar', 'Archive', 'Delete…']) expect(items, name).toContain(name);
    expect(items).not.toContain('Bot settings');
  });

  it('opens by id: the chat, both unread marks and the read marker stay as they were', async () => {
    fixture.state = { ...fixture.state, activeView: 'chat', selectedId: 'sable', bots: (fixture.state.bots as B[]).map(b => ['moss', 'sable'].includes(b.id as string) ? { ...b, unread: true } : b) };
    await open('compact');
    const before = fixture.state as unknown as AppState;
    const items = await menu('Moss');
    fixture.dispatch.mockClear(); fixture.api.mockClear();
    await click(items[0]!);
    const actions = fixture.dispatch.mock.calls.map(([action]) => action as Action);
    const after = actions.reduce(reducer, before);
    expect(after.settingsOpen).toBe(true);
    expect(after.settingsBotId).toBe('moss');
    expect(after.selectedId).toBe('sable');
    expect(after.activeView).toBe('chat');
    expect(after.bots).toBe(before.bots);
    expect(JSON.stringify(fixture.api.mock.calls)).not.toContain('/read');
    // Closing gives back exactly the place it was opened from.
    const closed = reducer(after, { type: 'toggleSettings', open: false });
    expect([closed.selectedId, closed.activeView, closed.settingsBotId]).toEqual(['sable', 'chat', null]);
  });

  it('"Add a skill" still opens that bot on Skills with the picker', async () => {
    await open('compact');
    await click((await menu('Moss')).find(item => item.textContent === 'Add a skill')!);
    expect(sent('toggleSettings')).toEqual([{ type: 'toggleSettings', open: true, botId: 'moss', intent: { section: 'skills', addSkill: true } }]);
  });

  it("Open memory from those settings shows the memory of the bot in the settings, not of the one in the chat", async () => {
    fixture.state = { ...fixture.state, activeView: 'chat', selectedId: 'sable', settingsOpen: true, settingsBotId: 'moss' };
    await open('compact');
    fixture.dispatch.mockClear();
    await act(async () => { window.dispatchEvent(new CustomEvent('murage:open-memory', { detail: { botId: 'moss' } })); });
    expect(sent('select')).toEqual([{ type: 'select', id: 'moss' }]);
    expect(sent('workspacePane')).toEqual([{ type: 'workspacePane', action: { type: 'show', section: 'memory' } }]);
  });

  it('a Settings link without a bot, pressed inside those settings, stays on the bot shown there', async () => {
    fixture.state = { ...fixture.state, activeView: 'chat', selectedId: 'sable', settingsOpen: true, settingsBotId: 'moss' };
    const { SettingsAddressLink } = await import('./SettingsAddressLink');
    mount(h(SettingsAddressLink, { address: { scope: 'bot', botId: null, section: 'access', name: null } as never }, 'Folder')); await settle();
    await click($('[data-settings-address]'));
    await vi.waitFor(() => expect(sent('toggleSettings')).toHaveLength(1));
    expect(sent('toggleSettings')[0]).toMatchObject({ botId: 'moss' });
    expect(sent('select')).toEqual([]);
  });
});

const type = async (field: HTMLElement | null, value: string) => {
  expect(field).not.toBeNull();
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!;
  await act(async () => { set.call(field, value); field!.dispatchEvent(new Event('input', { bubbles: true })); }); await settle();
};
const key = async (field: HTMLElement | null, name: string, init: KeyboardEventInit = {}) => {
  expect(field).not.toBeNull();
  await act(async () => { press(name, field!, init); }); await settle();
};

describe('search and the Chief’s card', () => {
  it('two letters show the names group and Down enters it, Escape clears and returns', async () => {
    await open('compact');
    const search = $<HTMLInputElement>('.sb-search input')!;
    await type(search, 'Mo');
    expect($('.sb-list')!.textContent).toContain('Bots and channels');
    expect($('[data-sidebar-view]')).toBeNull();
    await key(search, 'ArrowDown');
    expect(document.activeElement?.closest('.sb-list')).toBeTruthy();
    await key(document.activeElement as HTMLElement, 'Escape');
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
  });
  it('a team leader without a group is shown when it is searched for, beside the card', async () => {
    fixture.state = { ...fixture.state, bots: [...fixture.state.bots as B[], bot('lead', 'Quill', { chiefOfStaff: true })] };
    await open('compact');
    expect($('[data-sidebar-bot-row="lead"]')).not.toBeNull();
    for (const words of ['Quill', 'l']) {
      await type($('.sb-search input'), words);
      expect(document.querySelectorAll('[data-sidebar-bot-row="lead"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-sidebar-bot-row="sable"]')).toHaveLength(1);
    }
  });
});

it("resizing to icons during a Chief rename restores the chat and call controls on return", async () => {
  const rail = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", (query: string) => query === AUTO_RAIL_QUERY ? rail : Object.assign(new EventTarget(), { matches: false }));
  try {
    await open("compact");
    await act(() => { $('.sb-chief [aria-label="Rename Sable"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect($('.sb-chief input')).not.toBeNull();
    const resize = (matches: boolean) => act(() => { rail.matches = matches; rail.dispatchEvent(new Event("change")); });
    await resize(true);
    expect($('.sb-chief input')).toBeNull();
    await resize(false);
    expect($('.sb-chief [data-sidebar-select="sable"]')).not.toBeNull();
    expect($('[data-chief="call"]')).not.toBeNull();
    expect(sent("updateBot")).toEqual([]);
  } finally { vi.unstubAllGlobals(); }
});

describe("the Chief's microphone", () => {
  it('is not offered where the card cannot start dictation (a phone, a browser, Windows, Linux)', async () => {
    await open('compact');
    expect($('[data-chief="call"]')).not.toBeNull();
    expect($('[data-chief="talk"]')).toBeNull();
  });

  it('where it can, opens the chat and asks its microphone to start', async () => {
    fixture.dictates = true;
    await open('compact');
    await click($('[data-chief="talk"]'));
    expect(sent('select')).toEqual([expect.objectContaining({ id: 'sable' })]);
    expect(takeDictationRequest('sable')).toBe(true);
  });
});

describe('Move to team by keyboard', () => {
  const focused = () => (document.activeElement as HTMLElement).textContent || document.activeElement!.getAttribute('aria-label');
  it('the arrows go from the name field through the teams and back', async () => {
    await open('compact');
    await click($('[aria-label="More actions for Moss"]'));
    await vi.waitFor(() => expect($('[data-bot-menu]')).not.toBeNull());
    await click([...document.querySelectorAll<HTMLElement>('[data-bot-menu] [role="menuitem"]')].find(item => item.textContent!.includes('Move to team'))!);
    await vi.waitFor(() => expect($('[data-section-picker]')).not.toBeNull());
    expect(focused()).toBe('New team name');
    await key(document.activeElement as HTMLElement, 'ArrowDown');
    expect(focused()).toBe('Sales');
    await key(document.activeElement as HTMLElement, 'ArrowDown');
    expect(focused()).toBe('Desk');
    await key(document.activeElement as HTMLElement, 'ArrowUp');
    await key(document.activeElement as HTMLElement, 'ArrowUp');
    expect(focused()).toBe('New team name');
    // While an input method is choosing a candidate the arrows are its own.
    await key(document.activeElement as HTMLElement, 'ArrowDown', { keyCode: 229 });
    expect(focused()).toBe('New team name');
  });
});

describe('typing Japanese or Chinese', () => {
  // The two shapes of the Enter that confirms a candidate: still composing, and WebKit's (composition over, keyCode 229).
  const confirms = [{ isComposing: true }, { keyCode: 229 }] as KeyboardEventInit[];
  const made = () => sent('createGroup');

  it.each(['channel', 'project'] as const)('confirming a word creates no %s; a plain Enter does', async kind => {
    mount(h(NewRoomPanel, { kind, onClose: vi.fn() })); await settle();
    await click([...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(b => b.closest('label')?.textContent?.includes('Moss'))!);
    if (kind === 'project') await type($('#new-project-goal'), 'Open in spring');
    const fields = [$(`[aria-label="${kind === 'project' ? 'Project name' : 'Channel name'}"]`), ...kind === 'project' ? [] : [$('[aria-label="Channel team"]')]];
    for (const field of fields) for (const init of confirms) await key(field, 'Enter', init);
    if (kind === 'project') for (const init of confirms) await key($('#new-project-goal'), 'Enter', { ...init, ctrlKey: true });
    expect(made()).toHaveLength(0);
    await key(fields[0]!, 'Enter');
    expect(made()).toHaveLength(1);
  });

  it('confirming or dropping a word leaves a channel’s rename open and unsaved', async () => {
    fixture.state = { ...fixture.state, groups: [{ id: 'plan', name: 'Launch plan', threadId: 't-plan', memberIds: ['s1'], messages: [], createdAt: 1 }] };
    await open('compact');
    await act(async () => { $('[data-sidebar-select="plan"], [data-sidebar-room-row="plan"], [title^="Launch plan"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); }); await settle();
    await vi.waitFor(() => expect($('[data-room-menu]')).not.toBeNull());
    await click([...document.querySelectorAll<HTMLElement>('[data-room-menu] button')].find(b => b.textContent!.includes('Rename'))!);
    const field = $('[aria-label="Rename Launch plan"]');
    await type(field, 'にほん');
    for (const init of confirms) { await key(field, 'Enter', init); await key(field, 'Escape', init); }
    expect(sent('patchGroup')).toHaveLength(0);
    expect($('[aria-label="Rename Launch plan"]')).not.toBeNull();
    await key(field, 'Enter');
    expect(sent('patchGroup')).toHaveLength(1);
  });

  it('dropping a candidate in search keeps what was typed', async () => {
    await open('compact');
    const search = $<HTMLInputElement>('.sb-search input');
    await type(search, 'にほん');
    for (const init of confirms) await key(search, 'Escape', init);
    expect(search!.value).toBe('にほん');
    await key(search, 'Escape');
    expect(search!.value).toBe('');
  });
});

it('a routine still has Stop while another item needs the owner', async () => {
  fixture.state = { ...fixture.state, bots: [{ ...CHIEF, tasks: [{ threadId: 'running', title: 'Report', busy: true, turnStartedAt: 5 }] }] };
  await open('compact', { needs: { count: 1, stale: false } });
  const stop = line().querySelector<HTMLButtonElement>('[data-chief="stop"]');
  expect(stop).not.toBeNull();
  expect([stop!.textContent, stop!.getAttribute('aria-label')]).toEqual(['Stop Report', expect.stringContaining('Report')]);
  await click(stop);
  expect(sent('interrupt')).toEqual([{ type: 'interrupt', botId: 'sable', threadId: 'running', turnStartedAt: 5, queueIds: [] }]);
  await click(line().querySelector('button'));
  expect(sent('showNeedsYou')).toHaveLength(1);
});

it('a held sidebar press cannot follow a new turn', async () => {
  const running = (turnStartedAt: number) => [{ ...CHIEF, tasks: [{ threadId: 'running', title: 'Report', busy: true, turnStartedAt }] }];
  fixture.state = { ...fixture.state, bots: running(5) };
  await open('compact', { needs: { count: 0, stale: false } });
  const first = line().querySelector('[data-chief="stop"]')!;
  expect(first).toBeTruthy();
  update({ bots: running(6) });
  expect(first.isConnected).toBe(false);
  await click(first as HTMLElement);
  expect(sent('interrupt')).toEqual([]);
});

it('sidebar Stop follows the actual room speaker in a background room thread', async () => {
  const chief = { ...CHIEF, busy: true, tasks: [{ threadId: 't-sable', busy: false }] };
  const room = { id: 'group', name: 'Reports', threadId: 'elsewhere', memberIds: ['sable'], workingThreads: { report: { botId: 'sable', startedAt: 12 } } };
  fixture.state = { ...fixture.state, bots: [chief], groups: [room] };
  await open('compact', { needs: { count: 0, stale: false } });
  expect(line().textContent).toContain('Reports');
  await click(line().querySelector('[data-chief="stop"]'));
  expect(sent('interruptGroup')).toEqual([{ type: 'interruptGroup', groupId: 'group', threadId: 'report', turnStartedAt: 12 }]);
  expect(sent('interrupt')).toEqual([]);
});

it.each([true, false])('a project delete identifies the project and keeps the bots (desktop %s)', async (desktop) => {
  fixture.desktop = desktop;
  fixture.state = { ...fixture.state, groups: [{ id: 'plan', name: 'Launch plan', threadId: 't-plan', memberIds: ['s1'], messages: [], createdAt: 1, channelProject: { goal: 'Publish' } }] };
  await open('compact');
  await vi.waitFor(() => expect($('[aria-label="More actions for Launch plan"]')).toBeTruthy());
  await click($('[aria-label="More actions for Launch plan"]'));
  await vi.waitFor(() => expect($('[data-project-menu]')).toBeTruthy());
  const rows = [...document.querySelectorAll<HTMLElement>('[data-project-menu] [role=menuitem]')];
  expect(rows.some(row => row.textContent === 'Add files…')).toBe(desktop);
  expect(rows.some(row => row.textContent === 'Snooze…')).toBe(desktop);
  await click(rows.find(row => row.textContent === 'Delete project')!);
  await vi.waitFor(() => expect($('[role=dialog] input')).toBeTruthy());
  const dialog = $('[role=dialog] input')!.closest('[role=dialog]')!;
  expect(dialog.querySelector('h2')?.textContent).toContain('Launch plan');
  expect(dialog.textContent).toContain('Delete project');
  expect(dialog.textContent).toContain('Every message');
  expect(dialog.textContent).toContain('The bots themselves are not deleted.');
});

describe('account and search destinations', () => {
  beforeEach(() => { fixture.desktop = true; });
  afterEach(() => { fixture.desktop = undefined; });

  async function openApps() {
    await open('compact');
    await click($('[data-sidebar-you-trigger]'));
    const apps = () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(el => el.textContent === 'Connected apps');
    await vi.waitFor(() => expect(apps()).toBeDefined());
    await click(apps()!);
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'toggleAppSettings', open: true, section: 'connections' }));
    expect(sent('togglePlugins')).toEqual([]);
  }

  it('CC7 CJ7 opens Connected apps inside Settings', openApps);

  it.each(['connect', 'reconnect', 'disconnect'])('CC7 CJ7 Cloud account menu can %s in Settings', async action => {
    const cloud = vi.spyOn(await import('../lib/cloud-workspace'), 'isCloudOrigin').mockReturnValue(true);
    const surface = vi.spyOn(await import('../lib/use-surface'), 'useSurfaceState').mockReturnValue({ desktop: true, confirmed: true });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { SettingsModal } = await import('./SettingsModal');
      await import('./settings/pages/ConnectionsPage');
      const gmail = { slug: 'gmail', label: 'Gmail', blurb: 'Mail', logo: null, domain: null };
      const accounts = [{ id: 'one', alias: 'Work', status: action === 'reconnect' ? 'EXPIRED' : 'ACTIVE' }];
      fixture.state.config = { flux: { configured: true }, composio: { configured: true } };
      fixture.api.mockImplementation((async (path: string) => {
        if (path === '/api/connectors/catalog') return { configured: true, mode: 'managed', broker: 'flux', fluxConfigured: true, fluxBrokerEnabled: true, cards: [gmail], total: 1 };
        if (path.startsWith('/api/connectors/connected')) return {
          services: action === 'connect' ? {} : { gmail: { connected: true, accounts } }, apps: { gmail },
        };
        if (path.endsWith('/authorize')) throw new Error('Offline');
        return {};
      }) as never);
      fixture.dispatch.mockImplementation((event: Action) => update({ ...reducer(fixture.state as unknown as AppState, event) }));
      await openApps();
      expect(fixture.state.appSettingsOpen).toBe(true);
      await act(async () => { mount(h(SettingsModal)); });
      await settle();
      const market = [...document.querySelectorAll<HTMLElement>('[role=tab]')].find(el => el.textContent === 'Marketplace');
      if (market && market.getAttribute('aria-selected') !== 'true') await click(market);
      expect($('[data-plugins-embedded] [data-connector-slug=gmail]')).toBeTruthy();
      if (action === 'disconnect') {
        await click($('button[aria-label="Disconnect Work from Gmail"]'));
        expect(fixture.api).toHaveBeenCalledWith('/api/connectors/gmail/accounts/one', { method: 'DELETE' });
        expect(confirm).toHaveBeenCalled();
      } else {
        await click($(action === 'connect' ? '[data-connector-action=gmail]' : '[data-connector-reconnect=gmail]'));
        const form = $('[data-connect-label-form=gmail]');
        expect(form).toBeTruthy();
        if (action === 'connect') await type(form!.querySelector('input'), 'Work');
        expect(fixture.api).not.toHaveBeenCalledWith('/api/connectors/gmail/authorize', expect.anything());
        await click(form!.querySelector('button[type=submit]'));
        const body = action === 'connect' ? { alias: 'Work' } : { alias: 'Work', reconnect: 'one' };
        expect(fixture.api).toHaveBeenCalledWith('/api/connectors/gmail/authorize', { method: 'POST', body: JSON.stringify(body) });
      }
      // MCP servers has its own page; a Cloud window still gets the note there instead of this computer's servers.
      await import('./settings/pages/McpPage');
      await act(async () => { fixture.dispatch({ type: 'toggleAppSettings', open: true, section: 'mcp' }); });
      await vi.waitFor(() => expect($('[data-testid=settings-stub-mcp-servers-heading]')).toBeTruthy());
    } finally { cloud.mockRestore(); surface.mockRestore(); confirm.mockRestore(); }
  });

  it.each(['moss', ''])('CB5 CJ6 searches saved files across bots from selection "%s"', async selectedId => {
    fixture.state = { ...fixture.state, selectedId };
    fixture.api.mockResolvedValue({ items: [], total: 0, hits: [] });
    await open('compact');
    await type($('.sb-search input'), ' green & blue ');
    const files = () => [...document.querySelectorAll('button')].find(el => el.textContent === 'Open Files');
    await vi.waitFor(() => expect(files()).toBeDefined());
    await act(async () => { files()!.click(); await import('./FilesDialog'); });
    await settle();
    expect($<HTMLInputElement>('dialog input[type=search]')?.value).toBe('green & blue');
    expect(fixture.api).toHaveBeenCalledWith('/api/artifacts?page=0&pageSize=25&query=green+%26+blue', expect.anything());
  });
});
