// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.29, projects in the sidebar, on the real Sidebar: the row that opens to its chats, its menu, dragging, files and Undo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, useSyncExternalStore } from 'react';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { Sidebar } from './Sidebar';
import { initialState } from '../state/store';
import { insideFileDropZone } from '../lib/file-drop-zone';
import { answerClock, tagAnswer } from '../state/answer-tag';
import { SIDEBAR_OPEN_PROJECTS_KEY, resetSidebarDensityState } from '../lib/sidebar-preferences';

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>, listeners: new Set<() => void>(), api: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({})), dispatch: vi.fn(),
}));
vi.mock('../lib/updater', () => ({ useUpdaterState: () => ({ status: 'idle', version: 'fixture' }) }));
vi.mock('../lib/use-surface', async original => ({ ...await original<typeof import('../lib/use-surface')>(), useDesktopSurface: () => true }));
vi.mock('./Avatar', async original => ({ ...await original<typeof import('./Avatar')>(), BotAvatar: (props: { bot: { id: string } }) => h('i', { 'data-face': props.bot.id }) }));
vi.mock('../state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: useSyncExternalStore(cb => { fixture.listeners.add(cb); return () => fixture.listeners.delete(cb); }, () => fixture.state), dispatch: fixture.dispatch }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }), useStoreActions: () => ({ dispatch: fixture.dispatch }), api: fixture.api,
}));

let restore: () => void;
// The menus come in files of their own: read once here, so that no test waits for the disk of a busy computer.
beforeAll(async () => { restore = installDOMHarness(); await Promise.all([import('./SidebarRowMenus'), import('./SidebarProjectMenu')]); });
afterAll(() => restore());
type Row = Record<string, unknown>;
const at = Date.UTC(2026, 11, 20);
/** The computer keeps the projects' order it is sent and answers with it. */
const kept = (init: unknown) => JSON.parse((init as { body: string }).body) as Row;
const bot = (id: string, name: string, more: Row = {}): Row => ({ id, name, threadId: `t-${id}`, tasks: [], messages: [], createdAt: 1, ...more });
const thread = (threadId: string, title: string, n: number, more: Row = {}): Row => ({ threadId, title, createdAt: at, lastActivityAt: at + n, ...more });
const project = (id: string, name: string, more: Row = {}): Row => ({ id, name, threadId: `project-${id}`, memberIds: ['wren', 'moss'], messages: [], bulletin: '',
  defaultResponder: { kind: 'member', botId: 'wren' }, createdAt: at, channelProject: { goal: 'g' }, tasks: [thread(`project-${id}`, 'Chat', 1)], ...more });
const WEB = project('web', 'Website relaunch', { tasks: [
  thread('welcome', 'Welcome page', 2), thread('checklist', 'Launch checklist', 9, { projectStatus: 'waiting' }),
  thread('price', 'Price page', 8, { projectStatus: 'working' }), thread('photo', 'Photo shoot brief', 7, { unread: true }), thread('project-web', 'Chat', 1)] });
beforeEach(() => {
  fixture.state = { ...initialState, activeView: 'today', bots: [bot('wren', 'Wren'), bot('moss', 'Moss', { section: 'Studio' })],
    sidebarProjectOrder: [], groups: [WEB, project('supplier', 'Supplier review', { tasks: [{ threadId: 'project-supplier', title: 'Chat', createdAt: at }] }), project('news', 'Spring newsletter')] };
  fixture.dispatch.mockReset(); fixture.listeners.clear();
  fixture.api.mockReset().mockImplementation(async (path, init) => path === '/api/sidebar-sections' ? kept(init) : {});
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); localStorage.clear(); });

/** What the real `api` does to an answer. */
const answer = <T>(body: T): T => { tagAnswer(body, answerClock.now()); return body; };
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
const update = (next: Row) => act(() => { fixture.state = { ...fixture.state, ...next }; fixture.listeners.forEach(listener => listener()); });
async function open(shown: string[] = []) {
  if (shown.length) localStorage.setItem(SIDEBAR_OPEN_PROJECTS_KEY, JSON.stringify(shown));
  resetSidebarDensityState();
  mount(h(Sidebar, { open: true, onClose: vi.fn() }));
  await act(async () => { await import("./SidebarProject"); }); await settle();
}
const click = async (el: HTMLElement | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el!.click(); }); await settle(); };
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('[data-sb-kind="project"]')].find(el => el.textContent?.includes(name))!;
const block = (id: string) => $(`[data-sidebar-project="${id}"]`)!;
const chats = (id: string) => [...block(id).querySelectorAll<HTMLElement>('.sb-chats button[data-sb-stop]')];
const bar = () => $('.sb-bar');
const undo = () => $('[data-sidebar-undo]');
const nameOf = (el: HTMLElement) => (el.querySelector('.sb-proj__name') ?? el).textContent;
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action as Row);
const key = (el: HTMLElement, name: string, more: KeyboardEventInit = {}) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more })); });

describe('a project row opens in the sidebar', () => {
  it('closed it shows the number of its chats, Main counted, and opens to Main, the threads by newest activity, and New thread last', async () => {
    await open();
    expect(row('Website relaunch').getAttribute('aria-expanded')).toBe('false');
    expect(row('Website relaunch').querySelector('.sb-proj__n')!.textContent).toBe('5');
    expect(row('Supplier review').querySelector('.sb-proj__n')!.textContent).toBe('1');
    await click(row('Website relaunch'));
    expect(sent().filter(action => action.type === 'select')).toEqual([]);
    expect(row('Website relaunch').getAttribute('aria-expanded')).toBe('true');
    expect(chats('web').map(nameOf)).toEqual(['Main', 'Launch checklist', 'Price page', 'Photo shoot brief', 'Welcome page', 'New thread']);
    expect(chats('web')[0]!.querySelector('[data-face]')!.getAttribute('data-face')).toBe('wren');
    expect(JSON.parse(localStorage.getItem(SIDEBAR_OPEN_PROJECTS_KEY)!)).toEqual(['web']);
    await click(row('Website relaunch'));
    expect(block('web').querySelector('.sb-chats')).toBeNull();
  });

  it('every chat shows its own state, in words for a screen reader too', async () => {
    await open(['web']);
    const [main, checklist, price, photo, welcome] = chats('web');
    expect(checklist!.querySelector('[data-sidebar-mark="waiting"]')).not.toBeNull();
    expect(checklist!.querySelector('.sr-only')!.textContent).toBe('Waiting for you');
    expect(price!.querySelector('[data-sidebar-mark="working"]')).not.toBeNull();
    expect(photo!.querySelector('[data-sidebar-mark="unread"]')).not.toBeNull();
    expect(welcome!.querySelector('time')).not.toBeNull();
    expect(main!.querySelector('[data-sidebar-mark]')).toBeNull();
  });

  it('a chat opens itself in its project; New thread makes one there', async () => {
    await open(['web']);
    await click(chats('web')[2]);
    expect(sent()).toEqual([{ type: 'select', id: 'web' }, { type: 'switchGroupTask', groupId: 'web', threadId: 'price' }]);
    fixture.dispatch.mockReset();
    await click(chats('web')[0]);
    expect(sent()).toEqual([{ type: 'select', id: 'web' }]);
    fixture.dispatch.mockReset();
    await click(chats('web').at(-1));
    expect(sent()).toEqual([{ type: 'select', id: 'web' }, { type: 'newGroupTask', groupId: 'web' }]);
  });

  it('the open chat is marked, and a chat opened elsewhere opens its project; closed again, the project says you are here', async () => {
    await open();
    update({ activeView: 'chat', selectedId: 'web' }); await settle();
    expect(chats('web')[0]!.getAttribute('aria-current')).toBe('true');
    expect(chats('web').filter(el => el.hasAttribute('aria-current'))).toHaveLength(1);
    await click(row('Website relaunch'));
    expect(row('Website relaunch').hasAttribute('data-here')).toBe(true);
  });

  it('a project just made says what to do in Main, until Main has a message', async () => {
    await open(['web', 'supplier']);
    expect(block('supplier').textContent).toContain('Say in Main what this project is for.');
    expect(block('web').textContent).not.toContain('Say in Main');
    update({ groups: (fixture.state.groups as Row[]).map(group => group.id === 'supplier' ? project('supplier', 'Supplier review') : group) });
    expect(block('supplier').textContent).not.toContain('Say in Main');
  });

  it('Right and Left open and close it, Down goes into its chats, Left on a chat goes back to the project', async () => {
    await open();
    row('Website relaunch').focus();
    key(row('Website relaunch'), 'ArrowRight');
    expect(row('Website relaunch').getAttribute('aria-expanded')).toBe('true');
    key(row('Website relaunch'), 'ArrowDown');
    expect(document.activeElement).toBe(chats('web')[0]);
    key(chats('web')[0]!, 'ArrowLeft');
    expect(document.activeElement).toBe(row('Website relaunch'));
    key(row('Website relaunch'), 'ArrowLeft');
    expect(row('Website relaunch').getAttribute('aria-expanded')).toBe('false');
  });

  it('a chat\'s menu renames it and never moves it to another project; Main keeps its name', async () => {
    await open(['web']);
    await click($('[aria-label="More actions for Price page"]'));
    await vi.waitFor(() => expect($('[data-thread-menu]')).not.toBeNull());
    expect($('[data-thread-menu]')!.textContent).not.toMatch(/Move/);
    await click($('[data-thread-menu] button'));
    const field = $<HTMLInputElement>('[data-thread-menu] input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Prices'); field.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { field.form!.requestSubmit(); });
    expect(sent()).toContainEqual({ type: 'renameGroupTask', groupId: 'web', threadId: 'price', title: 'Prices' });
    await click($('[aria-label="More actions for Main"]'));
    await vi.waitFor(() => expect($('[data-thread-menu]')).not.toBeNull());
    expect($('[data-thread-menu]')!.textContent).not.toContain('Rename');
  });
});

const menuFor = async (name: string) => { await click($(`[aria-label="More actions for ${name}"]`)); await vi.waitFor(() => expect($('[data-project-menu]')).not.toBeNull()); };
const menuRow = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.sb-pm-row')].find(el => el.textContent === label)!;
const names = () => [...document.querySelectorAll<HTMLElement>('[data-sb-kind="project"]')].map(nameOf);
const saved = () => fixture.api.mock.calls.filter(([path]) => path === '/api/sidebar-sections').map(([, init]) => JSON.parse((init as { body: string }).body));

describe('a project\'s menu', () => {
  it('has every row of the approved picture, and only the first project cannot go up', async () => {
    await open();
    await menuFor('Website relaunch');
    expect([...document.querySelectorAll('.sb-pm-row')].map(el => el.textContent)).toEqual(['Rename project', 'Move to team…', 'Add files…', 'Move up', 'Move down', 'Snooze…', 'Copy conversation ID', 'Archive', 'Delete project']);
    expect([menuRow('Move up').disabled, menuRow('Move down').disabled]).toEqual([true, false]);
    await click(menuRow('Move down'));
    expect(saved()).toEqual([{ projects: ['supplier', 'web', 'news'] }]);
    expect($('[aria-live="polite"][aria-atomic="true"]')!.textContent).toBe('Website relaunch moved to position 2 of 3. Undo available.');
  });

  it('the kept order is the one shown, a new project first in it; without one the list stands as it does today', async () => {
    await open();
    expect(names()).toEqual(['Website relaunch', 'Supplier review', 'Spring newsletter']);
    update({ sidebarProjectOrder: ['news', 'web', 'supplier'] });
    expect(names()).toEqual(['Spring newsletter', 'Website relaunch', 'Supplier review']);
    update({ groups: [...(fixture.state.groups as Row[]), project('fresh', 'Fresh one')] });
    expect(names()).toEqual(['Fresh one', 'Spring newsletter', 'Website relaunch', 'Supplier review']);
  });

  it('a team arranged by nobody keeps its order when Projects is arranged, and its channels keep their places', async () => {
    fixture.state = { ...fixture.state, sidebarProjectOrder: ['news', 'web'], groups: [...(fixture.state.groups as Row[]),
      project('s1', 'Studio one', { section: 'Studio' }), { ...project('s2', 'Studio talk', { section: 'Studio' }), channelProject: undefined }, project('s3', 'Studio three', { section: 'Studio' })] };
    await open();
    expect(names().slice(-2)).toEqual(['Studio one', 'Studio three']);
    update({ sidebarProjectOrder: ['s3', 's1'] });
    const rows = [...$('[data-sidebar-section-id="section:Studio"]')!.querySelectorAll<HTMLElement>('[data-sb-kind]')].map(el => el.title.split('\n')[0]);
    expect(rows).toEqual(['Studio three', 'Studio talk', 'Studio one']);
  });

  it('an order the computer could not keep goes back, and says so', async () => {
    fixture.api.mockImplementation(async (path: unknown) => { if (path === '/api/sidebar-sections') throw new Error('The disk is full.'); return {}; });
    await open();
    await menuFor('Spring newsletter');
    await click(menuRow('Move up'));
    expect(sent().filter(action => action.type === 'sidebarProjectOrder')).toEqual([{ type: 'sidebarProjectOrder', projects: ['web', 'news', 'supplier'] }, { type: 'sidebarProjectOrder', projects: [] }]);
    await vi.waitFor(() => expect(document.body.textContent).toContain('The disk is full.'));
  });

  it('Alt+Down moves a project as it moves a heading; search and an older computer offer no order', async () => {
    await open();
    key(row('Supplier review'), 'ArrowDown', { altKey: true }); await settle();
    expect(saved()).toEqual([{ projects: ['web', 'news', 'supplier'] }]);
    update({ sidebarProjectOrder: undefined });
    await menuFor('Supplier review');
    expect(menuRow('Move up')).toBeUndefined();
    expect(menuRow('Add files…')).toBeDefined();
  });

  it('Move to team opens the teams beside it, marks nothing for a loose project, and files it there; Escape closes one box at a time', async () => {
    await open();
    await menuFor('Spring newsletter');
    await click(menuRow('Move to team…'));
    expect(menuRow('Remove from team')).toBeUndefined();
    expect($('[data-project-menu] input')).toBeNull();
    const teams = $('[role="menu"][aria-label="Move to team"]')!;
    expect([...teams.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Studio']);
    expect(teams.querySelector('input, textarea, [role="textbox"], [contenteditable]')).toBeNull();
    expect(document.activeElement).toBe(menuRow('Studio'));
    key(menuRow('Studio'), 'Escape');
    expect(menuRow('Studio')).toBeUndefined();
    expect(menuRow('Rename project')).toBeDefined();
    await click(menuRow('Move to team…')); await click(menuRow('Studio'));
    expect(patched()).toEqual([['/api/groups/news', { section: 'Studio' }]]);
    expect($('[data-project-menu]')).toBeNull();
  });

  it('Add files copies them by the project page\'s own road', async () => {
    fixture.api.mockImplementation(async (path: unknown) => String(path).includes('/project/files') ? { path: 'a.txt', bytes: 1, drop: 'd1' } : {});
    await open();
    await menuFor('Supplier review');
    const input = $<HTMLInputElement>('[data-project-files]')!, picked = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    await click(menuRow('Add files…'));
    expect(picked).toHaveBeenCalledTimes(1);
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); }); await settle();
    expect(fixture.api.mock.calls.filter(([, init]) => (init as { method?: string })?.method === 'PUT').map(([path]) => path)).toEqual(['/api/groups/supplier/project/files?path=a.txt&drop=new&left=1', '/api/groups/supplier/project/files?path=b.txt&drop=d1&left=0']);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Copied 2 files'));
  });

  it('Add a folder is there where the picker can choose one, and keeps its subfolders', async () => {
    Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', { configurable: true, value: false });
    try {
      fixture.api.mockImplementation(async (path: unknown) => String(path).includes('/project/files') ? { path: 'x', bytes: 1, drop: 'd1' } : {});
      await open();
      await menuFor('Supplier review');
      const input = $<HTMLInputElement>('[data-project-folder]')!, picked = vi.spyOn(input, 'click').mockImplementation(() => undefined);
      expect([input.hasAttribute('webkitdirectory'), $('[data-project-files]')!.hasAttribute('webkitdirectory')]).toEqual([true, false]);
      await click(menuRow('Add a folder…'));
      expect(picked).toHaveBeenCalledTimes(1);
      Object.defineProperty(input, 'files', { configurable: true, value: [Object.defineProperty(new File(['c'], 'c.md'), 'webkitRelativePath', { value: 'Brief/Old/c.md' })] });
      await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); }); await settle();
      expect(fixture.api.mock.calls.filter(([, init]) => (init as { method?: string })?.method === 'PUT').map(([path]) => path)).toEqual(['/api/groups/supplier/project/files?path=Brief%2FOld%2Fc.md&drop=new&left=0']);
    } finally { Reflect.deleteProperty(HTMLInputElement.prototype, 'webkitdirectory'); }
  });

  it('on a phone the same rows are a sheet with a Close, and the teams take their place in it', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: /max-width|width </.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
    try {
      fixture.state.bots = [...fixture.state.bots as Row[], bot('lead', 'Lead', { chiefOfStaff: true, section: 'Studio' })];
      await open();
      await menuFor('Website relaunch');
      expect($('[data-phone-sheet]')).not.toBeNull();
      for (const id of ['lead', 'wren', 'moss']) expect($(`[data-sidebar-bot-row="${id}"]`)).not.toBeNull();
      expect($('[draggable="true"], .sb-act--grip, .sb-grip')).toBeNull(); // no dragging here: no project, no heading, no bot
      await click(menuRow('Move to team…'));
      expect(menuRow('Rename project')).toBeUndefined();
      await click(menuRow('Studio'));
      expect(patched()).toEqual([['/api/groups/web', { section: 'Studio' }]]);
    } finally { window.matchMedia = real; }
  });
});

function transfer(files: unknown[] = []) {
  return { types: files.length ? ['Files'] : [] as string[], items: files, files: [], effectAllowed: 'all', dropEffect: 'none', setData: vi.fn(), getData: () => '', setDragImage: vi.fn() };
}
type Transfer = ReturnType<typeof transfer>;
function fire(target: Element, type: string, dt: Transfer, clientY = 0) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: dt, clientX: 0, clientY });
  act(() => { target.dispatchEvent(event); });
  return event;
}
const section = (id: string) => $(`[data-sidebar-section-id="${id}"]`)!;
const STUDIO = 'section:Studio', PROJECTS = 'builtin:projects';
const say = () => $('.sb-say')?.textContent ?? null;
// jsdom lays nothing out: every project is 100px high, so y 10 is its top half and y 90 its bottom half.
const box = () => { for (const el of document.querySelectorAll<HTMLElement>('[data-sidebar-project]')) el.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100); };
async function lift(id: string, dt = transfer()) {
  fire(block(id).querySelector('[draggable="true"]')!, 'dragstart', dt);
  await act(async () => { await new Promise(done => setTimeout(done, 5)); });
  box();
  return dt;
}
const patched = () => fixture.api.mock.calls.filter(([, init]) => (init as { method?: string })?.method === 'PATCH').map(([path, init]) => [path, JSON.parse((init as { body: string }).body)]);

describe('dragging a project', () => {
  it('to another place under its heading: a slot where it came from, one line where it lands, the label, and the order kept', async () => {
    await open(['news']);
    const dt = await lift('news');
    expect($('.sb-drag-chip')!.textContent).toBe('Spring newsletter');
    expect(block('news').querySelector('[data-drag-source="true"]')).not.toBeNull();
    expect(block('news').querySelector('.sb-chats')).toBeNull(); // open, it closes when it lifts
    fire(block('supplier'), 'dragover', dt, 10);
    expect(say()).toBe('Move above Supplier review');
    expect([...document.querySelectorAll('.sb-drop')].map(el => el.closest('[data-sidebar-project]')!.getAttribute('data-sidebar-project'))).toEqual(['supplier']);
    expect(document.querySelector('[data-place="ok"], [data-place="no"], [data-place="over"]')).toBeNull();
    fire(block('supplier'), 'dragover', dt, 90); // its own place
    expect([say(), $('.sb-drop')]).toEqual([null, null]);
    fire(block('web'), 'dragover', dt, 10);
    fire(block('web'), 'drop', dt); await settle();
    expect(saved()).toEqual([{ projects: ['news', 'web', 'supplier'] }]);
    expect(patched()).toEqual([]);
    expect($('.sb-drag-chip')).toBeNull();
    expect(block('news').querySelector('[data-landed="true"]')).not.toBeNull();
    expect(block('news').querySelector('.sb-chats')).not.toBeNull();
  });

  it('onto a team: the teams that take it are marked, the one under the pointer says Move here, and only the heading changes', async () => {
    fixture.api.mockImplementation(async (path: unknown) => path === '/api/groups/news' ? answer({ group: { id: 'news', section: 'Studio' } }) : { order: [PROJECTS, STUDIO] });
    await open();
    const dt = await lift('news');
    fire(section(STUDIO), 'dragover', dt);
    expect(section(STUDIO).getAttribute('data-place')).toBe('over');
    expect(section(STUDIO).querySelector('.sb-movehere')!.textContent).toBe('Move here');
    expect(say()).toBe('Move to Studio');
    fire(section(STUDIO), 'drop', dt); await settle();
    expect(patched()).toEqual([['/api/groups/news', { section: 'Studio' }]]);
    expect(sent().filter(action => action.type === 'groupPatched')).toEqual([expect.objectContaining({ group: { id: 'news', section: 'Studio' } })]);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Moved to Studio'));
  });

  it('back to Projects, also when no project stands there', async () => {
    fixture.state = { ...fixture.state, groups: [project('news', 'Spring newsletter', { section: 'Studio' })] };
    fixture.api.mockImplementation(async () => answer({ group: { id: 'news' } }));
    await open();
    expect(section(PROJECTS)).toBeNull();
    const dt = await lift('news');
    fire(section(PROJECTS), 'dragover', dt);
    expect(say()).toBe('Move to Projects');
    fire(section(PROJECTS), 'drop', dt); await settle();
    expect(patched()).toEqual([['/api/groups/news', { section: null }]]);
  });

  it('a place that refuses says so, for the eye and for a screen reader, and a drop there does nothing', async () => {
    fixture.state = { ...fixture.state, groups: [...(fixture.state.groups as Row[]), { ...project('dm', 'Moss and Wren'), channelProject: undefined, dm: true }, { ...project('talk', 'Office'), channelProject: undefined }] };
    await open();
    localStorage.clear();
    const dt = await lift('news');
    for (const [id, name] of [['builtin:bot-chats', 'Bot Chats'], ['builtin:channels', 'Channels'], ['builtin:bots', 'Your team']] as const) {
      const over = fire(section(id), 'dragover', dt);
      expect(say()).toBe(`Can't go into ${name}`);
      expect($('.sb-say')!.classList.contains('sb-say--no')).toBe(true);
      expect(over.defaultPrevented).toBe(false); // the browser then shows its not-allowed pointer
      expect(section(id).getAttribute('data-place')).toBe('no');
      expect(section(id).querySelector('.sb-head__toggle')!.textContent).toMatch(/Projects can't go here\.$/); // part of the heading's own name
    }
    expect(section(STUDIO).getAttribute('data-place')).toBe('ok');
    fire(section('builtin:bots'), 'drop', dt); await settle();
    expect([patched(), saved()]).toEqual([[], []]);
  });

  it('Escape or a drop outside puts everything back; search offers no dragging', async () => {
    await open();
    const dt = await lift('news');
    fire(section(STUDIO), 'dragover', dt);
    fire(document.body, 'dragover', dt);
    expect(say()).toBeNull();
    fire(block('news').querySelector('[draggable="true"]')!, 'dragend', dt);
    await vi.waitFor(() => expect($('.sb-drag-chip')).toBeNull());
    expect(document.querySelector('[data-drag-source], [data-place], .sb-drop')).toBeNull();
    expect([patched(), saved()]).toEqual([[], []]);
    const search = $<HTMLInputElement>('.sb-search input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'news'); search.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(block('news').querySelector('[draggable="true"]')).toBeNull();
  });

  it('a move the computer refused says why and moves nothing', async () => {
    fixture.api.mockImplementation(async (path: unknown) => { if (String(path).startsWith('/api/groups/')) throw new Error('no such room'); return {}; });
    await open();
    const dt = await lift('news');
    fire(section(STUDIO), 'dragover', dt); fire(section(STUDIO), 'drop', dt); await settle();
    expect(sent().filter(action => action.type === 'groupPatched')).toEqual([]);
    await vi.waitFor(() => expect(document.body.textContent).toContain('no such room'));
  });
});

describe('files from the computer', () => {
  const FILE = { kind: 'file', type: 'text/plain' }, dropped = (path: string) => ({ ...FILE, getAsFile: () => new File(['x'], path), webkitGetAsEntry: () => null });
  const copies = () => fixture.api.mock.calls.filter(([, init]) => (init as { method?: string })?.method === 'PUT').map(([path]) => path);
  const copying = (answerFor: (path: string) => unknown = path => ({ path, bytes: 1, drop: 'd1' })) => fixture.api.mockImplementation(async (path: unknown) => String(path).includes('/project/files?path=') ? answerFor(new URL(String(path), 'http://x').searchParams.get('path')!) : {});

  it('over a project: how many, the ring and Add here on that one, the others marked, and the label', async () => {
    await open(['web']);
    const dt = transfer([FILE, FILE, FILE]);
    const over = fire(chats('web')[2]!, 'dragover', dt); // a chat stands for its project
    expect([over.defaultPrevented, dt.dropEffect]).toEqual([true, 'copy']);
    expect($('.sb-drag-chip')!.textContent).toBe('3 files');
    expect(say()).toBe('Add to Website relaunch');
    expect([...document.querySelectorAll('[data-sidebar-project] > [data-files]')].map(el => el.getAttribute('data-files'))).toEqual(['over', 'ok', 'ok']);
    expect(row('Website relaunch').querySelector('.sb-movehere')!.textContent).toBe('Add here');
    fire($('.sb-list')!, 'dragleave', dt);
    expect($('.sb-drag-chip')).toBeNull();
    expect(document.querySelector('.sb-list [data-files], .sb-list[data-files]')).toBeNull();
  });

  it('a place that cannot take them says so, a drop there copies nothing, and the window never opens the file', async () => {
    await open();
    const dt = transfer([{ kind: 'file', type: '' }]); // a folder, or a file of no known type
    fire(section(STUDIO), 'dragover', dt);
    expect([say(), dt.dropEffect, $('.sb-drag-chip')!.textContent]).toEqual(["Can't go into Studio", 'none', '1 item']);
    fire(section(PROJECTS).querySelector('.sb-head')!, 'dragover', dt);
    expect(say()).toBe('Drop on a project');
    expect(fire(section(STUDIO), 'drop', dt).defaultPrevented).toBe(true); await settle();
    expect([copies(), bar(), $('.sb-drag-chip')]).toEqual([[], null, null]);
  });

  it('dropped: copied one after another by the page\'s own road, a folder with its subfolders, and the bar says how many', async () => {
    let finish!: () => void;
    copying(path => path === 'a.txt' ? new Promise(done => { finish = () => done({ path, bytes: 1, drop: 'd1' }); }) : { path, bytes: 1, drop: 'd1' });
    await open();
    const leaf = (name: string) => ({ isFile: true, isDirectory: false, name, file: (done: (file: File) => void) => done(new File(['x'], name)) });
    const folder = (name: string, inside: unknown[]) => ({ isFile: false, isDirectory: true, name, createReader: () => { const rest = [inside, []]; return { readEntries: (done: (entries: unknown[]) => void) => done(rest.shift()!) }; } });
    const dt = transfer([dropped('a.txt'), { kind: 'file', type: '', getAsFile: () => null, webkitGetAsEntry: () => folder('Brief', [leaf('b.md'), folder('Old', [leaf('c.md')])]) }]);
    fire(block('news'), 'dragover', dt); fire(block('news'), 'drop', dt); await settle();
    expect(bar()!.textContent).toBe('Copying 3 files…');
    // For a screen reader the reason is in the name of each heading that refuses, not only on the chip.
    fire(section(STUDIO), 'dragover', dt);
    expect([section(STUDIO), section(PROJECTS)].map(el => el.querySelector('.sb-head__toggle')!.textContent)).toEqual([expect.stringMatching(/Files can't go here\.$/), expect.stringMatching(/Drop on a project\.$/)]);
    fire($('.sb-list')!, 'dragleave', dt);
    expect(section(STUDIO).querySelector('.sb-head__toggle')!.textContent).not.toContain("can't go here");
    await act(async () => finish()); await settle();
    expect(copies()).toEqual(['a.txt', 'Brief/b.md', 'Brief/Old/c.md'].map((path, index) => `/api/groups/news/project/files?path=${encodeURIComponent(path)}&drop=${index ? 'd1' : 'new'}&left=${2 - index}`));
    expect(bar()!.textContent).toMatch(/^Copied 3 files/);
    expect($('[aria-live="polite"][aria-atomic="true"]')!.textContent).toMatch(/^Copied 3 files to Spring newsletter/);
    expect(block('news').querySelector('[data-landed="true"]')).not.toBeNull();
    expect(sent()).toEqual([]); // no message, no bot at work
  });

  it('a copy that fails says how far it got, which file and why, and stays until it is closed', async () => {
    copying(path => { if (path === 'big.mov') throw Object.assign(new Error('That file is too large to copy in.'), { status: 413 }); return { path, bytes: 1, drop: 'd1' }; });
    await open();
    const dt = transfer([dropped('a.txt'), dropped('big.mov'), dropped('c.txt')]);
    fire(block('news'), 'dragover', dt); fire(block('news'), 'drop', dt); await settle();
    expect(bar()!.getAttribute('role')).toBe('alert');
    expect(bar()!.textContent).toContain('Copied 1 of 3 files: a.txt. big.mov, c.txt: That file is too large to copy in.');
    copying(); fire(block('web'), 'dragover', dt); fire(block('web'), 'drop', dt); await settle();
    expect(document.querySelectorAll('.sb-bar')).toHaveLength(2); // the next drop does not hide it
    await click($('.sb-bar [aria-label="Close"]'));
    expect(document.querySelectorAll('.sb-bar[data-error]')).toHaveLength(0);
  });

  // What the open chat's own drop handler asks (ComposerAttachments): is this drop somebody else's?
  const chatTakes = () => { const over = fire($('.sb-list')!, 'dragover', transfer([FILE])); return [!over.defaultPrevented && !insideFileDropZone($('.sb-list')), $('.sb-drag-chip')]; };

  it('with no project in the list the chat keeps taking dropped files', async () => {
    fixture.state = { ...fixture.state, groups: [] };
    await open();
    expect(chatTakes()).toEqual([true, null]);
  });

  it('with every project behind a folded heading the chat takes them too, and one project in sight takes the list back', async () => {
    fixture.state = { ...fixture.state, groups: [WEB, project('s1', 'Studio one', { section: 'Studio' })] };
    localStorage.setItem('murage.sidebarCollapsedSections.v1', JSON.stringify([PROJECTS, STUDIO]));
    await open();
    expect(names()).toEqual([]);
    expect(chatTakes()).toEqual([true, null]);
    await click(section(STUDIO).querySelector<HTMLElement>('.sb-head__toggle'));
    expect(names()).toEqual(['Studio one']);
    expect(chatTakes()[0]).toBe(false);
  });
});

describe('Undo', () => {
  it('of a new place puts the whole order back as it was, and is the next Tab stop', async () => {
    fixture.dispatch.mockImplementation((action: Row) => { if (action.type === 'sidebarProjectOrder') update({ sidebarProjectOrder: action.projects }); });
    fixture.state = { ...fixture.state, sidebarProjectOrder: ['gone', 'supplier', 'web'] };
    await open(); // news has no place yet: first
    key(row('Supplier review'), 'ArrowUp', { altKey: true }); await settle();
    expect(saved()).toEqual([{ projects: ['gone', 'supplier', 'news', 'web'] }]);
    expect(bar()!.textContent).toBe('Moved above Spring newsletterUndo');
    expect($('[aria-live="polite"][aria-atomic="true"]')!.textContent).toBe('Supplier review moved to position 1 of 3. Undo available.');
    row('Supplier review').focus(); key(row('Supplier review'), 'Tab');
    expect(document.activeElement).toBe(undo());
    await click(undo());
    expect(saved().at(-1)).toEqual({ projects: ['gone', 'supplier', 'web'], from: ['gone', 'supplier', 'news', 'web'] });
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(row('Supplier review'));
  });

  it('of a move to a team brings the project back under its heading, to its own place', async () => {
    const groups = fixture.state.groups as Row[];
    fixture.state = { ...fixture.state, sidebarProjectOrder: ['web', 'news', 'supplier'] };
    fixture.dispatch.mockImplementation((action: Row) => {
      if (action.type === 'groupPatched') update({ sidebarProjectOrder: ['web', 'supplier'], groups: groups.map(group => group.id === 'news' ? { ...group, ...action.group as Row } : group) });
    });
    fixture.api.mockImplementation(async (path: unknown, init: unknown) => path === '/api/groups/news' ? answer({ group: { id: 'news', section: JSON.parse((init as { body: string }).body).section ?? undefined } }) : { order: [PROJECTS, STUDIO] });
    await open();
    const dt = await lift('news');
    fire(section(STUDIO), 'dragover', dt); fire(section(STUDIO), 'drop', dt); await settle();
    expect(bar()!.textContent).toBe('Moved to StudioUndo');
    await click(undo());
    // The heading and the order go back in one request, which names what this Undo was made from.
    expect(patched().at(-1)).toEqual(['/api/groups/news', { section: null, undo: { section: 'Studio', projects: ['web', 'supplier'], back: ['web', 'news', 'supplier'] } }]);
    expect(sent().at(-1)).toEqual({ type: 'sidebarProjectOrder', projects: ['web', 'news', 'supplier'] });
  });

  it('refuses when the list was moved again from another device, and says so', async () => {
    fixture.dispatch.mockImplementation((action: Row) => { if (action.type === 'sidebarProjectOrder') update({ sidebarProjectOrder: action.projects }); });
    await open();
    key(row('Supplier review'), 'ArrowUp', { altKey: true }); await settle();
    update({ sidebarProjectOrder: ['news', 'web', 'supplier'] });
    fixture.api.mockRejectedValue(new Error('The order was changed meanwhile. Nothing was undone.')); // the computer's answer
    await click(undo());
    expect(names()).toEqual(['Spring newsletter', 'Website relaunch', 'Supplier review']);
    expect(bar()!.textContent).toContain('Nothing was undone.');
  });

  const three = () => transfer(['a', 'b', 'c'].map(name => ({ kind: 'file', type: 'text/plain', getAsFile: () => new File(['x'], name), webkitGetAsEntry: () => null })));
  const ends = () => fixture.api.mock.calls.filter(([path]) => /files\/(undo|place)$/.test(String(path))).map(([path, init]) => [String(path).split('/').at(-1), JSON.parse((init as { body: string }).body)]);
  const computer = (refuse?: string) => fixture.api.mockImplementation(async (path: unknown, init: unknown) => {
    if (path === '/api/sidebar-sections') return kept(init);
    if (String(path).endsWith('/files/undo')) return { removed: 3 };
    const name = new URL(String(path), 'http://x').searchParams.get('path');
    if (name === refuse) throw Object.assign(new Error("The project's folder was changed meanwhile, so copying stopped."), { body: { code: "drop_ended" } });
    return name ? { path: name, bytes: 1, drop: 'd1' } : {};
  });
  const letGo = () => { const dt = three(); fire(block('news'), 'dragover', dt); fire(block('news'), 'drop', dt); };
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('removes the copies once and never triggers a later placement', async () => {
    computer(); await open(); vi.useFakeTimers();
    try {
      letGo(); await pass(10);
      expect(bar()!.textContent).toBe('Copied 3 filesUndo');
      await act(async () => undo()!.click()); await pass(10);
      expect([bar()!.textContent, undo()]).toEqual(['3 files removed.', null]);
      await pass(20_000);
      expect([ends(), bar()]).toEqual([[['undo', { drop: 'd1' }]], null]);
    } finally { vi.useRealTimers(); }
  });

  it('the bar leaves without any further writes: by its time, by the next move, by a pointer left on it, and with the window', async () => {
    computer(); await open(); vi.useFakeTimers();
    try {
      letGo(); await pass(10); await pass(7_900);
      expect(ends()).toEqual([]);
      await pass(200);
      expect([ends(), bar()]).toEqual([[], null]);
      fixture.api.mockClear(); letGo(); await pass(10);
      key(row('Supplier review'), 'ArrowUp', { altKey: true }); await pass(10);
      expect([ends(), bar()!.textContent]).toEqual([[], expect.stringMatching(/^Moved/)]);
      fixture.api.mockClear(); letGo(); await pass(10);
      act(() => { bar()!.dispatchEvent(new Event('pointerover', { bubbles: true })); });
      await pass(60_000);
      expect([ends(), undo() !== null]).toEqual([[], true]);
      await pass(250_000);
      expect([ends(), undo()]).toEqual([[], null]);
      fixture.api.mockClear(); letGo(); await pass(10);
      act(() => { window.dispatchEvent(new Event('pagehide')); }); await pass(10);
      expect([ends(), undo()]).toEqual([[], null]);
    } finally { vi.useRealTimers(); }
  });

  it('a drop that could not be placed says what arrived, what did not and why, and takes no other drop\'s Undo away', async () => {
    computer("b");
    await open(); vi.useFakeTimers();
    try {
      letGo(); await pass(10); computer(); letGo(); await pass(10);
      expect([...document.querySelectorAll('.sb-bar')].map(el => el.textContent)).toEqual(["Copied 1 of 3 files: a. b, c: The project's folder was changed meanwhile, so copying stopped.", "Copied 3 filesUndo"]);
      expect(undo()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('names every missing file immediately and never asks a later window to publish it', async () => {
    computer("a"); await open();
    const dt = transfer(['a', 'b', 'c', 'd'].map(name => ({ kind: 'file', type: 'text/plain', getAsFile: () => new File(['x'], name), webkitGetAsEntry: () => null })));
    fire(block('news'), 'dragover', dt); fire(block('news'), 'drop', dt); await settle();
    expect(bar()!.textContent).toBe("a, b, c, d: The project's folder was changed meanwhile, so copying stopped.");
    await click($('.sb-bar [aria-label="Close"]'));
    expect([bar(), ends(), fixture.api.mock.calls.filter(([path]) => path === '/api/project-drops')]).toEqual([null, [], []]);
  });

  it('leaves after 8 seconds, not while it is pointed at, and with the next move', async () => {
    await open();
    vi.useFakeTimers();
    try {
      const step = () => { key(row('Supplier review'), 'ArrowUp', { altKey: true }); return act(async () => { await vi.advanceTimersByTimeAsync(1); }); };
      await step();
      act(() => { bar()!.dispatchEvent(new Event('pointerover', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(20_000); });
      expect(bar()).not.toBeNull();
      act(() => { bar()!.dispatchEvent(new Event('pointerout', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(7_900); });
      expect(bar()).not.toBeNull();
      act(() => { vi.advanceTimersByTime(200); });
      expect(bar()).toBeNull();
      await step(); await step();
      expect(document.querySelectorAll('.sb-bar')).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});
