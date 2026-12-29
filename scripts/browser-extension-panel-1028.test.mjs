// SPDX-License-Identifier: AGPL-3.0-or-later
// Murage for Chrome 1.0.3, runtime side: one tab group per chat (R7), "working" ends when the step ends (R6), a tab goes only where
// it was pressed (R8). Every row enters through runtime.handleRequest (the app's messages) or runtime.handlePanel (the side panel's).
// tabs.group and tabGroups below follow what Chrome 153 does: a group made without a window goes to the window in front and takes the
// tab along, a new group gets a colour of Chrome's own, an unknown group id is refused, and groups of other extensions are listed.
// A pop-up window takes no group, and a tab of it that joins a group elsewhere leaves its window (both seen in Chromium 153).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createBrowserExtensionRuntime } from '../extensions/murage-browser/runtime.mjs';
import { groupTitle, MAX_TITLE } from '../extensions/murage-browser/tab-group.mjs';
import { createController } from '../extensions/murage-browser/sidepanel/controller.mjs';

const ORIGIN = 'https://allowed.test', ORANGE = '#ff6b35';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const wait = ms => new Promise(r => setTimeout(r, ms));

function chromeModel() {
  return { tabs: new Map(), groups: new Map(), nextTab: 1, nextGroup: 41, focused: 7, store: {}, popups: new Set() };
}
function rig(model = chromeModel(), runtimeOptions = {}) {
  const { tabs, groups, store } = model;
  const completion = new Set(), events = [], pushes = [], sent = []; let id = 0;
  const drop = () => { for (const g of [...groups.keys()]) if (![...tabs.values()].some(t => t.groupId === g)) groups.delete(g); };
  const holds = { get: undefined, send: undefined };
  const api = {
    webNavigation: { onCompleted: { addListener: l => completion.add(l), removeListener: l => completion.delete(l) } },
    storage: { local: { get: async k => structuredClone({ [k]: store[k] }), set: async v => { Object.assign(store, structuredClone(v)); } } },
    runtime: { getManifest: () => ({ version: '1.0.3' }), sendMessage: async m => { pushes.push(m.status); } },
    tabs: {
      create: async ({ url }) => { const tab = { id: model.nextTab++, url, windowId: model.focused, active: false }; tabs.set(tab.id, tab); for (const l of completion) l({ tabId: tab.id, frameId: 0, url }); return { ...tab }; },
      get: async tabId => { await holds.get?.(tabId); if (!tabs.has(tabId)) throw Error('No tab with id'); return { ...tabs.get(tabId) }; },
      group: async ({ tabIds, groupId, createProperties }) => {
        if (groupId !== undefined && !groups.has(groupId)) throw Error(`No group with id: ${groupId}.`);
        if (groupId === undefined && model.popups.has(createProperties?.windowId)) throw Error('Grouping is not supported by tabs in this window.');
        const g = groupId ?? ++model.nextGroup;
        if (groupId === undefined) groups.set(g, { id: g, windowId: createProperties?.windowId ?? model.focused, color: 'blue', title: '' });
        for (const tabId of tabIds) { tabs.get(tabId).groupId = g; tabs.get(tabId).windowId = groups.get(g).windowId; }
        drop(); return g;
      },
      ungroup: async ids => { for (const tabId of ids) delete tabs.get(tabId).groupId; drop(); },
      query: async q => [...tabs.values()].filter(t => q.groupId === undefined || t.groupId === q.groupId).map(t => ({ ...t })),
      remove: async tabId => { tabs.delete(tabId); drop(); }, update: async () => ({}),
    },
    windows: { get: async windowId => ({ id: windowId, type: model.popups.has(windowId) ? 'popup' : 'normal' }) },
    tabGroups: {
      query: async q => [...groups.values()].filter(g => q.windowId === undefined || g.windowId === q.windowId).map(g => ({ ...g })),
      update: async (g, props) => { if (!groups.has(g)) throw Error(`No group with id: ${g}.`); Object.assign(groups.get(g), props); return { ...groups.get(g) }; },
    },
    action: { setBadgeText: async () => {} },
    downloads: { search: async () => [] },
    debugger: { attach: async () => {}, detach: async () => {}, sendCommand: async (_s, method, params = {}) => {
      sent.push([method, params]);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
      if (method === 'Runtime.evaluate' && params.expression?.startsWith('globalThis.__murageTakeover?.')) return { result: { type: 'boolean', value: params.expression.includes('.arm(') } };
      if (params.expression === 'step') await holds.send?.promise;
      return { value: 'owned' };
    } },
  };
  const runtime = createBrowserExtensionRuntime(api, { uuid: () => 'profile_1', emit: e => events.push(e), commandTimeoutMs: 2000, presence: false, stepGapMs: 40, ...runtimeOptions });
  let seq = 0; const nonce = '1'.padStart(32, '0');
  const command = async (operation, params = {}, generation = 1, bindingId = 'a') => {
    const r = await runtime.handleRequest({ version: 1, type: 'command', id: `${nonce}_${++seq}`, bindingId, generation, operation, params });
    if (r.error) throw Object.assign(Error(r.error.code), { code: r.error.code }); return r.result;
  };
  const bind = (bindingId, botName, conversation, botColor = ORANGE, generation = 1) => command('bind', { profileId: 'profile_1', botName, approvedOrigins: [ORIGIN], panel: { ...(conversation ? { conversation } : {}), ...(botColor ? { botColor } : {}) } }, generation, bindingId);
  const boot = async () => { await runtime.initialize(); await runtime.connection(true); };
  const view = async bindingId => (await runtime.handlePanel({ action: 'status' })).bindings.find(b => b.bindingId === bindingId);
  // The owner's own tab, in front of its window.
  const own = (windowId = 7, url = `${ORIGIN}/shop`) => { const tab = { id: ++id + 900, url, windowId, active: true }; tabs.set(tab.id, tab); return tab.id; };
  // What the panel sends for one press: what it showed at that moment.
  const press = async (bindingId, tabId) => { const b = await view(bindingId); return { action: 'share', bindingId, tabId, generation: b.generation, conversation: b.conversation }; };
  const groupOf = tabId => { const g = groups.get(tabs.get(tabId)?.groupId); return g && { title: g.title, color: g.color, windowId: g.windowId }; };
  const shared = async bindingId => (await view(bindingId)).tabs.map(t => t.tabId);
  return { api, model, runtime, command, bind, boot, view, own, press, groupOf, shared, events, pushes, sent, holds, groups, tabs };
}
const started = async (model, options) => { const r = rig(model, options); await r.boot(); return r; };
const refusal = p => p.then(() => 'shared', e => e.code);

describe('R7: one tab group per chat, told apart by name and by colour', () => {
  it('two chats of one bot: two groups, each named with bot and chat, in two colours', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Sable', 'Trip to Lyon');
    expect([r.groupOf(1), r.groupOf(2)]).toEqual([{ title: 'Sable · Main chat', color: 'orange', windowId: 7 }, { title: 'Sable · Trip to Lyon', color: 'blue', windowId: 7 }]);
  });
  it('two bots with one colour: the second takes the next free one', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Ben', 'Bank');
    expect([r.groupOf(1).color, r.groupOf(2).color]).toEqual(['orange', 'blue']);
    expect(r.groupOf(2).title).toBe('Ben · Bank');
  });
  it('two chats that start at the same moment still get two groups and two colours', async () => {
    const r = await started(); await Promise.all([r.bind('a', 'Sable', 'Main chat'), r.bind('b', 'Sable', 'Trip to Lyon')]);
    expect([r.groupOf(1), r.groupOf(2)].map(g => g.title).sort()).toEqual(['Sable · Main chat', 'Sable · Trip to Lyon']);
    expect(new Set([r.groupOf(1).color, r.groupOf(2).color]).size).toBe(2);
  });
  it('the order goes on from the bot\'s own colour; the ninth group shares one, and the name tells it apart', async () => {
    const r = await started(); for (let i = 0; i < 9; i++) await r.bind(`c${i}`, 'Sable', `Chat ${i}`, '#a142f4');
    const all = [...r.groups.values()];
    expect(all.slice(0, 8).map(g => g.color)).toEqual(['purple', 'cyan', 'pink', 'yellow', 'red', 'orange', 'blue', 'green']);
    expect(all).toHaveLength(9); expect(new Set(all.map(g => g.title)).size).toBe(9); expect(all[8].color).not.toBe('grey');
    await r.bind('c9', 'Sable', 'Chat 9', '#a142f4');
    const counts = Object.values([...r.groups.values()].reduce((n, g) => ({ ...n, [g.color]: (n[g.color] ?? 0) + 1 }), {}));
    expect(Math.max(...counts)).toBe(2);
  });
  it('a group of another extension counts in its own window only', async () => {
    const near = chromeModel(); near.groups.set(5, { id: 5, windowId: 7, color: 'orange', title: 'Other' }); near.tabs.set(500, { id: 500, url: ORIGIN, windowId: 7, groupId: 5 });
    const far = chromeModel(); far.groups.set(5, { id: 5, windowId: 8, color: 'orange', title: 'Other' }); far.tabs.set(500, { id: 500, url: ORIGIN, windowId: 8, groupId: 5 });
    const a = await started(near), b = await started(far); await a.bind('a', 'Sable', 'Main chat'); await b.bind('a', 'Sable', 'Main chat');
    expect([a.groupOf(1).color, b.groupOf(1).color]).toEqual(['blue', 'orange']);
    expect(near.groups.get(5)).toEqual({ id: 5, windowId: 7, color: 'orange', title: 'Other' });
  });
  it('a group keeps its colour when its neighbour goes, when the bot is recoloured and over a restart of the worker', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Sable', 'Trip to Lyon');
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' });
    await r.command('status', { panel: { botColor: '#d01884' } }, 1, 'b');
    expect(r.groupOf(2).color).toBe('blue');
    await r.runtime.connection(false);
    const again = await started(r.model); expect(again.groupOf(2)).toEqual({ title: 'Sable · Trip to Lyon · paused', color: 'blue', windowId: 7 });
    await again.bind('c', 'Sable', 'New chat'); expect(again.groupOf(3).color).toBe('orange');
  });
  it('grey is for a stopped task: a grey bot gets a colour, and a group that cannot be dissolved says stopped, by name', async () => {
    const r = await started(); await r.bind('a', 'Cleo', 'Notes', '#5f6368');
    expect(['grey', undefined]).not.toContain(r.groupOf(1).color);
    r.api.tabs.ungroup = async () => { throw Error('gone'); };
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' });
    expect(r.groupOf(1)).toMatchObject({ title: 'Cleo · Notes · stopped', color: 'grey' });
  });
  it('paused and your turn stand behind the names; a chat without a name shows the bot alone; a new chat name is taken over', async () => {
    const r = await started(); await r.bind('a', 'Ben', 'Bank'); await r.bind('b', 'Ben');
    expect(r.groupOf(2).title).toBe('Ben');
    await r.command('status', { panel: { conversation: 'Savings' } }); expect(r.groupOf(1).title).toBe('Ben · Savings');
    await r.command('pause'); expect(r.groupOf(1).title).toBe('Ben · Savings · paused');
  });
  it('a long bot name and a long chat name both stay readable, and the state word is never cut', () => {
    const long = groupTitle({ botName: 'B'.repeat(80), conversation: 'C'.repeat(80), state: 'paused' });
    expect(long.length).toBeLessThanOrEqual(MAX_TITLE); expect(long).toMatch(/^B{8,}… · C{8,}… · paused$/);
    expect(groupTitle({ botName: 'Sable', conversation: 'C'.repeat(80), state: 'active' })).toMatch(/^Sable · C{20,}…$/);
  });
  it('a store written by 1.0.2, where two chats shared one group: and an earlier restart lost whose tab is whose: no chat keeps it', async () => {
    const model = chromeModel(); model.groups.set(42, { id: 42, windowId: 7, color: 'orange', title: 'Sable' }); model.tabs.set(1, { id: 1, url: ORIGIN, windowId: 7, groupId: 42 }); model.nextTab = 2; model.nextGroup = 42;
    const old = (id, conversation) => ({ id, botName: 'Sable', color: 'orange', generation: 1, state: 'active', approvedOrigins: [ORIGIN], tabs: [], groupId: 42, windowId: 7, botColor: ORANGE, conversation });
    model.store.murageBrowserState = { schema: 1, profileId: 'profile_1', retired: [], bindings: [old('a', 'Main chat'), old('b', 'Trip to Lyon')] };
    const r = await started(model); expect([model.groups.has(42), r.groupOf(1)]).toEqual([false, undefined]); await r.runtime.handlePanel({ action: 'resume', bindingId: 'b' });
    await r.bind('b', 'Sable', 'Trip to Lyon', ORANGE, 3);
    expect(r.groupOf(2)).toMatchObject({ title: 'Sable · Trip to Lyon' }); expect(r.groupOf(1)).toBeUndefined();
  });
  // 1.0.2 after a restart of its worker: tab 1 is from before it and on no list any more.
  for (const [what, records, kept] of [
    ['the other chat was stopped, so one record is left, naming no tab', [['b', 'Trip to Lyon', []]], []],
    ['both chats went on, each in a new tab', [['a', 'Main chat', [2]], ['b', 'Trip to Lyon', [3]]], [2]],
  ]) it(`a store written by 1.0.2: ${what}: no chat's name stays over a tab its record does not name`, async () => {
    const model = chromeModel(); model.groups.set(42, { id: 42, windowId: 7, color: 'orange', title: 'Sable' }); for (const id of [1, 2, 3]) model.tabs.set(id, { id, url: ORIGIN, windowId: 7, groupId: 42 }); model.nextTab = 4; model.nextGroup = 42;
    model.store.murageBrowserState = { schema: 1, profileId: 'profile_1', retired: [], bindings: records.map(([id, conversation, tabs]) => ({ id, botName: 'Sable', color: 'orange', generation: 1, state: 'active', approvedOrigins: [ORIGIN], tabs: tabs.map(tabId => ({ tabId, origin: ORIGIN })), groupId: 42, windowId: 7, botColor: ORANGE, conversation })) };
    await started(model); expect([...model.tabs.values()].filter(t => t.groupId !== undefined).map(t => t.id)).toEqual(kept);
  });
  it('a group that is gone (the owner dissolved it, Chrome was restarted) is made anew; the tab is not refused', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.api.tabs.ungroup([1]);
    const tab = r.own(); expect(await refusal(r.press('a', tab).then(p => r.runtime.handlePanel(p)))).toBe('shared');
    expect(r.groupOf(tab)).toEqual({ title: 'Sable · Main chat', color: 'orange', windowId: 7 });
  });
  it('a chat\'s first tab stays in the window it was opened in, whichever window is in front by then', async () => {
    const r = await started(), gate = deferred(); let n = 0; r.holds.get = () => ++n === 2 ? gate.promise : undefined;
    const bound = r.bind('a', 'Sable', 'Main chat'); await turns(); expect(n).toBe(2); r.model.focused = 8; gate.resolve(); await bound;
    expect([r.tabs.get(1).windowId, r.groupOf(1).windowId]).toEqual([7, 7]);
  });
  it('with Chrome\'s own word lists: one dot between the parts in every language, and your turn alone for a hand-over', async () => {
    const dir = new URL('../extensions/murage-browser/_locales/', import.meta.url);
    for (const locale of readdirSync(dir)) {
      const words = JSON.parse(readFileSync(new URL(`${locale}/messages.json`, dir), 'utf8')), i18n = { getMessage: key => words[key]?.message ?? '' };
      const word = key => words[key].message.replace(/^[\s·]+/, '');
      expect(groupTitle({ botName: 'Ben', conversation: 'Bank', state: 'paused' }, i18n), locale).toBe(`Ben · Bank · ${word('groupSuffixPaused')}`);
      expect(groupTitle({ botName: 'Ben', conversation: 'Bank', state: 'paused', yourTurn: true }, i18n), locale).toBe(`Ben · Bank · ${word('groupSuffixYourTurn')}`);
    }
  });
});

describe('a store write that never ends', () => {
  it('does not hold up the writes after it', async () => {
    const r = await started(undefined, { saveMs: 30, releaseTabMs: 30 }); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Sable', 'Trip to Lyon');
    const real = r.api.storage.local.set; let hung = false; r.api.storage.local.set = async v => { if (hung) return real(v); hung = true; return new Promise(() => {}); };
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); await r.runtime.handlePanel({ action: 'stop', bindingId: 'b' }); await wait(200);
    expect(r.model.store.murageBrowserState.bindings.map(x => [x.id, x.state])).toEqual([['a', 'stopped'], ['b', 'stopped']]);
  });
});

describe('R6: working only while a step runs', () => {
  const live = async options => { const r = await started(undefined, options); await r.bind('a', 'Sable', 'Main chat'); r.tabs.get(1).url = `${ORIGIN}/p`; await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/p` }); return r; };
  const step = r => r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: 1, navigationEpoch: 2 });
  it('a live task with a shared tab and nothing running is not working, and has not just finished', async () => {
    const r = await live(); expect(await r.view('a')).toMatchObject({ state: 'active', working: false }); expect(await r.view('a')).not.toHaveProperty('finishedAt');
  });
  it('working while the step is under way; when it ends the panel is told, with the time it ended', async () => {
    const r = await live(); r.holds.send = deferred(); const done = step(r); await turns();
    expect(await r.view('a')).toMatchObject({ working: true }); expect(r.pushes.at(-1).bindings[0].working).toBe(true);
    const before = Date.now(); r.holds.send.resolve(); await done; await wait(80);
    const b = r.pushes.at(-1).bindings[0]; expect(b.working).toBe(false); expect(b.finishedAt).toBeGreaterThanOrEqual(before); expect(b.finishedAt).toBeLessThanOrEqual(Date.now() - 30);
  });
  it('the browser commands of one step do not make the panel say finished in between', async () => {
    const r = await live({ stepGapMs: 400 }); const from = r.pushes.length; for (let i = 0; i < 4; i++) { await step(r); await wait(15); }
    expect(r.pushes.slice(from).map(s => s.bindings[0].working)).not.toContain(false); await wait(500); expect((await r.view('a')).working).toBe(false);
  });
  it('the app looking or binding is not a step', async () => {
    const r = await live(); const from = r.pushes.length; await r.command('status', { panel: { mode: 'task' } }); await r.bind('a', 'Sable', 'Main chat'); await wait(80);
    expect(r.pushes.slice(from).some(s => s.bindings[0].working)).toBe(false); expect(await r.view('a')).not.toHaveProperty('finishedAt');
  });
  it('one chat\'s step is not another chat\'s', async () => {
    const r = await live(); await r.bind('b', 'Sable', 'Trip to Lyon'); r.holds.send = deferred(); const done = step(r); await turns();
    expect([(await r.view('a')).working, (await r.view('b')).working]).toEqual([true, false]); r.holds.send.resolve(); await done;
  });
  it('after a Stop in the middle of a step neither working nor finished is said', async () => {
    const r = await live(); r.holds.send = deferred(); const done = step(r).catch(() => {}); await turns();
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); r.holds.send.resolve(); await done; await wait(80);
    expect(await r.view('a')).toMatchObject({ state: 'stopped', working: false }); expect(await r.view('a')).not.toHaveProperty('finishedAt');
  });
  it('the owner opening another page in a shared tab: the panel is told, and shows that site', async () => {
    const r = await started(); await r.command('bind', { profileId: 'profile_1', botName: 'Sable', approvedOrigins: [ORIGIN, 'https://other.test'] });
    await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/a` }); const from = r.pushes.length;
    await r.runtime.navigation({ tabId: 1, frameId: 0, url: 'https://other.test/x' });
    expect(r.pushes.slice(from).at(-1)?.bindings[0].tabs.map(t => t.origin)).toEqual(['https://other.test']);
  });
  it('the panel learns that the chat is at No limits', async () => {
    const r = await started(); await r.command('bind', { profileId: 'profile_1', botName: 'Sable', approvedOrigins: [ORIGIN], noLimits: true }); await r.bind('b', 'Ben', 'Bank');
    expect([(await r.view('a')).noLimits, (await r.view('b')).noLimits]).toEqual([true, undefined]);
  });
});

describe('R8: a tab goes only where Share was pressed', () => {
  const two = async () => { const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Sable', 'Trip to Lyon'); return r; };
  // Holds the first `n` reads of the tab until released.
  const holdReads = (r, tab, n = Infinity) => { const gate = deferred(); let left = n; r.holds.get = id => id === tab && left-- > 0 ? gate.promise : undefined; return gate; };
  it('the tab, chat and task shown at the press: shared there, and nowhere else', async () => {
    const r = await two(), tab = r.own(); await r.runtime.handlePanel(await r.press('b', tab));
    expect([await r.shared('a'), await r.shared('b')]).toEqual([[1], [2, tab]]);
  });
  it('two overlapping shares of one tab to two tasks: one gets it, the other is told', async () => {
    const r = await two(), tab = r.own(), p = [await r.press('a', tab), await r.press('b', tab)], gate = holdReads(r, tab);
    const both = p.map(x => refusal(r.runtime.handlePanel(x))); await turns(); gate.resolve();
    expect((await Promise.all(both)).sort()).toEqual(['share_changed', 'shared']);
    expect([...await r.shared('a'), ...await r.shared('b')].filter(id => id === tab)).toHaveLength(1);
  });
  for (const [name, act] of [['Stop', r => r.runtime.handlePanel({ action: 'stop', bindingId: 'a' })], ['Pause', r => r.runtime.handlePanel({ action: 'pause', bindingId: 'a' })], ['a lost connection', r => r.runtime.connection(false)], ['another tab in front', async r => { r.tabs.get(901).active = false; }],
    ['Pause and Resume', async r => { await r.runtime.handlePanel({ action: 'pause', bindingId: 'a' }); await r.runtime.handlePanel({ action: 'resume', bindingId: 'a' }); }]]) {
    for (const read of [1, 2]) it(`${name} during a share (read ${read} of the tab): nothing is shared`, async () => {
      const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), p = await r.press('a', tab), gate = deferred(); let n = 0;
      r.holds.get = id => id === tab && ++n === read ? gate.promise : undefined;
      const share = refusal(r.runtime.handlePanel(p)); await turns(); expect(n).toBe(read); await act(r); gate.resolve();
      expect(await share).toBe('share_changed'); expect(await r.shared('a')).not.toContain(tab); expect(r.groupOf(tab)).toBeUndefined();
    });
  }
  it('a press on a view that is out of date (older version, other chat, no version) shares nothing and asks nothing', async () => {
    const r = await two(), tab = r.own(7, 'https://other.test/x'), p = await r.press('a', tab), before = r.events.length;
    for (const wrong of [{ generation: 0 }, { generation: undefined }, { conversation: 'Trip to Lyon' }]) expect(await refusal(r.runtime.handlePanel({ ...p, ...wrong }))).toBe('share_changed');
    expect(await r.shared('a')).toEqual([1]); expect(r.events.slice(before)).toEqual([]);
  });
  it('a tab another live task has stays there, paused too; a stopped task holds no tab back from the next one', async () => {
    const r = await two(), tab = r.own(); await r.runtime.handlePanel(await r.press('a', tab));
    await r.runtime.handlePanel({ action: 'pause', bindingId: 'a' });
    expect(await refusal(r.runtime.handlePanel(await r.press('b', tab)))).toBe('tab_owned');
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' });
    expect(await refusal(r.runtime.handlePanel(await r.press('b', tab)))).toBe('shared');
    expect([(await r.shared('a')).includes(tab), await r.shared('b')]).toEqual([false, [2, tab]]);
  });
});

// ---- Round 2 ----
describe('a tab that is already shared, shared again', () => {
  // The marks the page itself carries: their names are the ones the runtime gave this tab.
  const marked = async () => {
    const r = await started(undefined, { presence: true, presenceRenewMs: 60000 }); await r.bind('a', 'Sable', 'Main chat'); r.tabs.get(1).url = `${ORIGIN}/p`; r.tabs.get(1).active = true;
    await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/p` });
    await r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: 1, navigationEpoch: 2 }); await turns();
    const name = kind => r.sent.filter(([m, p]) => m === 'Runtime.addBinding' && p.name.startsWith(`murage_${kind}_`)).at(-1)?.[1].name;
    return { ...r, mark: (kind, payload) => r.runtime.debuggerEvent({ tabId: 1 }, 'Runtime.bindingCalled', { name: name(kind), executionContextId: 7, payload }) };
  };
  for (const [kind, payload, state] of [['presence', 'stop', 'stopped'], ['presence', 'pause', 'paused'], ['takeover', 'pause', 'paused']]) it(`the page's own ${kind} mark still works: ${payload}`, async () => {
    const r = await marked(); await r.runtime.handlePanel(await r.press('a', 1)); await r.mark(kind, payload); expect((await r.view('a')).state).toBe(state);
  });
  it('nothing changes: same version and page number, no word to the app, nothing written, the step\'s page number still counts', async () => {
    const r = await marked(), before = await r.view('a'), told = r.events.length, stored = structuredClone(r.model.store);
    await r.runtime.handlePanel(await r.press('a', 1)); expect(await r.view('a')).toEqual(before); expect(r.events.slice(told)).toEqual([]); expect(r.model.store).toEqual(stored);
    await expect(r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: 1, navigationEpoch: 2 })).resolves.toBeTruthy();
  });
  it('two presses for one new tab at the same moment: one record', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), p = await r.press('a', tab);
    const [x, y] = await Promise.all([r.runtime.handlePanel(p), r.runtime.handlePanel(p)]); expect(x).toBe(y); expect(await r.shared('a')).toEqual([1, tab]);
  });
});

describe('Share is all or nothing', () => {
  const breaks = {
    'no group can be made': r => { const real = r.api.tabs.group; r.api.tabs.group = async o => { if (!r.broken) return real(o); throw Error('Tabs cannot be edited right now'); }; },
    'the save fails': r => { const real = r.api.storage.local.set; r.api.storage.local.set = async v => { if (!r.broken) return real(v); throw Error('disk full'); }; },
  };
  for (const [what, arm] of Object.entries(breaks)) {
    it(`${what}: the bot has no such tab, cannot use it, and the next press works`, async () => {
      const r = await started(); await r.bind('a', 'Sable', 'Main chat'); arm(r); const tab = r.own(); r.broken = true;
      expect(await refusal(r.runtime.handlePanel(await r.press('a', tab)))).not.toBe('shared');
      expect(await r.shared('a')).toEqual([1]); expect(r.groupOf(tab)).toBeUndefined();
      expect(await refusal(r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: tab, navigationEpoch: 1 }))).toBe('stale_document');
      r.broken = false; expect(await refusal(r.runtime.handlePanel(await r.press('a', tab)))).toBe('shared'); expect(await r.shared('a')).toEqual([1, tab]);
    });
    it(`${what}, with the tab of a stopped task: it stays where it was`, async () => {
      const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Sable', 'Trip to Lyon'); arm(r); const tab = r.own(); await r.runtime.handlePanel(await r.press('a', tab));
      await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); r.broken = true; expect(await refusal(r.runtime.handlePanel(await r.press('b', tab)))).not.toBe('shared');
      expect([await r.shared('a'), await r.shared('b')]).toEqual([[1, tab], [2]]);
    });
    it(`${what} for a chat's first tab: the task has no tab, and no blank tab is left behind`, async () => {
      const r = await started(); arm(r); await r.runtime.handlePanel({ action: 'status' }); const real = r.api.tabs.create; r.api.tabs.create = async o => { r.broken = true; return real(o); };
      expect(await refusal(r.bind('a', 'Sable', 'Main chat'))).not.toBe('shared'); expect(await r.shared('a')).toEqual([]); expect([...r.tabs.keys()]).toEqual([]);
    });
  }
  it('a tab that was alone in the owner\'s own group: the group comes back with its name and colour', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(); r.groups.set(5, { id: 5, windowId: 7, color: 'red', title: 'Mine', collapsed: true }); r.tabs.get(tab).groupId = 5;
    const real = r.api.storage.local.set; r.api.storage.local.set = async () => { throw Error('disk full'); };
    expect(await refusal(r.runtime.handlePanel(await r.press('a', tab)))).not.toBe('shared'); r.api.storage.local.set = real;
    expect(r.groups.get(r.tabs.get(tab).groupId)).toMatchObject({ title: 'Mine', color: 'red', collapsed: true, windowId: 7 });
  });
  it('while it is being saved the bot has no use of the tab; the owner\'s own group comes back when it fails', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(); r.groups.set(5, { id: 5, windowId: 7, color: 'red', title: 'Mine' }); r.tabs.get(tab).groupId = 5; r.tabs.set(800, { id: 800, url: ORIGIN, windowId: 7, groupId: 5 });
    const gate = deferred(), real = r.api.storage.local.set; r.api.storage.local.set = async () => { await gate.promise; throw Error('disk full'); };
    const share = refusal(r.runtime.handlePanel(await r.press('a', tab))); await turns(); expect(await r.shared('a')).toEqual([1]);
    gate.resolve(); expect(await share).not.toBe('shared'); r.api.storage.local.set = real; expect(r.groupOf(tab)).toMatchObject({ title: 'Mine', color: 'red' });
  });
  for (const [name, act] of [['Stop', 'stop'], ['Pause', 'pause']]) it(`${name} while the tab is being saved: nothing is shared`, async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), p = await r.press('a', tab), gate = deferred(), real = r.api.storage.local.set;
    r.api.storage.local.set = async v => { await gate.promise; return real(v); };
    const share = refusal(r.runtime.handlePanel(p)); await turns(); const ended = r.runtime.handlePanel({ action: act, bindingId: 'a' }); await turns(); gate.resolve(); await ended;
    expect(await share).toBe('share_changed'); expect(await r.shared('a')).toEqual([1]); expect(r.groupOf(tab)).toBeUndefined();
  });
  it('the page changes while the tab is being saved: the site that is there now counts', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), gate = deferred(), real = r.api.storage.local.set;
    r.api.storage.local.set = async v => { await gate.promise; return real(v); }; const share = refusal(r.runtime.handlePanel(await r.press('a', tab))); await turns();
    r.tabs.get(tab).url = 'https://private.test/x'; const moved = r.runtime.navigation({ tabId: tab, frameId: 0, url: 'https://private.test/x' }); gate.resolve(); await moved;
    expect(await share).toBe('site_denied'); expect(await r.shared('a')).toEqual([1]);
  });
  it('a stopped task\'s clean-up of the tab ends before the next task gets it', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.bind('b', 'Ben', 'Bank'); r.tabs.get(1).url = `${ORIGIN}/p`; r.tabs.get(1).active = true; await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/p` });
    await r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: 1, navigationEpoch: 2 });
    const gate = deferred(), order = []; r.api.debugger.detach = async () => { await gate.promise; order.push('let go'); };
    const stop = r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }), share = refusal(r.runtime.handlePanel(await r.press('b', 1))).then(x => { order.push(x); }); await turns(); gate.resolve(); await stop; await share;
    expect(order).toEqual(['let go', 'shared']); expect(r.groupOf(1)?.title).toBe('Ben · Bank');
  });
});

describe('the smaller findings of round 1', () => {
  it('a tab another live task has: refused before Murage is asked about the site', async () => {
    const r = await started(); await r.command('bind', { profileId: 'profile_1', botName: 'Ben', approvedOrigins: ['https://other.test'] }, 1, 'b'); await r.bind('a', 'Sable', 'Main chat');
    const tab = r.own(7, 'https://other.test/x'); await r.runtime.handlePanel(await r.press('b', tab)); const told = r.events.length;
    expect(await refusal(r.runtime.handlePanel(await r.press('a', tab)))).toBe('tab_owned'); expect(r.events.slice(told)).toEqual([]);
  });
  for (const act of ['pause', 'stop']) for (const read of [1, 2]) it(`${act} while a chat's first tab is looked up (${read}): the tab is not taken in`, async () => {
    const r = await started(), gate = deferred(); let n = 0; r.holds.get = () => ++n === read ? gate.promise : undefined;
    const bound = refusal(r.bind('a', 'Sable', 'Main chat')); await turns(); expect(n).toBe(read); await r.runtime.handlePanel({ action: act, bindingId: 'a' }); gate.resolve();
    expect(await bound).toBe('binding_inactive'); expect(await r.shared('a')).toEqual([]);
  });
  it('another page opened in a tab of a paused task: the panel is told at once, and shows that site; the app is not told', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/a` });
    await r.runtime.handlePanel({ action: 'pause', bindingId: 'a' }); const from = r.pushes.length, told = r.events.length;
    await r.runtime.navigation({ tabId: 1, frameId: 0, url: 'https://private.test/x?token=1' });
    expect(r.pushes.slice(from).at(-1)?.bindings[0].tabs.map(t => [t.site, t.title ?? ''])).toEqual([['private.test', '']]);
    expect(r.events.slice(told)).toEqual([]); expect(JSON.stringify(await r.command('status', {}, 2))).not.toContain('private.test'); expect(JSON.stringify(r.model.store)).not.toContain('private.test');
  });
  it('a dissolved group gives its colour back', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.api.tabs.ungroup([1]); await r.bind('b', 'Sable', 'Trip to Lyon'); expect(r.groupOf(2).color).toBe('orange');
  });
  it('the colour is in the first record that names the group', async () => {
    const r = await started(), writes = [], real = r.api.storage.local.set; r.api.storage.local.set = async v => { writes.push(structuredClone(v.murageBrowserState)); return real(v); };
    await r.bind('a', 'Sable', 'Main chat'); const first = writes.find(w => w?.bindings[0]?.groupId !== undefined); expect(first.bindings[0]).toMatchObject({ groupId: 42, groupColor: 'orange' });
  });
  it('a colour chosen later (the bot\'s own colour came in with a status) is saved too', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat', ''); await r.command('status', { panel: { botColor: '#1a73e8' } }); await turns();
    expect(r.groupOf(1).color).toBe('blue'); expect(r.model.store.murageBrowserState.bindings[0].groupColor).toBe('blue');
  });
  for (const how of ['Stop after the restart', 'stopped before it']) it(`a group left by a restart: ${how} dissolves it, old tabs too`, async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); r.tabs.get(1).url = ORIGIN;
    if (how === 'stopped before it') { const s = r.model.store.murageBrowserState.bindings[0]; s.state = 'stopped'; }
    const again = await started(r.model); if (how !== 'stopped before it') { await again.runtime.handlePanel({ action: 'resume', bindingId: 'a' }); const tab = again.own(); await again.bind('a', 'Sable', 'Main chat', ORANGE, 3); await again.runtime.handlePanel(await again.press('a', tab)); await again.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); }
    expect([...r.model.groups.values()]).toEqual([]);
  });
  it('the 1.0.2 update: the other chat\'s old tabs leave the group that keeps the first chat\'s name', async () => {
    const model = chromeModel(); model.groups.set(42, { id: 42, windowId: 7, color: 'orange', title: 'Sable' }); for (const id of [1, 2]) model.tabs.set(id, { id, url: ORIGIN, windowId: 7, groupId: 42 }); model.nextTab = 3; model.nextGroup = 42;
    const old = (id, conversation, tabId) => ({ id, botName: 'Sable', color: 'orange', generation: 1, state: 'active', approvedOrigins: [ORIGIN], tabs: [{ tabId, navigationEpoch: 1, origin: ORIGIN, url: ORIGIN }], groupId: 42, windowId: 7, botColor: ORANGE, conversation });
    model.store.murageBrowserState = { schema: 1, profileId: 'profile_1', retired: [], bindings: [old('a', 'Main chat', 1), old('b', 'Trip to Lyon', 2)] };
    const r = await started(model); expect([r.groupOf(1)?.title, r.groupOf(2)]).toEqual(['Sable · Main chat · paused', undefined]);
  });
  it('a record that cannot be read back leaves no group with a live name', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); r.model.store.murageBrowserState.bindings[0].approvedOrigins = 'broken';
    await started(r.model); expect([...r.model.groups.values()]).toEqual([]);
  });
  it('a stopped task takes only its own group apart, not one the owner made', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(); await r.runtime.handlePanel(await r.press('a', tab)); r.groups.set(5, { id: 5, windowId: 7, color: 'red', title: 'Mine' }); r.tabs.get(tab).groupId = 5;
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); expect([r.groupOf(1), r.groupOf(tab)?.title]).toEqual([undefined, 'Mine']);
  });
});

describe('the title of a shared tab, for the panel only', () => {
  const titled = async title => { const r = await started(); await r.bind('a', 'Sable', 'Main chat'); await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/a?key=hunter2` }); Object.assign(r.tabs.get(1), { url: `${ORIGIN}/a?key=hunter2`, title }); await r.runtime.titled?.(1, title); return r; };
  it('page title and site; never sent to the app and never stored', async () => {
    const r = await titled('Orders'); expect(r.pushes.at(-1).bindings[0].tabs[0]).toMatchObject({ title: 'Orders', site: 'allowed.test' });
    expect(JSON.stringify([r.events, await r.command('status'), r.model.store])).not.toContain('Orders');
  });
  it('a shared tab brings its title; a new page drops the old one; the same page under a new address keeps it', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(); r.tabs.get(tab).title = 'Basket'; await r.runtime.handlePanel(await r.press('a', tab));
    const title = async () => (await r.view('a')).tabs.find(t => t.tabId === tab).title; expect(await title()).toBe('Basket');
    await r.runtime.navigation({ tabId: tab, frameId: 0, url: `${ORIGIN}/shop#2` }, true); expect(await title()).toBe('Basket');
    await r.runtime.navigation({ tabId: tab, frameId: 0, url: `${ORIGIN}/pay` }); expect(await title()).toBeUndefined();
  });
  for (const [given, shown] of [['allowed.test/a?key=hunter2', undefined], ['https://allowed.test/a?key=hunter2', undefined], ['Reset https://x.test/r?t=abc now', 'Reset now'], ['localhost:3000/a?key=1', undefined], ['Login sk-ant-api03-' + 'aB3'.repeat(12), 'Login'],
    ['Key ghp_' + 'aB3d'.repeat(9), 'Key'], ['Session 9f24bc867d944e93942fb5d83a76b7ce9f24', 'Session'], ['Login password=hunter2xyz', 'Login password='], ['AC/DC \u202e tour\n 2026', 'AC/DC tour 2026'], ['Invoice 114', 'Invoice 114'], ['Donaudampfschifffahrtsgesellschaftskapitän', 'Donaudampfschifffahrtsgesellschaftskapitän'], ['allowed.test', undefined]]) it(`title ${JSON.stringify(given.slice(0, 40))}: ${shown ?? 'the site alone'}`, async () => {
    const r = await titled(given); expect((await r.view('a')).tabs[0].title).toBe(shown);
  });
});

// ---- Round 3 ----
const SECRET = `${ORIGIN}/signin?code=hunter2`;
// Holds the store's answer to the next write until released; `writes` keeps everything that was handed to it.
const holdSave = r => { const gate = deferred(), writes = [], real = r.api.storage.local.set; r.api.storage.local.set = async v => { writes.push(structuredClone(v)); await gate.promise; return real(v); }; return { ...gate, writes }; };
describe('the last look before the tab goes in', () => {
  it('another tab in front while Share is saving: nothing is shared, the app hears nothing, and the panel says what to do', async () => {
    const words = JSON.parse(readFileSync(new URL('../extensions/murage-browser/_locales/en/messages.json', import.meta.url), 'utf8'));
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), other = r.own(); r.tabs.get(other).active = false;
    const panel = createController({ send: m => r.runtime.handlePanel(m).then(result => ({ result }), e => ({ error: e.code })), extensionId: 'me' });
    panel.setTab(tab); await panel.refresh(); const told = r.events.length, save = holdSave(r), pressed = panel.share(); await turns(); expect(save.writes).toHaveLength(1);
    r.tabs.get(tab).active = false; r.tabs.get(other).active = true; panel.setTab(other); save.resolve(); await pressed;
    expect(await r.shared('a')).toEqual([1]); expect(r.groupOf(tab)).toBeUndefined(); expect(r.events.slice(told)).toEqual([]);
    expect(words[panel.view().feedback]?.message).toBe('That tab was not shared. Press Share again.');
  });
  it('another tab in front at the very last read: nothing is shared', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), p = await r.press('a', tab), gate = deferred(); let n = 0;
    r.holds.get = id => id === tab && ++n === 3 ? gate.promise : undefined; const share = refusal(r.runtime.handlePanel(p)); await turns(); expect(n).toBe(3);
    r.tabs.get(tab).active = false; gate.resolve(); expect(await share).toBe('share_changed'); expect(await r.shared('a')).toEqual([1]);
  });
});

describe('a tab in a pop-up window (a sign-in window), which takes no group', () => {
  const POPUP = 20;
  // A pop-up the page in the bot's tab opens, as Chrome reports it.
  const opened = async (r, url = SECRET) => { const id = r.own(POPUP, url); r.model.popups.add(POPUP); await r.runtime.navigationTarget({ tabId: id, sourceTabId: 1, sourceFrameId: 0, url }); return { id, shown: () => r.runtime.navigation({ tabId: id, frameId: 0, url }) }; };
  const live = async () => { const r = await started(); await r.bind('a', 'Sable', 'Main chat'); r.tabs.get(1).url = `${ORIGIN}/p`; await r.runtime.navigation({ tabId: 1, frameId: 0, url: `${ORIGIN}/p` }); return r; };
  const said = r => r.events.filter(e => e.data?.kind === 'tab_opened').map(e => e.data.adopted);
  for (const [name, before] of [['a chat with a group', async () => {}], ['a chat whose group is gone', r => r.api.tabs.ungroup([1])]]) it(`${name}: the bot gets it and can use it, the panel shows it as shared, it stays in its window without a group`, async () => {
    const r = await live(); await before(r); const pop = await opened(r), group = r.groupOf(1); await pop.shown();
    expect(said(r)).toEqual([true]); expect((await r.view('a')).tabs.find(t => t.tabId === pop.id)).toMatchObject({ site: 'allowed.test' });
    expect(r.tabs.get(pop.id).windowId).toBe(POPUP); expect([r.groupOf(pop.id), r.groupOf(1)]).toEqual([undefined, group]);
    await expect(r.command('cdp', { method: 'Runtime.evaluate', params: { expression: 'step' }, tabId: pop.id, navigationEpoch: 1 })).resolves.toBeTruthy();
    expect(r.model.store.murageBrowserState.bindings[0].tabs.map(t => t.tabId)).toEqual([1, pop.id]);
    await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' }); expect([...r.groups.values()]).toEqual([]);
  });
  it('the owner presses Share in one: shared, without a group; the next ordinary tab still gets one', async () => {
    const r = await live(); await r.api.tabs.ungroup([1]); r.model.popups.add(POPUP); const pop = r.own(POPUP), tab = r.own();
    expect(await refusal(r.runtime.handlePanel(await r.press('a', pop)))).toBe('shared'); expect(await refusal(r.runtime.handlePanel(await r.press('a', tab)))).toBe('shared');
    expect(await r.shared('a')).toEqual([1, pop, tab]); expect([r.groupOf(pop), r.groupOf(tab)?.title, r.tabs.get(pop).windowId]).toEqual([undefined, 'Sable · Main chat', POPUP]);
  });
  // Only the group may be missing.
  for (const [name, url, act] of [['a site that is not approved', 'https://denied.test/x'], ['Pause while it is being saved', SECRET, r => r.runtime.handlePanel({ action: 'pause', bindingId: 'a' })], ['another site by the time it is saved', SECRET, (r, id) => { r.tabs.get(id).url = 'https://denied.test/x'; }],
    ['a save that fails', SECRET, r => { r.api.storage.local.set = async () => { throw Error('disk full'); }; }]]) it(`${name}: the bot does not get it, and it stays where it is`, async () => {
    const r = await live(), pop = await opened(r, url); let ended; if (name === 'a save that fails') act(r);
    const save = holdSave(r), shown = pop.shown(); await turns(); if (act && name !== 'a save that fails') ended = act(r, pop.id); await turns(); save.resolve(); await shown; await ended;
    expect(said(r)).toEqual([false]); expect(await r.shared('a')).not.toContain(pop.id); expect([r.tabs.get(pop.id).windowId, r.groupOf(pop.id)]).toEqual([POPUP, undefined]);
  });
});

describe('what the store keeps of a tab on its way in', () => {
  it('its number and its site, never its address, whether it is refused or the browser ends in between', async () => {
    const r = await started(); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(7, SECRET), p = await r.press('a', tab), save = holdSave(r), share = refusal(r.runtime.handlePanel(p)); await turns();
    const kept = save.writes[0].murageBrowserState.bindings[0].tabs.find(t => t.tabId === tab); expect(kept).toMatchObject({ tabId: tab, origin: ORIGIN });
    r.tabs.get(tab).active = false; save.resolve(); expect(await share).toBe('share_changed'); await turns();
    expect(JSON.stringify([save.writes, r.model.store])).not.toMatch(/hunter2|signin/); expect(r.model.store.murageBrowserState.bindings[0].tabs.map(t => t.tabId)).toEqual([1]);
  });
  it('a store that never answers: the tab is refused after a while, and Stop still works', async () => {
    const r = await started(undefined, { saveMs: 60, releaseTabMs: 60 }); await r.bind('a', 'Sable', 'Main chat'); const tab = r.own(), p = await r.press('a', tab); holdSave(r);
    expect(await Promise.race([refusal(r.runtime.handlePanel(p)), wait(1500).then(() => 'still waiting')])).toBe('persistence_failed'); expect(await r.shared('a')).toEqual([1]);
    expect((await r.runtime.handlePanel({ action: 'stop', bindingId: 'a' })).state).toBe('stopped');
  });
});
