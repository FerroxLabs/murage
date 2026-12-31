// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h, StrictMode, useState } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, gate, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { activeTrapCount, openLayers } from '../lib/focus-trap';
import { LazyOverlay } from './LazyOverlay';
import { ConnectorReconnectDialog } from './ConnectorReconnectDialog';
import { RoutineSheet, DeleteRoutine } from './routines/RoutineSheet';
import { NewRoutineSheet } from './routines/NewRoutineSheet';
import { RoutineProblemsList } from './routines/RoutineProblemsList';
import { EventEditor, QuickComposer, EventDetails, PausedList, RoutineEditor, RoutinesPage } from './RoutineCalendarPage';
import { CalendarLifetime } from './CalendarLayer';
import { RoutineWatchPicker } from './RoutineWatchPicker';
import { WebhooksPanel } from './WebhooksPanel';
import { initialState } from '../state/store';
import { asAnswer } from '../state/answer-tag';
import { t } from '../lib/i18n';
import { configReply } from '../state/hydrate-bodies';
import { pbConfig } from '../e2e/pullback-layers.responses';
import type { Routine, RoutineRun } from '../lib/routines';
const fixture = vi.hoisted(() => ({ desktop: true, state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn() }));
vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock('../lib/use-surface', () => ({ useDesktopSurface: () => fixture.desktop, useSurfaceState: () => ({ desktop: fixture.desktop, confirmed: true }) }));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: 'linux' } }, ready: true }) }));
const routine: Routine = { id: 'r', botId: 'b', name: 'Fixture routine', prompt: 'Fixture task', target: 'bot', runOn: 'ember', enabled: true, schedule: { type: 'daily', time: '09:00', weekdays: [1,2,3,4,5] }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1 };
const seed = { kind: 'routine' as const, at: Date.now(), durationMinutes: 30, botIds: [] };
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.api.mockReset().mockResolvedValue({ calls: [], routines: [], runs: [], entries: [] }); fixture.desktop = true; fixture.state = { ...initialState, routines: [routine] }; });
afterEach(async () => { cleanup(); await settle(); expect(activeTrapCount()).toBe(0); document.body.replaceChildren(); vi.restoreAllMocks(); });
function opener() { const b = document.createElement('button'); document.body.append(b); b.focus(); return b; }
const cases = [
  ['routine-watch', (close: () => void) => h(RoutineWatchPicker, { bots: [], onClose: close })],
  ['routine-editor', (close: () => void) => h(EventEditor, { seed, bots: [], onClose: close, onSavedCall: vi.fn() })],
  ['routine-quick-create', (close: () => void) => h(QuickComposer, { seed, bots: [], onClose: close, onMore: vi.fn(), onSavedCall: vi.fn(), onSavedRoutine: vi.fn() })],
  ['routine-sheet', (close: () => void) => h(RoutineSheet, { routine, canEdit: false, onClose: close, onEdit: vi.fn(), onOpenRun: vi.fn() })],
  ['routine-delete', (close: () => void) => h(DeleteRoutine, { routine, onClose: close, onDeleted: vi.fn() })],
  ['new-routine-sheet', (close: () => void) => h(NewRoutineSheet, { onClose: close, onChange: vi.fn(), onAskInChat: vi.fn() })],
  ['routine-event-details', (close: () => void) => h(EventDetails, { item: { kind: 'routine', id: 'r', at: 1, durationMinutes: 30, routine, run: null }, bots: [], onClose: close, onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn() })],
  ['routine-paused-list', (close: () => void) => h(PausedList, { routines: [], bots: [], groups: [], onClose: close, onEdit: vi.fn(), onOpenRoom: vi.fn() })],
  ['routine-problems', (close: () => void) => h(RoutineProblemsList, { runs: [], bots: [], onClose: close, onOpen: vi.fn(), onMarkAllSeen: vi.fn() })],
  ['routine-editor-unavailable', (close: () => void) => { fixture.desktop = false; return h(RoutineEditor, { bots: [], onClose: close }); }],
] as const;
describe('R24 calendar inventory', () => {
  it.each(cases)('R24-H1: %s acquires, yields to empty palette, and returns once', async (name, render) => {
    const b = opener(), returned = vi.fn(); b.addEventListener('focus', returned);
    let app: ReturnType<typeof mount>; const close = vi.fn(() => app.unmount());
    app = mount(render(close)); expect(activeTrapCount()).toBe(1); const entry = openLayers()[0];
    expect(entry.name).toBe(name); expect(entry.kind).toBe('page'); expect(entry.container?.contains(document.activeElement)).toBe(true);
    expect(document.querySelectorAll('#murage-layer-host > [data-layer-surface]')).toHaveLength(1);
    const button = (entry.container as HTMLElement).querySelector('button')!; button.focus();
    const chunk = gate(); let palette: ReturnType<typeof mount>;
    palette = mount(h(LazyOverlay, { name: 'palette', kind: 'palette', covers: 'always', fallback: null, onDismiss: () => palette.unmount(), onRetry: chunk.retry }, h(chunk.Component)));
    press('Escape', button); await settle(); expect(close).not.toHaveBeenCalled(); expect(openLayers()[0].id).toBe(entry.id);
    press('Escape', button); await settle(); expect(close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(b); expect(returned).toHaveBeenCalledOnce();
  });
  it.each(['sentence', 'editor', 'quick'])('R24-DIRTY/R23-CALENDAR: %s editable and dirty cancellation preserve draft/id/focus', async kind => {
    const b = opener(), returned = vi.fn(); b.addEventListener('focus', returned);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fixture.state.bots = [{ id: 'b', name: 'Fixture bot', threadId: 't', hidden: false }];
    let app: ReturnType<typeof mount>; const close = vi.fn(() => app.unmount());
    app = mount(kind === 'sentence' ? h(NewRoutineSheet, { onClose: close, onChange: vi.fn(), onAskInChat: vi.fn() }) : kind === 'editor' ? h(EventEditor, { seed, bots: [], onClose: close, onSavedCall: vi.fn() }) : h(QuickComposer, { seed, bots: [], onClose: close, onMore: vi.fn(), onSavedCall: vi.fn(), onSavedRoutine: vi.fn() }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(kind === 'sentence' ? 'textarea' : kind === 'editor' ? '[data-routine-title]' : 'input')!;
    act(() => { Object.getOwnPropertyDescriptor(field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(field, 'Keep this draft'); field.dispatchEvent(new Event('input', { bubbles: true })); });
    field.focus(); press('Escape', field); expect(confirm).not.toHaveBeenCalled(); expect(field.value).toBe('Keep this draft');
    const id = openLayers()[0].id, button = (openLayers()[0].container as HTMLElement).querySelector<HTMLButtonElement>('button')!;
    button.focus();
    for (const kind of ['window', 'palette'] as const) {
      const chunk = gate(); let upper: ReturnType<typeof mount>;
      upper = mount(h(LazyOverlay, { name: kind, kind, covers: 'always', fallback: null, onDismiss: () => upper.unmount(), onRetry: chunk.retry }, h(chunk.Component)));
      press('Escape', button); await settle(); expect(confirm).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
    }
    press('Escape', button, { isComposing: true });
    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); prevented.preventDefault(); button.dispatchEvent(prevented);
    expect(confirm).not.toHaveBeenCalled();
    press('Escape', button); expect(confirm).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled(); expect(openLayers()[0].id).toBe(id); expect(field.value).toBe('Keep this draft'); expect(document.activeElement).toBe(button);
    confirm.mockReturnValue(true); press('Escape', button); await settle(); expect(close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(b); expect(returned).toHaveBeenCalledOnce();
  });
  it('R24-BRANCH: capability replacement and StrictMode retain the original opener without bouncing', async () => {
    const b = opener(), returned = vi.fn(); b.addEventListener('focus', returned); fixture.desktop = false;
    const render = () => h(StrictMode, null, h(RoutineEditor, { bots: [], onClose: vi.fn() }));
    const app = mount(render()); expect(openLayers()[0].name).toBe('routine-editor-unavailable');
    fixture.desktop = true; app.rerender(render()); await settle(); expect(openLayers()).toHaveLength(1); expect(openLayers()[0].name).toBe('routine-editor'); expect(returned).not.toHaveBeenCalled();
    fixture.desktop = false; app.rerender(render()); await settle(); expect(openLayers()[0].name).toBe('routine-editor-unavailable'); expect(returned).not.toHaveBeenCalled();
    app.unmount(); await settle(); expect(document.activeElement).toBe(b); expect(returned).toHaveBeenCalledOnce();
  });
});

it.each([false, true])('R24-HANDOFF: actual calendar list to sheet to editor below higher=%s keeps original opener', async higher => {
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  try {
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const tab = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(el => el.textContent?.includes('List'))!;
    tab.focus(); act(() => tab.click()); await settle(); expect(openLayers()).toHaveLength(0);
    const row = Array.from(document.querySelectorAll('[data-routine-list] button')).find(b => b.textContent?.includes('Fixture routine')) as HTMLButtonElement;
    row.focus(); const returned = vi.fn(); row.addEventListener('focus', returned);
    const chunk = gate();
    const upper = higher ? mount(h(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', onDismiss: vi.fn(), onRetry: chunk.retry }, h(chunk.Component))) : null;
    const upperFocus = document.activeElement;
    const calendar = () => openLayers().filter(entry => entry.kind === 'page');
    expect(row).toBeDefined(); act(() => row.click()); await settle(); expect(calendar()).toHaveLength(1); expect(calendar()[0].name).toBe('routine-sheet'); const sheetId = calendar()[0].id; expect(returned).not.toHaveBeenCalled();
    const edit = Array.from(document.querySelectorAll('[data-routine-sheet] button')).find(b => b.textContent?.trim() === 'Edit') as HTMLButtonElement;
    act(() => edit.click()); await settle(); expect(calendar()).toHaveLength(1); expect(calendar()[0].name).toBe('routine-editor'); expect(calendar()[0].id).not.toBe(sheetId); expect(returned).not.toHaveBeenCalled();
    if (upper) { expect(document.activeElement).toBe(upperFocus); upper.unmount(); await settle(); }
    const close = (openLayers()[0].container as HTMLElement).querySelector<HTMLButtonElement>('button')!; close.focus(); press('Escape', close); await settle(); expect(openLayers()).toHaveLength(0); expect(document.activeElement).toBe(row); expect(returned).toHaveBeenCalledOnce();
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});

it.each(['paused', 'problems', 'paused after Watch'])('R24-HANDOFF: actual %s to editor retains the external opener', async path => {
  const source = path === 'paused after Watch' ? 'paused' : path;
  if (path === 'paused after Watch') fixture.state.bots = [{ id: 'b', name: 'Bot', threadId: 't' }];
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  fixture.state.routines = [{ ...routine, enabled: source !== 'paused' }];
  const run = { id: 'run', routineId: 'r', routineName: routine.name, target: 'bot', botId: 'b', runOn: 'ember', scheduledFor: Date.now(), status: 'failed', manual: false, error: 'Fixture failure' } as RoutineRun;
  fixture.state.routineRuns = source === 'problems' ? [run] : [];
  try {
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    if (path === 'paused after Watch') {
      const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
      const watch = button('Watch a file');
      watch.focus(); act(() => watch.click()); await settle();
      act(() => button('Cancel').click()); await settle();
      expect(document.activeElement).toBe(watch);
    }
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(el => el.textContent?.includes('List'))!.click()); await settle();
    const button = document.querySelector<HTMLButtonElement>(source === 'paused' ? '[aria-label="Paused routines (1)"]' : '[aria-label="Show routine problems"]')!;
    expect(button).not.toBeNull(); button.focus(); const returned = vi.fn(); button.addEventListener('focus', returned); act(() => button.click()); await settle();
    const firstId = openLayers()[0].id;
    if (source === 'problems') {
      expect(document.activeElement?.hasAttribute('data-layer-close')).toBe(true);
      act(() => document.querySelector<HTMLButtonElement>('[aria-label="Open Fixture routine run"]')!.click()); await settle(); expect(openLayers()[0].name).toBe('routine-event-details'); expect(openLayers()[0].id).not.toBe(firstId); expect(returned).not.toHaveBeenCalled();
    }
    const outgoing = openLayers()[0].id;
    const edit = Array.from((openLayers()[0].container as HTMLElement).querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Edit')!;
    expect(edit).toBeDefined(); act(() => edit.click()); await settle(); expect(openLayers()).toHaveLength(1); expect(openLayers()[0].name).toBe('routine-editor'); expect(openLayers()[0].id).not.toBe(outgoing); expect(returned).not.toHaveBeenCalled();
    const close = (openLayers()[0].container as HTMLElement).querySelector<HTMLButtonElement>('button')!; close.focus(); press('Escape', close); await settle(); expect(activeTrapCount()).toBe(0); expect(document.activeElement).toBe(button); expect(returned).toHaveBeenCalledOnce();
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});
it.each(cases)('R24-H1: %s mounted and removed beneath Settings cannot acquire focus', async (_name, render) => {
  const b = opener(), returned = vi.fn(); b.addEventListener('focus', returned);
  const chunk = gate(); let settings: ReturnType<typeof mount>;
  settings = mount(h(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', onDismiss: () => settings.unmount(), onRetry: chunk.retry }, h(chunk.Component)));
  const held = document.activeElement, settingsId = openLayers()[0].id;
  const close = vi.fn(), page = mount(render(close)); await settle(); expect(activeTrapCount()).toBe(2); expect(openLayers()[0].id).toBe(settingsId); expect(document.activeElement).toBe(held); expect(close).not.toHaveBeenCalled();
  page.unmount(); await settle(); expect(document.activeElement).toBe(held); expect(openLayers()[0].id).toBe(settingsId); expect(returned).not.toHaveBeenCalled();
});

it('R2b: custom interval focuses on appearance without stealing focus on rerender', () => {
  const props = { seed: { ...seed, schedule: { type: 'interval' as const, everyMinutes: 15, anchorAt: seed.at } }, bots: [], onClose: vi.fn(), onSavedCall: vi.fn() };
  const app = mount(h(EventEditor, props));
  const select = document.querySelector<HTMLSelectElement>('[aria-label="How often this routine runs"]')!;
  act(() => { select.value = 'custom'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  const custom = document.querySelector<HTMLInputElement>('[aria-label="Custom interval in minutes"]')!;
  expect(document.activeElement).toBe(custom);
  const title = document.querySelector<HTMLInputElement>('[data-routine-title]')!; title.focus();
  app.rerender(h(EventEditor, { ...props }));
  expect(document.activeElement).toBe(title);
});
it('R2b: delete Keep focuses on appearance without stealing focus on rerender', () => {
  const props = { routine, canEdit: true, onClose: vi.fn(), onEdit: vi.fn(), onOpenRun: vi.fn() };
  const app = mount(h(RoutineSheet, props));
  const button = (word: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === word)!;
  act(() => button('Delete').click());
  const keep = document.activeElement;
  expect(keep?.textContent).toContain('Keep');
  const remove = document.querySelector<HTMLButtonElement>('[role=alertdialog] button:last-child')!; remove.focus();
  app.rerender(h(RoutineSheet, { ...props }));
  expect(document.activeElement).toBe(remove);
});
it.each(['interval', 'delete'])('R2b: newly shown %s control yields local focus to a higher layer', kind => {
  if (kind === 'interval') mount(h(EventEditor, { seed: { ...seed, schedule: { type: 'interval' as const, everyMinutes: 15, anchorAt: seed.at } }, bots: [], onClose: vi.fn(), onSavedCall: vi.fn() }));
  else mount(h(RoutineSheet, { routine, canEdit: true, onClose: vi.fn(), onEdit: vi.fn(), onOpenRun: vi.fn() }));
  const chunk = gate();
  mount(h(LazyOverlay, { name: 'palette', kind: 'palette', covers: 'always', onDismiss: vi.fn(), onRetry: chunk.retry }, h(chunk.Component)));
  const focus = document.activeElement;
  if (kind === 'interval') {
    const select = document.querySelector<HTMLSelectElement>('[aria-label="How often this routine runs"]')!;
    act(() => { select.value = 'custom'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(document.querySelector('[aria-label="Custom interval in minutes"]')).not.toBeNull();
  } else {
    const remove = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Delete')!;
    act(() => remove.click());
    expect(Array.from(document.querySelectorAll('button')).some(b => b.textContent?.trim() === 'Keep it')).toBe(true);
  }
  expect(document.activeElement).toBe(focus);
});

it.each(['interval', 'delete'] as const)('R3-RESUME: %s appearance effect does not repeat when a higher layer closes', async kind => {
  opener();
  if (kind === 'interval') mount(h(EventEditor, { seed: { ...seed, schedule: { type: 'interval' as const, everyMinutes: 15, anchorAt: seed.at } }, bots: [], onClose: vi.fn(), onSavedCall: vi.fn() }));
  else mount(h(RoutineSheet, { routine, canEdit: true, onClose: vi.fn(), onEdit: vi.fn(), onOpenRun: vi.fn() }));
  if (kind === 'interval') {
    const select = document.querySelector<HTMLSelectElement>('[aria-label="How often this routine runs"]')!;
    act(() => { select.value = 'custom'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  } else act(() => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Delete')!.click());
  const appearance = document.activeElement as HTMLElement;
  expect(kind === 'interval' ? appearance.getAttribute('aria-label') : appearance.textContent).toContain(kind === 'interval' ? 'Custom interval' : 'Keep');
  const appearanceFocus = vi.spyOn(appearance, 'focus');
  try {
    // Resume must preserve this deliberately chosen control, not repeat first focus.
    const destination = kind === 'interval' ? document.querySelector<HTMLInputElement>('[data-routine-title]')! : document.querySelector<HTMLButtonElement>('[role=alertdialog] button:last-child')!;
    destination.focus();
    const entry = openLayers()[0];
    const chunk = gate(); let upper: ReturnType<typeof mount>;
    upper = mount(h(LazyOverlay, { name: 'resume-upper', kind: 'window', covers: 'always', onDismiss: () => upper.unmount(), onRetry: chunk.retry }, h(chunk.Component)));
    expect(document.activeElement).not.toBe(destination);
    press('Escape'); await settle();
    expect(openLayers()).toHaveLength(kind === 'delete' ? 2 : 1); expect(openLayers()[0].id).toBe(entry.id);
    expect(document.activeElement).toBe(destination);
    expect(appearanceFocus).not.toHaveBeenCalled();
  } finally { appearanceFocus.mockRestore(); }
});

it.each(['none', 'window', 'palette'] as const)('R24-HANDOFF BF-25: quick More options commits without return under %s', async higher => {
  fixture.state.config = configReply(pbConfig);
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  try {
    const external = opener();
    const committed = vi.fn();
    function Swap() {
      const [stage, setStage] = useState('quick');
      if (stage === 'closed') return null;
      return h(CalendarLifetime, { children: lifecycle => stage === 'quick'
        ? h(QuickComposer, { lifecycle, seed, bots: [], onClose: () => setStage('closed'), onSavedCall: vi.fn(), onSavedRoutine: vi.fn(), onMore: next => {
          committed(openLayers().some(l => l.name === 'routine-quick-create'));
          expect(next.at).toBe(seed.at); setStage('editor');
        } })
        : stage === 'editor' ? h(EventEditor, { lifecycle, seed, bots: [], onClose: () => setStage('closed'), onSavedCall: vi.fn() }) : null });
    }
    mount(h(Swap)); await settle();
    expect(openLayers()[0].name).toBe('routine-quick-create');
    const returned = vi.fn(); external.addEventListener('focus', returned);
    const chunk = gate();
    const upper = higher === 'none' ? null : mount(h(LazyOverlay, { name: higher, kind: higher, covers: 'always', fallback: higher === 'palette' ? null : undefined, onDismiss: vi.fn(), onRetry: chunk.retry }, h(chunk.Component)));
    const held = document.activeElement;
    const focused = vi.fn(); document.addEventListener('focusin', focused);
    try {
      const more = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'More options')!;
      act(() => more.click()); await settle();
      expect(openLayers().filter(l => l.kind === 'page').map(l => l.name)).toEqual(['routine-editor']);
      expect(returned).not.toHaveBeenCalled(); expect(committed).toHaveBeenCalledWith(false);
      if (upper) { expect(focused).not.toHaveBeenCalled(); expect(document.activeElement).toBe(higher === 'palette' ? document.body : held); upper.unmount(); await settle(); }
      const editor = openLayers()[0].container as HTMLElement;
      expect(editor.getAttribute('role')).toBe('dialog');
      expect(editor.getAttribute('aria-label')).toBe('New routine');
      expect(document.querySelector('[aria-label="Quick create"]')).toBeNull();
      expect(document.activeElement).not.toBe(external);
      expect(document.activeElement).toBe(editor.querySelector('[data-routine-title]'));
      const close = editor.querySelector('button')!; close.focus(); press('Escape', close); await settle();
      expect(document.activeElement).toBe(external); expect(returned).toHaveBeenCalledOnce();
    } finally { document.removeEventListener('focusin', focused); }
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});
it('BF-25: Quick draft belongs to its owner and transfers once to More options', async () => {
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  fixture.state.bots = [{ id: 'b', name: 'Bot', threadId: 't' }];
  const open = async (subject: string) => {
    fixture.state.config = { ...pbConfig, profile: { ...pbConfig.profile, subject } };
    const view = mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() }));
    await settle();
    return view;
  };
  const draft = () => document.querySelector<HTMLTextAreaElement>('[aria-label="Quick create"] textarea');
  try {
    const first = await open('first');
    const cell = document.querySelector('[role=gridcell]')!;
    act(() => {
      cell.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, shiftKey: true }));
      document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, shiftKey: true }));
    });
    const field = draft()!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'My notes');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    first.unmount();
    const other = await open('second');
    expect(draft()).toBeNull();
    other.unmount();
    const returned = await open('first');
    expect(draft()?.value).toBe('My notes');
    act(() => [...document.querySelectorAll('button')].find(b => b.textContent === 'More options')!.click());
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="New routine"] textarea')?.value).toBe('My notes');
    returned.unmount();
    await open('first');
    expect(draft()).toBeNull();
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});

it('R24-AUDIT BF-24: Watch a file blocks the calendar c shortcut', async () => {
  fixture.state.bots = [{ id: 'b', name: 'Bot', threadId: 't' }];
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  try {
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const watch = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Watch a file')!;
    watch.focus(); act(() => watch.click()); await settle();
    const cancel = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;
    cancel.focus(); press('c', cancel); await settle();
    expect(openLayers().map(l => l.name)).toEqual(['routine-watch']);
    press('Escape', cancel); await settle(); expect(openLayers()).toHaveLength(0); expect(document.activeElement).toBe(watch);
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});
it.each([
  ['target_moved', 'Results waiting. The results chat was moved or shared.', true],
  ['bot_shared', "Results waiting. This bot is shared with a team, so its results chat can't be private. Results arrive when the bot is private again.", false],
  ['cloud_check_unavailable', "Results waiting. Murage Cloud couldn't confirm who can see the results chat. Retrying automatically.", false],
] as const)('L5H Results waiting renders the %s reason and only its available action', async (reason, copy, canRecreate) => {
  const webhook = { id: 'hook-a', name: 'Fixture webhook', botId: 'b', enabled: true, runOn: 'ember' };
  fixture.state.webhooks = [webhook];
  fixture.state.routineRuns = [{
    id: 'run-a', webhookId: webhook.id, botId: webhook.botId, triggerSource: 'webhook',
    status: 'completed', scheduledFor: 1, eventResult: { state: 'held', reason },
  }];
  const view = mount(h(WebhooksPanel, { bots: [] }));
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe(copy);
  const action = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === 'Recreate results chat');
  expect(Boolean(action)).toBe(canRecreate);
  if (action) {
    await act(async () => action.click());
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith('/api/webhooks/hook-a/results/recreate', { method: 'POST' });
  }
});

it('R24-H1 BF-26: webhook editor yields to Settings, consumes editable Escape and returns', async () => {
  mount(h(WebhooksPanel, { bots: [{ id: 'b', name: 'Bot' } as import('../state/store').Bot] }));
  const launch = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'New webhook')!;
  launch.focus(); act(() => launch.click()); await settle();
  expect(openLayers().map(l => l.name)).toEqual(['webhook-editor']);
  const editor = openLayers()[0].container as HTMLElement;
  expect(document.activeElement).toBe(editor.querySelector('button'));
  const chunk = gate(); let settings: ReturnType<typeof mount>;
  settings = mount(h(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', onDismiss: () => settings.unmount(), onRetry: chunk.retry }, h(chunk.Component)));
  press('Escape'); await settle(); expect(openLayers().map(l => l.name)).toEqual(['webhook-editor']);
  act(() => { editor.querySelector('details')!.open = true; });
  const field = editor.querySelector<HTMLInputElement>('details input')!; field.focus(); press('Escape', field); expect(openLayers()).toHaveLength(1);
  const cancel = Array.from(editor.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!; cancel.focus(); press('Escape', cancel); await settle();
  expect(openLayers()).toHaveLength(0); expect(document.activeElement).toBe(launch);
});

it.each([false, true])('R24-H1 BF-24: Watch and Settings Escape order reverse=%s', async reverse => {
  const external = opener(); const chunk = gate();
  let watch: ReturnType<typeof mount>, settings: ReturnType<typeof mount>;
  const close = vi.fn(() => watch.unmount());
  const openSettings = () => { settings = mount(h(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', onDismiss: () => settings.unmount(), onRetry: chunk.retry }, h(chunk.Component))); };
  if (reverse) openSettings();
  const held = document.activeElement;
  watch = mount(h(RoutineWatchPicker, { bots: [], onClose: close }));
  if (reverse) expect(document.activeElement).toBe(held);
  else { expect(document.activeElement?.tagName).toBe('SELECT'); openSettings(); }
  expect(openLayers().map(l => l.name)).toEqual(['settings', 'routine-watch']);
  press('Escape'); await settle(); expect(close).not.toHaveBeenCalled();
  expect(openLayers().map(l => l.name)).toEqual(['routine-watch']);
  const cancel = document.querySelector<HTMLButtonElement>('[aria-labelledby="watch-picker-title"] button')!;
  cancel.focus(); press('Escape', cancel); await settle(); expect(close).toHaveBeenCalledOnce();
  // In reverse order the watch opener is inside the now-removed Settings cover;
  // only the normal order has the external page button as its opener.
  if (!reverse) expect(document.activeElement).toBe(external);
});

it('R24-H1 BF-24b: Escape on the watch picker select, its first focus, closes it (a closed select has no Escape of its own)', async () => {
  opener(); const close = vi.fn();
  mount(h(RoutineWatchPicker, { bots: [], onClose: close }));
  const select = document.querySelector('select')!; select.focus();
  press('Escape', select); await settle();
  expect(close).toHaveBeenCalledOnce();
});

// H20 (carried-17 L5B, Sean 11-16): the routine sentence sets the When. On the real page: New routine, the sentence,
// "Pick a time", then the editor's Save routine posts a weekly routine, Mondays at 09:00, with the When words gone.
it('H20: "every Monday at 9" from the sentence sheet creates a weekly routine', async () => {
  const scroll = HTMLElement.prototype.scrollTo; HTMLElement.prototype.scrollTo = () => {};
  fixture.state.bots = [{ id: 'b', name: 'Fixture bot', threadId: 't', hidden: false }];
  // SP12: the editor saves once the owner's time zone is answered (the server always answers one); here it is this computer's.
  const zone = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  fixture.api.mockImplementation(async (path: string) => path === '/api/routines' ? { routine: { ...routine, id: 'r-new' } } : path === '/api/owner/timezone' ? zone : { calls: [], routines: [], runs: [], entries: [] });
  try {
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const create = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="New routine"]')).find(b => !b.disabled)!;
    act(() => create.click()); await settle(); expect(openLayers()[0].name).toBe('new-routine-sheet');
    const field = document.querySelector<HTMLTextAreaElement>('[data-new-routine-sheet] textarea')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'every Monday at 9 send me the sales report'); field.dispatchEvent(new Event('input', { bubbles: true })); });
    const pick = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-new-routine-sheet] button')).find(b => b.textContent?.trim() === t('ux.face-g1b.pick'))!;
    act(() => pick.click()); await settle(); expect(openLayers()[0].name).toBe('routine-editor');
    const scheduleButton = Array.from((openLayers()[0].container as HTMLElement).querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === 'Save routine')!;
    await act(async () => { scheduleButton.click(); }); await settle();
    const post = fixture.api.mock.calls.find(([path, init]) => path === '/api/routines' && (init as RequestInit | undefined)?.method === 'POST');
    expect(post).toBeDefined();
    const body = JSON.parse(String((post![1] as RequestInit).body));
    expect(body.schedule).toEqual({ type: 'daily', time: '09:00', weekdays: [1] });
    expect(body.prompt).toBe('Send me the sales report');
  } finally { HTMLElement.prototype.scrollTo = scroll; }
});

it('Watch explains why review is disabled until a file is selected', async () => {
  fixture.api.mockResolvedValue({ entries: [{ relativePath: 'notes.txt', name: 'notes.txt', directory: false }] });
  mount(h(RoutineWatchPicker, { bots: [{ id: 'b', name: 'Bot' } as import('../state/store').Bot], onClose: vi.fn() }));
  await settle();
  const review = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
  expect(review.disabled).toBe(true);
  expect(document.body.textContent).toContain('Choose a file first.');
  act(() => document.querySelector<HTMLInputElement>('input[type=radio]')!.click());
  expect(review.disabled).toBe(false);
  expect(document.body.textContent).not.toContain('Choose a file first.');
});

it('New webhook offers a choice of recipient and a copyable request before creation', async () => {
  const bots = ['Sable', 'Moss'].map(name => ({ id: name, name } as import('../state/store').Bot));
  mount(h(WebhooksPanel, { bots }));
  act(() => Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'New webhook')!.click());
  const choice = document.querySelector<HTMLInputElement>('input[type=radio][value=Moss]');
  expect(choice).toBeTruthy();
  act(() => choice!.click());
  expect(choice!.checked).toBe(true);
  expect(document.querySelector('button[aria-label="Copy request"]')).toBeTruthy();
  expect(fixture.api).not.toHaveBeenCalled();
});

it('Phone reconnect directs the owner to the computer without offering account submission', async () => {
  fixture.desktop = false;
  fixture.api.mockResolvedValue({ slug: 'mail', label: 'Mail', accounts: [{ id: 'work' }] });
  mount(h(LazyOverlay, {
    name: 'connector-reconnect-load', kind: 'dialog', covers: 'while-loading', onRetry: vi.fn(), onDismiss: vi.fn(),
    children: layerLifecycle => h(ConnectorReconnectDialog, { incidentId: 'incident', layerLifecycle }),
  }));
  await settle();
  expect(document.querySelector('dialog')?.textContent).toContain('Reconnect it on your computer.');
  expect(document.querySelector('dialog form')).toBeNull();
});

it('Desktop reconnect only submits the chosen account after confirming its label', async () => {
  const openExternal = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('muragebox', { openExternal });
  try {
    fixture.api.mockResolvedValueOnce({ slug: 'mail', label: 'Mail', accounts: [{ id: 'one', alias: 'Work' }, { id: 'two', alias: 'Home' }] })
      .mockResolvedValueOnce({ url: 'https://example.test/sign-in' });
    mount(h(LazyOverlay, {
      name: 'connector-reconnect-load', kind: 'dialog', covers: 'while-loading', onRetry: vi.fn(), onDismiss: vi.fn(),
      children: layerLifecycle => h(ConnectorReconnectDialog, { incidentId: 'incident', layerLifecycle }),
    }));
    await settle();
    const reconnect = Array.from(document.querySelectorAll('dialog button')).find(b => b.textContent === 'Reconnect');
    expect(reconnect).toBeTruthy();
    act(() => (reconnect as HTMLButtonElement).click());
    const select = document.querySelector<HTMLSelectElement>('dialog select')!;
    act(() => { select.value = '1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(document.querySelector<HTMLInputElement>('dialog form input')?.value).toBe('Home');
    expect(fixture.api).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
    act(() => document.querySelector<HTMLButtonElement>('dialog form button[type=submit]')!.click());
    await settle();
    expect(fixture.api).toHaveBeenLastCalledWith('/api/connector-incidents/incident', {
      method: 'POST', body: JSON.stringify({ accountId: 'two', alias: 'Home' }),
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.test/sign-in');
  } finally { vi.unstubAllGlobals(); }
});

it('Watch names the 1 MB limit before a folder answers and explains a shortened list', async () => {
  fixture.api.mockResolvedValue({ entries: [], truncated: true });
  mount(h(RoutineWatchPicker, { bots: [{ id: 'b', name: 'Bot' } as import('../state/store').Bot], onClose: vi.fn() }));
  expect(document.body.textContent).toContain('1 MB');
  await settle();
  expect(document.body.textContent).toContain('Choose a smaller subfolder.');
});

it('Eligible phone incident retries the same browser link and offers only failed connection runs on demand', async () => {
  fixture.desktop = false;
  fixture.dispatch.mockClear();
  fixture.state.routines = [{ ...routine, name: 'Morning' }];
  const run = { routineName: 'Morning', prompt: routine.prompt, botId: routine.botId, runOn: routine.runOn, id: 'failed', routineId: 'r', threadId: 'morning', status: 'failed', target: 'bot', triggerSource: 'schedule', scheduledFor: 12 };
  fixture.state.routineRuns = [run, { ...run, id: 'other', routineId: 'other' }];
  const openExternal = vi.fn().mockRejectedValueOnce(new Error('blocked')).mockResolvedValue(true);
  vi.stubGlobal('muragebox', { openExternal });
  try {
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/inbox?view=routines') return { routines: [
        { routineKey: 'routine:r', routineName: 'Morning', lastAt: 12, cause: 'connection', verdict: 'stuck', link: { threadId: 'morning', messageId: 'm' } },
        { routineKey: 'routine:other', routineName: 'Unrelated', cause: 'upstream', verdict: 'stuck' },
      ] };
      if (init?.method === 'POST') return { url: 'https://example.test/continue' };
      return { incidentId: 'incident', slug: 'mail', label: 'Mail', accounts: [{ id: 'one', alias: 'Work' }] };
    });
    mount(h(LazyOverlay, {
      name: 'connector-reconnect-load', kind: 'dialog', covers: 'while-loading', onRetry: vi.fn(), onDismiss: vi.fn(),
      children: layerLifecycle => h(ConnectorReconnectDialog, { incidentId: 'incident', layerLifecycle }),
    }));
    await settle();
    const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('dialog button')).find(b => b.textContent === text);
    expect(button('Reconnect')).toBeTruthy();
    act(() => button('Reconnect')!.click());
    expect(openExternal).not.toHaveBeenCalled();
    act(() => button('Continue')!.click());
    await settle();
    expect(document.querySelector('dialog [role=alert]')).toBeTruthy();
    expect(button('Run it again')).toBeUndefined();
    act(() => button('Reconnect')!.click());
    await settle();
    expect(openExternal.mock.calls).toEqual([['https://example.test/continue'], ['https://example.test/continue']]);
    expect(fixture.api.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(document.body.textContent).toContain('Morning');
    expect(document.body.textContent).not.toContain('Unrelated');
    expect(button('Open the run')).toBeTruthy();
    expect(button('Run it again')).toBeTruthy();
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'runRoutine' }));
    act(() => button('Run it again')!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'runRoutine', routineId: 'r', retryOf: 'failed' }));
    expect(button('Run it again')!.disabled).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it('Custom tools require the computer and reopen only the named server there', async () => {
  fixture.dispatch.mockClear();
  fixture.desktop = false;
  fixture.api.mockResolvedValue({ incidentId: 'incident', slug: 'mcp-notes', label: 'Notes', accounts: [] });
  const render = () => h(LazyOverlay, {
    name: 'connector-reconnect-load', kind: 'dialog', covers: 'while-loading', onRetry: vi.fn(), onDismiss: vi.fn(),
    children: layerLifecycle => h(ConnectorReconnectDialog, { incidentId: 'incident', layerLifecycle }),
  });
  const view = mount(render());
  await settle();
  expect(document.querySelector('dialog')?.textContent).toContain('Reconnect it on your computer.');
  const action = () => Array.from(document.querySelectorAll<HTMLButtonElement>('dialog button')).find(b => b.textContent === 'Reconnect');
  expect(action()).toBeUndefined();
  fixture.desktop = true;
  view.rerender(render());
  await settle();
  expect(action()).toBeTruthy();
  act(() => action()!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'togglePlugins', open: true, surface: 'mcp', reconnect: { slug: 'mcp-notes' } });
  expect(fixture.api).toHaveBeenCalledOnce();
});

it.each([
  ['a rename', { name: 'New routine' }],
  ['an instruction edit', { prompt: 'A different task' }],
  ['a reassignment', { botId: 'another' }],
  ['a changed target', { target: 'room-goal' }],
  ['a changed engine', { runOn: 'cloud' }],
  ['a changed timeout', { timeoutMinutes: 5 }],
  ['a new attachment', { attachments: [{ id: 'report', kind: 'file', name: 'Report', path: 'report.txt', size: 12 }] }],
] satisfies [string, Partial<Routine>][])('Reconnect keeps the original run but cannot retry after %s', async (_, edit) => {
  const button = await reconnectFailure({ ...routine, ...edit }, 'work', 'first');
  act(() => button('Run it again')?.click());
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'runRoutine' }));
  expect(button('Run it again')).toBeUndefined();
  expect(document.body.textContent).not.toContain('After signing in, run it again.');
  act(() => button('Open the run')!.click());
  await settle();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'focusMessage', threadId: 'work', messageId: 'first' });
});

it.each(['source', 'main'])('Reconnect opens the delivered failure in %s chat and retries that run', async thread => {
  const button = await reconnectFailure(routine, thread, 'rrun-failed');
  expect(button('Open the run')).toBeTruthy();
  expect(button('Run it again')).toBeTruthy();
  act(() => button('Run it again')!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'runRoutine', routineId: 'r', retryOf: 'failed' }));
  act(() => button('Open the run')!.click());
  await settle();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'focusMessage', threadId: thread, messageId: 'rrun-failed' });
});

it('Reconnect ignores an older failure card of the same routine', async () => {
  const button = await reconnectFailure(routine, 'main', 'rrun-older');
  expect(button('Run it again')).toBeUndefined();
});

async function reconnectFailure(current: Routine, threadId: string, messageId: string) {
  fixture.dispatch.mockClear();
  const bot = { id: routine.botId, threadId };
  fixture.state.bots = [bot];
  fixture.state.routines = [current];
  fixture.state.routineRuns = [{ id: 'failed', routineId: routine.id, routineName: routine.name, prompt: routine.prompt,
    target: routine.target, botId: routine.botId, runOn: routine.runOn, triggerSource: 'manual', manual: true,
    status: 'failed', threadId: 'work', scheduledFor: 10, startedAt: 12, createdAt: 10 } satisfies RoutineRun];
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/inbox?view=routines') return { routines: [{ routineKey: 'routine:r', routineName: routine.name,
      verdict: 'stuck', cause: 'connection', lastAt: threadId === 'work' ? 12 : 14, link: { threadId, messageId } }] };
    if (path.startsWith('/api/bots/b/tasks/' + threadId + '?')) return asAnswer({ bot });
    if (init?.method === 'POST') return { url: 'https://example.test/continue' };
    return { incidentId: 'incident', slug: 'mail', label: 'Mail', accounts: [{ id: 'one', alias: 'Work' }] };
  });
  vi.stubGlobal('muragebox', { openExternal: vi.fn().mockResolvedValue(true) });
  const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('dialog button')).find(b => b.textContent === text);
  try {
    mount(h(LazyOverlay, {
      name: 'connector-reconnect-load', kind: 'dialog', covers: 'while-loading', onRetry: vi.fn(), onDismiss: vi.fn(),
      children: layerLifecycle => h(ConnectorReconnectDialog, { incidentId: 'incident', layerLifecycle }),
    }));
    await settle();
    act(() => button('Reconnect')!.click());
    act(() => button('Continue')!.click());
    await settle();
    return button;
  } finally { vi.unstubAllGlobals(); }
}

describe('Routine choices', () => {
  beforeEach(() => {
    const scroll = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = () => {};
    return () => { HTMLElement.prototype.scrollTo = scroll; };
  });
  it('shows a short run with the precise time, bot and spoken status even without colour', async () => {
    const at = new Date().setHours(8, 15, 0, 0);
    fixture.state.bots = [{ id: routine.botId, name: 'Daybreak' }];
    fixture.state.routines = [];
    fixture.state.routineRuns = [{ id: 'run', routineId: routine.id, routineName: routine.name, botId: routine.botId,
      scheduledFor: at, durationMinutes: 15, status: 'failed', createdAt: at }];
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const card = document.querySelector<HTMLButtonElement>('[data-event-card]')!;
    expect(card.title).toContain(routine.name);
    expect(card.title).toContain('Daybreak');
    expect(card.title).toContain('8:15');
    expect(card.title).toContain('failed');
    expect(card.querySelector('[data-calendar-status=problem]')).not.toBeNull();
    expect(card.querySelector('[data-calendar-status-text]')?.textContent).toBe('Did not finish');
    expect(card.getAttribute('aria-label')).toContain('Did not finish');
  });
  it('offers chat-only creation and a run-only sheet from a phone row', async () => {
    fixture.desktop = false;
    fixture.state.bots = [{ id: routine.botId, name: 'Daybreak' }];
    fixture.state.routines = [{ ...routine, nextRunAt: Date.now() + 60000 }];
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    act(() => document.querySelector<HTMLButtonElement>('[data-phone-routine-row]')!.click()); await settle();
    const sheet = document.querySelector('[data-routine-sheet]')!;
    expect(sheet.textContent).toContain('Run now');
    expect(sheet.textContent).not.toMatch(/Edit|Delete|Pause/);
    press('Escape', document.activeElement as HTMLElement); await settle();
    act(() => document.querySelector<HTMLButtonElement>('[data-phone-routine-new]')!.click()); await settle();
    const form = document.querySelector('[data-new-routine-sheet]')!;
    expect(form.textContent).toContain('Continue in chat');
    expect(form.textContent).not.toContain('Pick a time');
    expect(form.querySelector('select[aria-label=Level]')).toBeNull();
  });
  it('lets the owner open either routine in a shared half hour', async () => {
    const at = new Date().setHours(8, 5, 0, 0);
    fixture.state.routines = ['One', 'Two'].map((name, i) => ({
      ...routine, id: name, name, nextRunAt: at + i * 600000, schedule: { type: 'once', at: at + i * 600000 },
    }));
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const tile = document.querySelector<HTMLButtonElement>('[role=grid] [aria-haspopup=menu]');
    expect(tile).toBeTruthy();
    for (const name of ['One', 'Two']) {
      act(() => tile!.click()); await settle();
      const choice = [...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find(el => el.textContent?.includes(name));
      expect(choice).toBeDefined();
      act(() => choice!.click()); await settle();
      expect(document.querySelector('[data-routine-sheet]')?.getAttribute('data-routine-sheet')).toBe(name);
      press('Escape', document.activeElement as HTMLElement); await settle();
      expect(document.activeElement).toBe(tile);
    }
  });
  it('searches a small list and keeps other rows usable beside an open routine', async () => {
    fixture.state.routines = [routine, { ...routine, id: 'notes', name: 'Evening notes' }];
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    expect(document.querySelector('[role=tab][aria-selected=true]')?.textContent).toBe('Calendar');
    expect(document.querySelector('main h1')?.textContent).toBe('Routines');
    const tab = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(el => el.textContent?.includes('List'));
    expect(tab).toBeDefined();
    act(() => tab!.click()); await settle();
    const field = document.querySelector<HTMLInputElement>('input[type=search]')!;
    const search = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const row = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-routine-list] button')].find(el => el.textContent === name);
    search('notes');
    expect(row('Evening notes')).toBeDefined();
    expect(row(routine.name)).toBeUndefined();
    search('');
    for (const name of [routine.name, 'Evening notes']) {
      row(name)!.focus();
      expect(document.activeElement).toBe(row(name));
      act(() => row(name)!.click()); await settle();
      expect(document.querySelector('[data-routine-sheet]')?.textContent).toContain(name);
    }
    press('Escape', document.activeElement as HTMLElement); await settle();
    expect(document.activeElement).toBe(row('Evening notes'));
  });
  const choose = (label: string, value: string) => {
    const field = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
    expect(field).toBeTruthy();
    act(() => { field!.value = value; field!.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  function fillSentence(value: string) {
    const words = document.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(words, value);
      words.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return words;
  }
  it.each(['default', 'selected'])('keeps the sentence unsent after the %s recipient is removed', async choice => {
    const modelSelection = { instanceId: 'desk', model: 'local' };
    fixture.api.mockResolvedValue({ setupModel: modelSelection, calls: [], routines: [], runs: [], entries: [] });
    const first = { id: 'a', name: 'First', threadId: 'one', modelSelection };
    const second = { id: 'b', name: 'Second', threadId: 'two', modelSelection };
    fixture.state.bots = [first, second];
    const props = { onBack: vi.fn(), onOpenRoom: vi.fn() };
    const app = mount(h(RoutinesPage, props)); await settle();
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="New routine"]')!.click());
    if (choice === 'selected') choose('Who does it', second.id);
    choose('Level', 'full');
    const words = fillSentence('Every Monday prepare my notes');
    const remaining = choice === 'selected' ? first : second;
    fixture.state.bots = [remaining];
    app.rerender(h(RoutinesPage, props)); await settle();
    fixture.dispatch.mockClear();
    press('Enter', words); await settle();
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'send' }));
    expect(props.onOpenRoom).not.toHaveBeenCalled();
    expect(document.querySelector('textarea')?.value).toBe('Every Monday prepare my notes');
    expect(document.querySelector('[data-new-routine-sheet]')?.textContent).not.toContain('Pick a time yourself');
    fixture.state.bots = [first, second];
    app.rerender(h(RoutinesPage, props)); await settle();
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Who does it"]')?.value).toBe('');
    choose('Who does it', remaining.id); await settle();
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Level"]')?.value).toBe('inherit');
    press('Enter', words); await settle();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'send', botId: remaining.id, threadId: remaining.threadId, text: expect.stringContaining('Every Monday prepare my notes'),
    }));
  });
  it('examples fill a blank sentence and leave typed instructions intact', async () => {
    fixture.state.bots = [{ id: 'b', name: 'Daybreak' }];
    fixture.state.routines = [];
    fixture.state.routinesLoaded = true;
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    const click = (name: string) => act(() => [...document.querySelectorAll('button')].find(el => el.textContent === name)!.click());
    click('See examples'); await settle();
    const example = t('ux.face-g1b.example');
    const words = fillSentence('My weekly report');
    click(example);
    expect(words.value).toBe('My weekly report');
    fillSentence('');
    click(example);
    expect(words.value).toBe(example);
  });
  it.each(['list', 'sheet'])('keeps the next run visible after a failure in the %s', async view => {
    const now = Date.now();
    fixture.state.routines = [{ ...routine, nextRunAt: now + 86400000 }];
    fixture.state.routineRuns = [{ id: 'last', routineId: routine.id, routineName: routine.name, botId: routine.botId,
      scheduledFor: now - 60000, status: 'failed', createdAt: now - 60000 }];
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(el => el.textContent?.includes('List'))!.click());
    const row = document.querySelector<HTMLButtonElement>('[data-routine-list] li button')!;
    if (view === 'sheet') act(() => row.click());
    const content = (view === 'sheet' ? document.querySelector('[data-routine-sheet]') : row.closest('li'))!.textContent;
    expect(content).toContain(view === 'sheet' ? 'On' : 'Next ');
    expect(content).toContain('Needs a look');
    expect(content).not.toContain('Stopped');
  });
  it.each(['Ask', 'editor'])('passes the chosen bot and level through %s and keeps the report optional', async path => {
    const modelSelection = { instanceId: 'desk', model: 'local' };
    fixture.state.bots = ['First', 'Second'].map(name => ({ id: name, name, threadId: 't', hidden: false, modelSelection }));
    fixture.api.mockImplementation(async (path: string) => path === '/api/routines' ? { routine }
      : path.includes('?routineSetup=') ? { setupModel: modelSelection } : { timeZone: 'UTC', calls: [], entries: [] });
    mount(h(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })); await settle();
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="New routine"]')!.click()); await settle();
    choose('Who does it', 'Second'); await settle();
    choose('Level', 'ask');
    fillSentence('every Monday at 9 send the notes');
    const click = (name: string) => act(() => [...document.querySelectorAll('button')].find(el => el.textContent === name)!.click());
    if (path === 'Ask') {
      click('Ask Second to set it up'); await settle();
      expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
        type: 'send', botId: 'Second', threadId: 't', noSteer: true,
        text: expect.stringMatching(/Second.*Ask[\s\S]*every Monday at 9 send the notes/),
      }));
      return;
    }
    click('Pick a time yourself'); await settle();
    act(() => document.querySelector('summary')!.click());
    const carry = document.querySelector<HTMLButtonElement>('[role=switch][aria-label="Start from the last report"]')!;
    expect(carry.getAttribute('aria-checked')).toBe('true');
    act(() => carry.click());
    click('Save routine'); await settle();
    const post = fixture.api.mock.calls.find(([path, init]) => path === '/api/routines' && init.method === 'POST');
    expect(JSON.parse(post![1].body)).toMatchObject({ botId: 'Second', permissionMode: 'ask' });
    expect(JSON.parse(post![1].body).carryLastReport).toBeUndefined();
  });
});

it.each(['routine', 'call'] as const)('labels title and instructions or description in both %s editors', kind => {
  const props = { seed: { ...seed, kind }, bots: [], onClose: vi.fn(), onSavedCall: vi.fn() };
  for (const form of [h(QuickComposer, { ...props, onMore: vi.fn(), onSavedRoutine: vi.fn() }), h(EventEditor, props)]) {
    const view = mount(form);
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.querySelector('input[placeholder*="title"]')?.getAttribute('aria-label')).toBe(t('routines.editor.titleLabel'));
    expect(dialog.querySelector('textarea')?.getAttribute('aria-label')).toBe(t(kind === 'call' ? 'routines.editor.descriptionLabel' : 'routines.editor.instructionsLabel'));
    view.unmount();
  }
});
