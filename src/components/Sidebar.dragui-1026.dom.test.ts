// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// UI-SIDEBAR-PILLS-1222 §4.1 / §6 A1-A6, A9 and the rows (q1026-sidebarui): the section header and drag and drop drawing, on the real
// Sidebar with real drag events on the real grip, section wrapper and bot row.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
import { act } from 'react';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { Sidebar } from './Sidebar';
import { initialState } from '../state/store';
import { SIDEBAR_COLLAPSED_SECTIONS_KEY } from '../lib/sidebar-preferences';
import { userSectionId } from '../lib/sidebar-layout';

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, api: vi.fn(async () => ({})) }));
vi.mock('../lib/updater', () => ({ useUpdaterState: () => ({ status: 'idle', version: 'fixture' }) }));
vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: vi.fn() }), useStoreActions: () => ({ dispatch: vi.fn() }), api: fixture.api }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
const TEAMS = ['Alpha', 'Beta', 'Gamma'];
beforeEach(() => {
  fixture.state = { ...initialState, bots: TEAMS.flatMap((team, t) => [1, 2].map(n => ({ id: `${team[0].toLowerCase()}${n}`, name: `${team} bot ${n}`, section: team, tasks: [], createdAt: t * 10 + n }))) };
  fixture.api.mockReset().mockResolvedValue({ bots: [], groups: [], playbooks: [], routines: [], skills: [], templates: [] });
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); localStorage.clear(); });

async function open(collapsed: string[] = []) {
  localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(collapsed.map(userSectionId)));
  mount(h(Sidebar, { open: true, onClose: vi.fn() })); await settle();
}
const section = (team: string) => document.querySelector<HTMLElement>(`[data-sidebar-section-id="${userSectionId(team)}"]`)!;
const header = (team: string) => section(team).querySelector<HTMLElement>(`[data-section="${team}"]`)!;
// Any drop line: the new absolute one, or base's in-flow 2px bar, so a no-op line is caught whichever draws it.
const LINE = '.sb-drop, [data-sidebar-section-id] > .h-0\\.5';
const grip = (team: string) => header(team).querySelector<HTMLElement>('[draggable="true"]')!;

function transfer() {
  const data = new Map<string, string>();
  return {
    data, effectAllowed: 'all', dropEffect: 'none', types: [] as string[],
    setData: (type: string, value: string) => { data.set(type, value); },
    getData: (type: string) => data.get(type) ?? '',
    setDragImage: vi.fn(),
  };
}
type Transfer = ReturnType<typeof transfer>;
function fire(target: Element, type: string, dt: Transfer, clientY = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  Object.defineProperty(event, 'clientY', { value: clientY });
  act(() => { target.dispatchEvent(event); });
}
const chipGone = () => vi.waitFor(() => expect(document.querySelector('.sb-drag-chip')).toBeNull());
// jsdom lays nothing out: give each section a 100px box so the existing midpoint rule picks before (y 10) / after (y 90).
function boxSections() {
  for (const el of document.querySelectorAll<HTMLElement>('[data-sidebar-section-id]')) {
    el.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100, left: 0, right: 200, width: 200, x: 0, y: 0, toJSON: () => ({}) });
  }
}

describe('UI-SIDEBAR-PILLS-1222 Scope A on the real Sidebar', () => {
  it('opens the team instructions, focuses the loaded draft and returns focus on Escape', async () => {
    await open();
    fixture.api.mockResolvedValueOnce({ section: 'Alpha', label: 'Alpha', text: 'Keep decisions in the brief.', updatedAt: null, maxBytes: 24000 });
    const opener = header('Alpha').querySelector<HTMLButtonElement>('[aria-label="Edit Alpha team instructions"]')!;
    opener.focus();
    await act(async () => { opener.click(); });
    await vi.waitFor(() => {
      const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Alpha team instructions"]');
      expect(editor?.value).toBe('Keep decisions in the brief.');
      expect(document.activeElement).toBe(editor);
    });
    expect(fixture.api).toHaveBeenCalledWith('/api/section-context?section=Alpha');
    press('Escape');
    await settle();
    expect(document.querySelector('[aria-labelledby="section-context-title"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('A1: the header draws no hairline rule, one 11px/600 label and one chevron that turns when collapsed', async () => {
    await open(['Beta']);
    for (const [team, collapsed] of [['Alpha', false], ['Beta', true]] as const) {
      const head = header(team);
      expect(head.querySelector('.h-px')).toBeNull();
      const label = head.querySelector<HTMLElement>('.sb-head__label')!;
      expect(label?.textContent).toBe(team);
      expect(head.querySelectorAll('svg.sb-head__chev')).toHaveLength(1);
      expect(section(team).getAttribute('data-collapsed')).toBe(String(collapsed));
      expect(head.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe(String(!collapsed));
    }
    // Collapsed only: how many rows it holds. The 1.0.28 design lock draws no chip, so the tooltip says it.
    expect(header('Beta').querySelector('[aria-expanded]')!.getAttribute('title')).toContain('Expand Beta (2)');
    expect(header('Alpha').querySelector('[aria-expanded]')!.getAttribute('title')).not.toContain('(');
  });

  it('A2: a section drag carries a named drag image, marks its source and draws an absolute drop line', async () => {
    await open(); boxSections();
    const dt = transfer();
    fire(grip('Alpha'), 'dragstart', dt);
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    // 1.0.29, one look for every drag: the browser's own picture is blank, the sidebar's chip follows the pointer
    const chip = document.querySelector<HTMLElement>('.sb-drag-chip')!;
    expect(chip.textContent).toContain('Alpha');
    expect(chip.textContent).toContain('2 bots');
    expect(document.body.contains(chip)).toBe(true);
    expect(section('Alpha').getAttribute('data-drag-source')).toBe('true');
    fire(section('Gamma'), 'dragover', dt, 90);
    const line = section('Gamma').querySelector<HTMLElement>('.sb-drop');
    expect(line?.getAttribute('data-place')).toBe('after');
    // the old in-flow 2px bar is gone: nothing that takes layout space appears
    expect(document.querySelector('[data-sidebar-section-id] > .h-0\\.5')).toBeNull();
  });

  it('A3: positions that would put the section back where it was draw no line', async () => {
    await open(); boxSections();
    const dt = transfer();
    fire(grip('Beta'), 'dragstart', dt);
    fire(section('Alpha'), 'dragover', dt, 90); // after the section above the source
    expect(document.querySelector(LINE)).toBeNull();
    fire(section('Gamma'), 'dragover', dt, 10); // before the section below the source
    expect(document.querySelector(LINE)).toBeNull();
    fire(section('Gamma'), 'dragover', dt, 90); // a real move still draws
    expect(section('Gamma').querySelector(LINE)).not.toBeNull();
    // "after Alpha" while Gamma is carried is drawn as "before Beta": inside the section under the pointer that takes the drop.
    const carry = transfer();
    fire(grip('Gamma'), 'dragstart', carry);
    fire(section('Alpha'), 'dragover', carry, 90);
    expect(section('Alpha').querySelector('.sb-drop')).toBeNull();
    expect(section('Beta').querySelector('.sb-drop')?.getAttribute('data-place')).toBe('before');
  });

  it('A4: dragend (Escape or a drop outside) clears the chip, the line and the source mark', async () => {
    await open(); boxSections();
    const dt = transfer();
    fire(grip('Alpha'), 'dragstart', dt);
    fire(section('Gamma'), 'dragover', dt, 90);
    expect(document.querySelector('.sb-drag-chip')).not.toBeNull();
    fire(grip('Alpha'), 'dragend', dt);
    await chipGone();
    expect(document.querySelector('.sb-drag-chip')).toBeNull();
    expect(document.querySelector('.sb-drop')).toBeNull();
    expect(document.querySelector('[data-drag-source]')).toBeNull();
  });

  it('A5: a bot over a team that takes it shows "Move here"; over its own team nothing', async () => {
    await open(); boxSections();
    const dt = transfer();
    const row = section('Alpha').querySelector<HTMLElement>('[data-sidebar-bot-row="a1"]')!;
    fire(row, 'dragstart', dt);
    fire(section('Beta'), 'dragover', dt, 50);
    expect(section('Beta').getAttribute('data-place')).toBe('over');
    expect(section('Gamma').getAttribute('data-place')).toBe('ok');
    expect(document.querySelector('.sb-say')!.textContent).toBe('Move to Beta');
    expect(header('Beta').querySelector('.sb-movehere')?.textContent).toBe('Move here');
    fire(section('Alpha'), 'dragover', dt, 50);
    expect(section('Alpha').getAttribute('data-place')).toBeNull();
    expect(document.querySelector('.sb-say')).toBeNull();
    expect(header('Alpha').querySelector('.sb-movehere')).toBeNull();
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.sb-drag-chip')!.textContent).toContain('Alpha bot 1');
    fire(row, 'dragend', dt);
    await chipGone();
    expect(document.querySelector('.sb-drag-chip')).toBeNull();
    expect(document.querySelector('[data-place]')).toBeNull();
    expect(document.querySelector('.sb-movehere')).toBeNull();
  });

  it('A6: Alt+ArrowDown still reorders, marks the moved section landed and keeps the live text', async () => {
    await open();
    const toggle = header('Alpha').querySelector<HTMLElement>('button[aria-expanded]')!;
    act(() => { toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })); });
    await settle();
    const order = [...document.querySelectorAll('[data-sidebar-section-id]')].map(el => el.getAttribute('data-sidebar-section-id'));
    expect(order.indexOf(userSectionId('Alpha'))).toBeGreaterThan(order.indexOf(userSectionId('Beta')));
    expect(section('Alpha').getAttribute('data-landed')).toBe('true');
    expect(document.body.textContent).toMatch(/Alpha moved to position \d of \d/);
  });

  it('A4 (1.0.29): the chip stands beside the pointer wherever it goes, and says where a section would land', async () => {
    await open(); boxSections();
    const dt = transfer();
    fire(grip('Alpha'), 'dragstart', dt);
    fire(section('Gamma'), 'dragover', dt, 90);
    expect(document.querySelector('.sb-say')!.textContent).toBe('Move below Gamma');
    expect(document.querySelector<HTMLElement>('.sb-lift')!.style.top).toBe('106px');
    fire(section('Gamma'), 'dragover', dt, 10);
    expect(document.querySelector('.sb-say')!.textContent).toBe('Move above Gamma');
    fire(document.body, 'dragover', dt, 300);
    expect(document.querySelector('.sb-say')).toBeNull();
    expect(document.querySelector('.sb-drop')).toBeNull();
    expect(document.querySelector<HTMLElement>('.sb-lift')!.style.top).toBe('316px');
  });

  it('a closed team opens when a bot rests on it for 600 ms', async () => {
    await open(['Beta']); boxSections();
    vi.useFakeTimers();
    try {
      const dt = transfer();
      fire(section('Alpha').querySelector('[data-sidebar-bot-row="a1"]')!, 'dragstart', dt);
      fire(section('Beta'), 'dragover', dt, 50);
      act(() => { vi.advanceTimersByTime(500); });
      expect(section('Beta').getAttribute('data-collapsed')).toBe('true');
      act(() => { vi.advanceTimersByTime(120); });
      expect(section('Beta').getAttribute('data-collapsed')).toBe('false');
    } finally { vi.useRealTimers(); }
  });

  it('A5 (bot): the dragged bot\'s own row dims and the chip carries its face; dragend restores both', async () => {
    await open(); boxSections();
    const dt = transfer();
    const row = section('Alpha').querySelector<HTMLElement>('[data-sidebar-bot-row="a1"]')!;
    fire(row, 'dragstart', dt);
    expect(row.getAttribute('data-drag-source')).toBe('true');
    expect(document.querySelectorAll('[data-sidebar-bot-row][data-drag-source]')).toHaveLength(1);
    const chip = document.querySelector<HTMLElement>('.sb-drag-chip')!;
    const face = chip.querySelector('.sb-drag-chip__face');
    expect(face?.childElementCount).toBe(1);
    expect(chip.textContent).toContain('Alpha bot 1');
    fire(row, 'dragend', dt);
    expect(row.getAttribute('data-drag-source')).toBeNull();
  });

  it('A9: ⋯ and Archive are two separate buttons beside the row, in the wrapper that also holds the status slot', async () => {
    fixture.state = { ...fixture.state, bots: (fixture.state.bots as Array<Record<string, unknown>>).map(b => b.id === 'a1' ? { ...b, activity: 'waiting-on-you' } : b) };
    await open();
    const row = section('Alpha').querySelector<HTMLElement>('[data-sidebar-bot-row="a1"]')!;
    const item = row.parentElement!;
    const more = item.querySelector<HTMLElement>('button[aria-label="More actions for Alpha bot 1"]')!;
    const archive = item.querySelector<HTMLElement>('button[aria-label="Archive Alpha bot 1"]')!;
    expect(more).not.toBeNull();
    expect(archive).not.toBeNull();
    expect(more).not.toBe(archive);
    // neither nests in the row; both sit in one action cluster, ⋯ first
    expect(row.contains(more) || row.contains(archive)).toBe(false);
    const cluster = more.closest('.sb-acts');
    expect(cluster).not.toBeNull();
    expect([...cluster!.querySelectorAll('button')]).toEqual([more, archive]);
    // hover is read on the wrapper (.sb-item): pointing at ⋯ is pointing inside the element whose :hover hides the slot
    expect(item.classList.contains('sb-item')).toBe(true);
    expect(more.closest('.sb-item')).toBe(item);
    const slot = row.querySelector<HTMLElement>('.sb-status');
    expect(slot?.closest('.sb-item')).toBe(item);
    // 1.0.28: waiting says so in words
    expect(slot?.querySelector('[data-sidebar-mark="waiting"]')?.textContent).toBe('Needs you');
    // the words stay in the row's accessible name
    expect(row.querySelector('[data-sidebar-select]')?.getAttribute('aria-label')).toMatch(/Alpha bot 1/);
  });

  it('Rows: a channel row says its kind in words on its second line, not in the name line, and drops the permanent pr-12', async () => {
    fixture.state = { ...fixture.state, groups: [{ id: 'g1', name: 'Fixture plan', memberIds: ['a1', 'b1'], createdAt: 1 }] };
    await open();
    const row = document.querySelector<HTMLElement>('button[title="Fixture plan"]')!;
    expect(row).not.toBeNull();
    // the name line holds the name only; the kind starts the second line (1.0.28 design lock)
    const name = [...row.querySelectorAll('span.truncate')].find(el => el.textContent === 'Fixture plan')!;
    expect(name.parentElement!.querySelector('svg')).toBeNull();
    expect(row.getAttribute('data-sb-kind')).toBe('channel');
    expect(row.querySelector('.sb-row__line')?.textContent).toMatch(/^Channel · /);
    expect(row.className).not.toMatch(/\bpr-12\b/);
    const more = document.querySelector<HTMLElement>('button[aria-label="More actions for Fixture plan"]')!;
    expect(more.closest('.sb-item')).toBe(row.parentElement);
    // two member faces are stacked
    expect(row.querySelector('.sb-stack')?.childElementCount).toBe(2);
    expect(row.querySelector('.sb-status')).not.toBeNull();
  });

  it('Rows: a project is one line, a folder and its name, with its menu beside it (1.0.29)', async () => {
    fixture.state = { ...fixture.state, groups: [{ id: 'g1', name: 'Fixture plan', memberIds: ['a1', 'b1'], channelProject: { goal: 'fixture' }, createdAt: 1 }] };
    await open();
    await act(async () => { await import("./SidebarProject"); });
    const row = document.querySelector<HTMLElement>('button[title="Fixture plan"]')!;
    expect(row.getAttribute('data-sb-kind')).toBe('project');
    expect(row.querySelector('.sb-proj__glyph svg')).not.toBeNull();
    expect(row.querySelector('.sb-row__line')).toBeNull();
    expect(row.className).not.toMatch(/\bpr-12\b/);
    expect(document.querySelector('button[aria-label="More actions for Fixture plan"]')!.closest('.sb-item')).toBe(row.parentElement);
  });
});
