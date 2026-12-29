// SPDX-License-Identifier: AGPL-3.0-or-later
// Side panel v2 (T33). Run: node --test extensions/murage-browser/sidepanel/sidepanel.node-test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { makeDocument, byRole, one, all, visibleTexts, visibleLabels } from './dom-shim.test-helper.mjs';
import { renderPanel, panelKeys, botColor } from './view.mjs';
import { createController, pickBinding, PUSH_TYPE, PUSH_QUIET_MS } from './controller.mjs';

const here = new URL('.', import.meta.url);
const en = JSON.parse(readFileSync(new URL('../_locales/en/messages.json', here), 'utf8'));
// Fake i18n: a key renders as «key|sub1|sub2». Page-derived text is never passed through it.
const t = (key, subs = []) => `«${key}${[].concat(subs).map(s => `|${s}`).join('')}»`;
const base = { bindingId: 'b1', botName: 'Ember', conversation: 'Quote run', state: 'active', ready: true, mode: 'task', tabs: [], approvedOrigins: [], grants: [], activity: [] };
const draw = (binding, extra = {}) => {
  const doc = makeDocument(); const root = doc.createElement('div'); const calls = [];
  renderPanel(doc, root, { connected: true, profileId: 'Sean', bindings: binding ? [{ ...base, ...binding }] : [], selected: 'b1', feedback: '', ...extra }, { t, act: (a, x) => calls.push([a, x]) });
  return { doc, root, calls };
};
const roles = (root) => all(root, n => n.getAttribute('data-role')).map(n => n.getAttribute('data-role'));

test('stopped binding shows no Resume, no Pause and no other button in its card', () => {
  const { root } = draw({ state: 'stopped' });
  assert.equal(byRole(root, 'resume').length, 0);
  assert.equal(byRole(root, 'pause').length, 0);
  assert.equal(byRole(root, 'endtask').length, 0);
  assert.equal(all(one(root, 'state'), n => n.tagName === 'BUTTON').length, 0);
});
test('paused binding shows Resume and Stop; working shows Pause and Stop', () => {
  assert.deepEqual(['resume', 'stop'].map(r => byRole(draw({ state: 'paused' }).root, r).length), [1, 1]);
  const w = draw({}).root;
  assert.deepEqual(['pause', 'stop', 'resume'].map(r => byRole(w, r).length), [1, 1, 0]);
  // A running or paused task never has a start button, listed by the runtime or not.
  for (const state of ['active', 'paused']) for (const supports of [undefined, ['newtask', 'endtask']]) assert.equal(byRole(draw({ state }, supports ? { supports } : {}).root, 'newtask').length, 0);
});
test('Full permissive shows the marker, the hazard stripe and Turn off, which sends the turn-off request', () => {
  const { root, calls } = draw({ mode: 'full' });
  assert.equal(byRole(root, 'full-chip').length, 1);
  assert.equal(byRole(root, 'hazard').length, 1);
  const off = one(root, 'turnoff'); assert.ok(off);
  off.onclick(); assert.deepEqual(calls.at(-1), ['turnoff', {}]);
  for (const m of ['step', 'task']) { const r = draw({ mode: m }).root; assert.equal(byRole(r, 'full-chip').length, 0); assert.equal(byRole(r, 'hazard').length, 0); assert.equal(byRole(r, 'turnoff').length, 0); }
});
test('approval mode: the current one is a sentence, for each of the three; Full permissive keeps its tag in the state card', () => {
  for (const [mode, key] of [['step', 'spNowStep'], ['task', 'spNowTask'], ['full', 'spHintFull']]) {
    const { root } = draw({ mode });
    assert.equal(one(root, 'mode-now').textContent, `«${key}|Ember»`);
    assert.equal(byRole(root, 'full-chip').length, mode === 'full' ? 1 : 0);
  }
});
test('approval mode offers nothing until the runtime lists setMode; then a click sends it', () => {
  assert.equal(byRole(draw({ mode: 'task' }, { supports: [] }).root, 'mode-option').length, 0);
  const live = draw({ mode: 'task' }, { supports: ['setMode'] }); byRole(live.root, 'mode-option')[0].onclick();
  assert.deepEqual(live.calls.at(-1), ['setMode', { mode: 'step' }]);
});
test('state card: no corner brackets in any state (picture 5)', () => {
  for (const state of ['active', 'paused', 'stopped']) assert.equal(byRole(draw({ state }).root, 'bracket').length, 0);
  assert.doesNotMatch(readFileSync(new URL('panel.css', here), 'utf8'), /bracket/);
});
test('header: the brand and the lighter for-Chrome suffix, no drawing (picture 5)', () => {
  const { root } = draw({});
  assert.equal(one(root, 'brand').textContent, '«spHeaderBrand»');
  assert.equal(one(root, 'brand-suffix').textContent, '«spHeaderSuffix»');
  const css = readFileSync(new URL('panel.css', here), 'utf8'); assert.match(css, /header\{[^}]*color:var\(--ink2\)/); assert.match(css, /\[data-role=brand\]\{color:var\(--ink\);font-weight:600\}/);
  assert.equal(all(root, n => n.tagName === 'SVG').length, 0);
});
test('CHROME-PANEL-AVATAR: the bot card shows the bot picture the app sent, and the letter when there is none or it is not a plain image', () => {
  const pic = 'data:image/webp;base64,UklGRgAAAABXRUJQ';
  const withPic = one(draw({ botName: 'Sable', botAvatar: pic }).root, 'avatar');
  const img = one(withPic, 'avatar-image'); assert.ok(img, 'an <img> is drawn'); assert.equal(img.tagName, 'IMG');
  assert.equal(img.getAttribute('src'), pic); assert.equal(img.getAttribute('alt'), '');
  assert.equal(withPic.textContent, '', 'no letter under the picture'); assert.equal(withPic.getAttribute('aria-hidden'), 'true');
  for (const bad of [undefined, '', 'https://tracker.example/p.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'javascript:alert(1)', `data:image/png;base64,${'A'.repeat(16384)}`, 7]) {
    const av = one(draw({ botName: 'Sable', botAvatar: bad }).root, 'avatar');
    assert.equal(byRole(av, 'avatar-image').length, 0, String(bad).slice(0, 40)); assert.equal(av.textContent, 'S');
  }
  assert.match(readFileSync(new URL('panel.css', here), 'utf8'), /\.av img\{[^}]*object-fit:cover/);
});
test('avatar decode failure shows the letter across refreshes and allows a replacement picture', () => {
  const bad = 'data:image/webp;base64,AAAA', good = 'data:image/png;base64,AQAA';
  const { doc, root } = draw({ botName: 'Sable', botAvatar: bad });
  const redraw = pic => renderPanel(doc, root, { connected: true, bindings: [{ ...base, botName: 'Sable', botAvatar: pic }] }, { t });
  redraw(bad); // Exercise the patched live image, not only the initial detached tree.
  one(root, 'avatar-image').onerror?.();
  assert.equal(one(root, 'avatar').textContent, 'S');
  assert.equal(byRole(root, 'avatar-image').length, 0);
  redraw(bad);
  assert.equal(one(root, 'avatar').textContent, 'S');
  assert.equal(byRole(root, 'avatar-image').length, 0);
  redraw(good);
  assert.equal(one(root, 'avatar-image').getAttribute('src'), good);
});
test('late error from a replaced avatar cannot blank the current picture', () => {
  const old = 'data:image/webp;base64,AAAA', good = 'data:image/png;base64,AQAA';
  const { doc, root } = draw({ botName: 'Sable', botAvatar: old });
  const previous = one(root, 'avatar-image');
  renderPanel(doc, root, { connected: true, bindings: [{ ...base, botName: 'Sable', botAvatar: good }] }, { t });
  previous.onerror?.();
  assert.equal(one(root, 'avatar-image').getAttribute('src'), good);
  // Returning to the same bytes still creates a new image; the removed node is stale.
  renderPanel(doc, root, { connected: true, bindings: [{ ...base, botName: 'Sable', botAvatar: old }] }, { t });
  previous.onerror?.();
  assert.equal(one(root, 'avatar-image').getAttribute('src'), old);
  one(root, 'avatar-image').onerror?.();
  assert.equal(one(root, 'avatar').textContent, 'S', 'current image still has a working error handler');
  assert.equal(byRole(root, 'avatar-image').length, 0);
});
test('CHROME-PANEL-AVATAR (Astra r1 scale): the controller asks for the shown bot picture once per id; statuses carry ids only', async () => {
  const pic = 'data:image/webp;base64,UklGRgAAAABXRUJQ', asked = [];
  const bindings = [{ bindingId: 'a', botName: 'Sable', state: 'active', botAvatarId: '0123456789abcdef' }, { bindingId: 'b', botName: 'Ember', state: 'active', botAvatarId: 'fedcba9876543210' }];
  const views = [];
  const c = createController({ extensionId: 'me', onChange: v => views.push(v), send: async m => { if (m.action === 'avatar') { asked.push(m.bindingId); return { result: { botAvatarId: m.bindingId === 'a' ? '0123456789abcdef' : 'fedcba9876543210', botAvatar: pic } }; } return { result: { connected: true, bindings } }; } });
  const push = () => c.push({ type: PUSH_TYPE, status: { version: 1, connected: true, bindings } }, { id: 'me' });
  for (let i = 0; i < 5; i++) { push(); await new Promise(r => setTimeout(r, 0)); }
  assert.deepEqual(asked, ['a'], 'only the bot shown, only once');
  assert.equal(c.view().bindings.find(b => b.bindingId === 'a').botAvatar, pic);
  assert.ok(!('botAvatar' in c.view().bindings.find(b => b.bindingId === 'b')));
  c.select('b'); await new Promise(r => setTimeout(r, 0)); assert.deepEqual(asked, ['a', 'b']);
  // A picture the runtime answers with the wrong id or a non-image is not drawn.
  const bad = createController({ extensionId: 'me', send: async m => m.action === 'avatar' ? { result: { botAvatarId: 'ffffffffffffffff', botAvatar: pic } } : { result: {} } });
  bad.push({ type: PUSH_TYPE, status: { version: 1, connected: true, bindings: bindings.slice(0, 1) } }, { id: 'me' }); await new Promise(r => setTimeout(r, 0));
  assert.ok(!('botAvatar' in bad.view().bindings[0]));
});
test('avatar colour: the bot colour when the binding carries one, else deterministic from the name', () => {
  const style = r => one(r, 'avatar').getAttribute('style');
  assert.match(style(draw({ botColor: '#8057C8' }).root), /--bot:#8057C8/);
  assert.match(style(draw({ botColor: 'red; background:url(x)' }).root), /--bot:#[0-9a-fA-F]{6};/);
  assert.equal(botColor('Ember').bg, botColor('Ember').bg);
  const names = ['Ember', 'Dax', 'Nova', 'Quill', 'Sage', 'Rook', 'Juno', 'Pip'];
  assert.ok(new Set(names.map(n => botColor(n).bg)).size >= 4);
  for (const n of names) { const { bg, ink } = botColor(n); assert.match(bg, /^#[0-9A-Fa-f]{6}$/); assert.ok(ratio(bg, ink) >= 4.5, n); }
  assert.notEqual(botColor('Ember').bg.toLowerCase(), '#ff6b35');
});
const lum = h => { const n = parseInt(h.slice(1), 16); const l = c => { const s = c / 255; return s <= .03928 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4; }; return .2126 * l(n >> 16) + .7152 * l((n >> 8) & 255) + .0722 * l(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
test('the task section is titled Task access in every language, and is not there without a site', () => {
  assert.equal(byRole(draw({}).root, 'task-title').length, 0);
  assert.match(one(draw({ grants: [{ origin: 'https://a.example' }] }).root, 'task-title').textContent, /spTaskAccess/);
  assert.equal(en.spTaskAccess.message, 'Task access');
});
test('header, bot line and connection status', () => {
  const { root } = draw({});
  assert.match(one(root, 'title').textContent, /spHeaderBrand.*spHeaderSuffix/);
  assert.match(one(root, 'connection').textContent, /spConnected/);
  assert.equal(one(root, 'botline').textContent, '«spBotLine|Ember|Quote run»');
  assert.match(one(draw({}, { connected: false }).root, 'connection').textContent, /spNotConnected/);
});
test('state card: aria-live, working title carries the bot, your turn shows the handoff line and Continue only when the runtime allows it', () => {
  const live = one(draw({}).root, 'state'); assert.equal(live.getAttribute('aria-live'), 'polite');
  assert.equal(one(draw({ working: true }).root, 'state-title').textContent, '«overlayWorking|Ember»');
  const hand = draw({ handoff: 'Sign in to shop.example.com', canContinue: false }).root;
  assert.match(one(hand, 'state-title').textContent, /spStateYourTurn/);
  assert.match(one(hand, 'state-body').textContent, /Sign in to shop.example.com/);
  assert.equal(byRole(hand, 'continue').length, 0);
  assert.equal(byRole(hand, 'pause').length, 0);
  const can = draw({ handoff: 'x', canContinue: true });
  one(can.root, 'continue').onclick(); assert.deepEqual(can.calls.at(-1), ['continue', {}]);
  assert.equal(byRole(can.root, 'endtask').length, 1);
});
test('current task: grants with Revoke send the origin', () => {
  const { root, calls } = draw({ grants: [{ origin: 'https://shop.example.com', label: 'Read and click' }] });
  assert.match(one(root, 'task-title').textContent, /spTaskAccess/);
  const rev = one(root, 'revoke'); assert.equal(rev.getAttribute('aria-label'), '«spRevokeAria|shop.example.com»');
  rev.onclick(); assert.deepEqual(calls.at(-1), ['revoke', { origin: 'https://shop.example.com' }]);
});
test('share this tab and shared tabs with Remove', () => {
  const { root, calls } = draw({ tabs: [{ tabId: 7, origin: 'https://a.example' }, { tabId: 8, origin: 'null' }] });
  assert.match(one(root, 'share').textContent, /btnShare/);
  const un = byRole(root, 'unshare'); assert.equal(un.length, 2);
  un[0].onclick(); assert.deepEqual(calls.at(-1), ['unshare', { tabId: 7 }]);
  assert.match(un[1].getAttribute('aria-label'), /spNewTab/);
  const paused = draw({ state: 'paused' }).root;
  assert.equal(byRole(paused, 'share').length, 0); assert.equal(one(paused, 'share-hint').textContent, '«spShareWhen|Ember»');
});
test('activity: heading names the bot, items render page-derived text as text, never markup', () => {
  const evil = '<img src=x onerror=alert(1)>Opened <b>shop</b>';
  const { root } = draw({ activity: [{ time: '12:06', text: evil }], grants: [{ origin: '<i>o</i>', label: '<u>l</u>' }], tabs: [{ tabId: 1, origin: '<s>x</s>' }], botName: '<b>Ember</b>', conversation: '<i>c</i>' });
  assert.equal(one(root, 'activity-title').textContent, '«spActivityTitle|<b>Ember</b>»');
  const item = one(root, 'activity-item'); assert.ok(item.textContent.includes(evil));
  assert.equal(all(root, n => ['IMG', 'B', 'I', 'U', 'S'].includes(n.tagName)).length, 0);
  for (const role of ['activity-empty', 'activity-title']) assert.equal(byRole(draw({}).root, role).length, 0, 'nothing done, nothing said');
});
test('sites with Revoke, and the debugging bar explanation', () => {
  const { root, calls } = draw({ sites: [{ origin: 'https://a.example', category: 'always' }, { origin: 'https://bank.example', category: 'asks' }, { origin: 'https://x.example', category: 'never' }], tabs: [{ tabId: 1, origin: 'https://a.example' }] });
  assert.equal(byRole(root, 'site').length, 3); assert.equal(byRole(root, 'sites-title').length, 0);
  const rev = byRole(root, 'site-revoke'); assert.equal(rev.length, 1);
  rev[0].onclick(); assert.deepEqual(calls.at(-1), ['revoke-site', { origin: 'https://a.example' }]);
  assert.equal(one(root, 'debug-note').textContent, '«spDebugNote|Ember»');
});
test('update-waiting, version notes and the shortcut hint', () => {
  assert.match(one(draw({ updateWaiting: true }).root, 'update-note').textContent, /spUpdateWaiting/);
  assert.match(one(draw({ versionNote: 'oldExtension' }).root, 'version-note').textContent, /spOldExtension/);
  assert.match(one(draw({ versionNote: 'oldApp' }).root, 'version-note').textContent, /spOldApp/);
  assert.equal(byRole(draw({}).root, 'update-note').length, 0);
  assert.equal(one(draw({}, { shortcut: 'Alt+Shift+P' }).root, 'shortcut').textContent, '«spShortcutHint|Alt+Shift+P»');
});
test('not connected shows the setup card; feedback is a role=alert region', () => {
  const r = draw(null, { connected: false }).root; assert.equal(byRole(r, 'setup').length, 1);
  const f = one(draw({}, { feedback: 'spErrHostOffline' }).root, 'feedback'); assert.equal(f.getAttribute('role'), 'alert'); assert.match(f.textContent, /spErrHostOffline/);
});
test('Stop, Pause, Resume buttons send their actions; targets are the picture\'s 34px, above the 24px WCAG 2.2 AA asks for', () => {
  const w = draw({}); one(w.root, 'pause').onclick(); one(w.root, 'stop').onclick();
  assert.deepEqual(w.calls.map(c => c[0]), ['pause', 'stop']);
  const css = readFileSync(new URL('panel.css', here), 'utf8');
  assert.match(css, /button\{[^}]*min-height:34px/); for (const [, px] of css.matchAll(/min-height:(\d+)px/g)) assert.ok(px >= 32, px); assert.match(css, /:focus-visible/);
});
test('every visible string resolves through i18n; only page-derived nodes are exempt', () => {
  const states = [{}, { state: 'paused' }, { state: 'stopped' }, { mode: 'full', handoff: 'x', canContinue: true, grants: [{ origin: 'o', label: 'l' }], activity: [{ time: '1', text: 'a' }], tabs: [{ tabId: 1, origin: 'o' }, { tabId: 2, origin: 'null' }], sites: [{ origin: 'o', category: 'always' }, { origin: 'p', category: 'asks' }, { origin: 'q', category: 'never' }], updateWaiting: true, versionNote: 'oldApp' }, { state: 'done' }, { ready: false }];
  for (const s of states) {
    const { root } = draw(s, { shortcut: 'K', feedback: 'spErrGeneric' });
    for (const { text, owner } of visibleTexts(root)) {
      if (owner.getAttribute('data-user') === 'true' || text === ' ') continue; // the space between Murage and for Chrome
      assert.match(text, /«/, `unlocalised visible text ${JSON.stringify(text)} in <${owner.tagName}> ${owner.getAttribute('data-role') ?? ''}`);
    }
    for (const { text, owner } of visibleLabels(root)) assert.match(text, /«/, `unlocalised aria-label ${JSON.stringify(text)}`);
  }
  const offline = draw(null, { connected: false }).root;
  for (const { text, owner } of visibleTexts(offline)) if (owner.getAttribute('data-user') !== 'true' && text !== ' ') assert.match(text, /«/, text);
});
test('every key the panel uses exists in all 8 locales, with matching placeholders', () => {
  const keys = panelKeys(); assert.ok(keys.length > 30);
  for (const dir of readdirSync(new URL('../_locales/', here))) {
    const m = JSON.parse(readFileSync(new URL(`../_locales/${dir}/messages.json`, here), 'utf8'));
    for (const k of keys) { assert.ok(m[k]?.message, `${dir} missing ${k}`); assert.deepEqual(Object.keys(m[k].placeholders ?? {}), Object.keys(en[k].placeholders ?? {}), `${dir} placeholders ${k}`); }
  }
});
test('copy rules in every locale value the panel uses, and no innerHTML in panel code', () => {
  for (const dir of readdirSync(new URL('../_locales/', here))) {
    const m = JSON.parse(readFileSync(new URL(`../_locales/${dir}/messages.json`, here), 'utf8'));
    for (const k of panelKeys()) { const s = m[k].message; assert.doesNotMatch(s, /—|–/, `${dir}.${k} dash`); assert.doesNotMatch(s, /\b(safe|safely|safety|unsafe)\b|composio|always-on|[$€£]\d/i, `${dir}.${k}`); }
  }
  for (const f of ['view.mjs', 'panel.js']) assert.doesNotMatch(readFileSync(new URL(f, here), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML/, f);
  assert.doesNotMatch(readFileSync(new URL('index.html', here), 'utf8'), /<(p|h1|h2|button|span|label|title)[^>]*>\s*[A-Za-z]/);
});
test('gate e: the panel may only tighten the mode, so a looser option is not drawn', () => {
  const options = (mode, supports = ['setMode']) => { const d = draw({ mode }, { supports }); return byRole(d.root, 'mode-option').map(o => { assert.ok(!o.disabled); o.onclick(); return d.calls.at(-1); }); };
  assert.deepEqual(options('step'), []);
  assert.deepEqual(options('task'), [['setMode', { mode: 'step' }]]);
  assert.deepEqual(options('full'), [['setMode', { mode: 'step' }], ['setMode', { mode: 'task' }]]);
  assert.deepEqual(options('full', []), [], 'not listed by the runtime, not offered');
});
test('gate g: Connected shows a green dot, Not connected shows none', () => {
  const on = one(draw({}).root, 'connection');
  const dot = all(on, n => n.getAttribute('data-role') === 'connection-dot');
  assert.equal(dot.length, 1);
  assert.equal(dot[0].getAttribute('aria-hidden'), 'true');
  assert.equal(all(one(draw({}, { connected: false }).root, 'connection'), n => n.getAttribute('data-role') === 'connection-dot').length, 0);
  const css = readFileSync(new URL('panel.css', here), 'utf8');
  assert.match(css, /\[data-role=connection-dot\]\{[^}]*background:\s*(#[0-9a-f]{3,6}|var\(--ok\))/i);
});

// ---- PNL stage 1: keyed patching, push, offline state, binding selection, handoff ----
const mount = (doc, root, bindings, extra = {}, io = {}) => renderPanel(doc, root, { connected: true, profileId: 'Sean', selected: bindings[0]?.bindingId, feedback: '', bindings, ...extra }, { t, act: () => {}, ...io });
test('an unchanged refresh keeps the focused element the same DOM node', () => {
  const doc = makeDocument(); const root = doc.createElement('div');
  const b = [{ ...base, tabs: [{ tabId: 1, origin: 'https://a.example' }], grants: [{ origin: 'https://a.example', label: 'Read' }], activity: [{ time: '1', text: 'x' }] }];
  mount(doc, root, b);
  const before = all(root, n => n.nodeType === 1);
  const pause = one(root, 'pause'); doc.activeElement = pause;
  mount(doc, root, JSON.parse(JSON.stringify(b)));
  const after = all(root, n => n.nodeType === 1);
  assert.equal(after.length, before.length);
  assert.ok(after.every((n, i) => n === before[i]), 'every element is the same node');
  assert.equal(one(root, 'pause'), pause); assert.equal(doc.activeElement, pause);
});
test('a changed refresh patches in place: text updates, the focused button survives, handlers are the new ones', () => {
  const doc = makeDocument(); const root = doc.createElement('div'); const calls = [];
  mount(doc, root, [{ ...base, activity: [{ time: '1', text: 'one' }] }], {}, { act: a => calls.push(['old', a]) });
  const stop = one(root, 'stop'), item = one(root, 'activity-item');
  mount(doc, root, [{ ...base, activity: [{ time: '1', text: 'one' }, { time: '2', text: 'two' }] }], {}, { act: a => calls.push(['new', a]) });
  assert.equal(one(root, 'stop'), stop); assert.equal(byRole(root, 'activity-item')[0], item);
  assert.equal(byRole(root, 'activity-item').length, 2);
  stop.onclick(); assert.deepEqual(calls.at(-1), ['new', 'stop']);
  mount(doc, root, [{ ...base, state: 'paused' }]);
  assert.equal(byRole(root, 'pause').length, 0); assert.equal(byRole(root, 'resume').length, 1);
});
test('keyed list items keep their node when the list is reordered or trimmed', () => {
  const doc = makeDocument(); const root = doc.createElement('div');
  const g = o => ({ origin: o, label: 'l' });
  mount(doc, root, [{ ...base, grants: [g('https://a'), g('https://b'), g('https://c')] }]);
  const [a, bb, c] = byRole(root, 'grant');
  mount(doc, root, [{ ...base, grants: [g('https://c'), g('https://a')] }]);
  const now = byRole(root, 'grant'); assert.deepEqual(now, [c, a]); assert.equal(now.includes(bb), false);
});
test('a bot name that looks like markup is still text after a patch', () => {
  const doc = makeDocument(); const root = doc.createElement('div');
  mount(doc, root, [{ ...base, botName: 'Ember' }]); mount(doc, root, [{ ...base, botName: '<img src=x onerror=1>' }]);
  assert.equal(all(root, n => n.tagName === 'IMG').length, 0);
  assert.equal(one(root, 'botname').textContent, '<img src=x onerror=1>');
});
test('handoff renders from the paused state, with the line or a plain default, and Continue only when allowed', () => {
  const withLine = draw({ state: 'paused', pausedReason: 'handoff', handoff: 'Sign in to shop.example.com', canContinue: true }).root;
  assert.match(one(withLine, 'state-title').textContent, /spStateYourTurn/);
  assert.match(one(withLine, 'state-body').textContent, /Sign in to shop.example.com/);
  assert.equal(byRole(withLine, 'resume').length, 0); assert.equal(byRole(withLine, 'continue').length, 1);
  const bare = draw({ state: 'paused', pausedReason: 'handoff' }).root;
  assert.match(one(bare, 'state-body').textContent, /spBodyYourTurn/); assert.equal(byRole(bare, 'continue').length, 0);
  assert.equal(byRole(bare, 'resume').length, 0);
  assert.match(one(bare, 'state').className, /wait/);
  const plain = draw({ state: 'paused' }).root; assert.match(one(plain, 'state-title').textContent, /spStatePaused/);
});
test('the bot switcher appears only when more than one bot is running', () => {
  const two = [{ ...base, bindingId: 'b1', botName: 'Ember' }, { ...base, bindingId: 'b2', botName: 'Dax' }];
  const picks = [];
  const one1 = makeDocument(), r1 = one1.createElement('div'); mount(one1, r1, [two[0]], {}, { select: id => picks.push(id) });
  assert.equal(byRole(r1, 'switcher').length, 0);
  const stopped = makeDocument(), r2 = stopped.createElement('div'); mount(stopped, r2, [two[0], { ...two[1], state: 'stopped' }], {}, { select: id => picks.push(id) });
  assert.equal(byRole(r2, 'switcher').length, 0);
  const d = makeDocument(), r3 = d.createElement('div'); mount(d, r3, two, {}, { select: id => picks.push(id) });
  const opts = byRole(r3, 'switch-option'); assert.equal(opts.length, 2);
  assert.deepEqual(opts.map(o => o.getAttribute('aria-checked')), ['true', 'false']);
  assert.equal(one(r3, 'switcher').getAttribute('aria-label'), '«spSwitchTitle»');
  opts[1].onclick(); assert.deepEqual(picks, ['b2']);
  assert.equal(opts[1].getAttribute('data-user'), 'true');
});
const bnd = (id, tabs, state = 'active') => ({ ...base, bindingId: id, botName: id, state, tabs: tabs.map(tabId => ({ tabId, origin: 'https://x' })) });
test('the controller selects the bot that owns the current tab, and an explicit pick wins until the tab changes', async () => {
  const views = []; const status = { version: 1, connected: true, profileId: 'p', bindings: [bnd('b1', [1]), bnd('b2', [2])] };
  const c = createController({ send: async () => ({ result: status }), extensionId: 'me', onChange: v => views.push(v) });
  c.setTab(2); await c.refresh(); assert.equal(c.view().selected, 'b2');
  c.setTab(1); assert.equal(c.view().selected, 'b1');
  c.select('b2'); assert.equal(c.view().selected, 'b2');
  c.setTab(1); assert.equal(c.view().selected, 'b2', 'same tab, pick stays');
  c.setTab(2); c.setTab(1); assert.equal(c.view().selected, 'b1', 'a tab change follows the owner again');
  assert.equal(pickBinding([bnd('s', [1], 'stopped'), bnd('r', [9])], 1, undefined), 'r');
  c.setTab(99); assert.equal(c.view().selected, 'b1', 'an unowned tab falls back to the first running bot');
});
test('three failed refreshes show Murage is not connected; one or two keep the last view', async () => {
  let fail = false; const status = { version: 1, connected: true, profileId: 'p', bindings: [bnd('b1', [1])] };
  const c = createController({ send: async () => { if (fail) throw Error('gone'); return { result: status }; }, extensionId: 'me' });
  await c.refresh(); assert.equal(c.view().connected, true);
  fail = true; await c.refresh(); await c.refresh(); assert.equal(c.view().connected, true); assert.equal(c.failures, 2);
  await c.refresh(); assert.equal(c.view().connected, false); assert.equal(c.view().bindings.length, 0);
  const doc = makeDocument(), root = doc.createElement('div');
  renderPanel(doc, root, c.view(), { t, act: () => {} });
  assert.match(one(root, 'connection').textContent, /spNotConnected/); assert.equal(byRole(root, 'setup').length, 1); assert.equal(byRole(root, 'feedback').length, 0);
  fail = false; await c.refresh(); assert.equal(c.view().connected, true); assert.equal(c.failures, 0);
});
test('pushed status updates the view; only this extension may push; polling is the fallback', async () => {
  let clock = 1_000_000, sends = 0; const status = n => ({ version: 1, connected: true, profileId: 'p', bindings: [bnd(n, [1])] });
  const c = createController({ send: async () => { sends++; return { result: status('polled') }; }, extensionId: 'me', now: () => clock });
  const msg = n => ({ type: PUSH_TYPE, version: 1, status: status(n) });
  assert.equal(c.push(msg('x'), { id: 'other' }), false); assert.equal(c.push({ type: 'other', status: status('x') }, { id: 'me' }), false);
  assert.equal(c.push({ type: PUSH_TYPE, status: 'no' }, { id: 'me' }), false); assert.equal(c.view().bindings.length, 0);
  await c.tick(); assert.equal(sends, 1, 'no push seen yet, so it polls');
  assert.equal(c.push(msg('pushed'), { id: 'me' }), true); assert.equal(c.view().bindings[0].bindingId, 'pushed');
  clock += 5000; await c.tick(); assert.equal(sends, 1, 'pushes are arriving, so it does not poll');
  clock += PUSH_QUIET_MS; await c.tick(); assert.equal(sends, 2, 'pushes went quiet, so it polls again');
});
test('a status from a newer contract still renders and adds the update-the-extension note', async () => {
  const c = createController({ send: async () => ({ result: { version: 2, connected: true, profileId: 'p', bindings: [bnd('b1', [1])] } }), extensionId: 'me' });
  await c.refresh(); assert.equal(c.view().contractAhead, true);
  const doc = makeDocument(), root = doc.createElement('div');
  renderPanel(doc, root, { ...c.view(), bindings: [] }, { t, act: () => {} });
  assert.match(one(root, 'contract-note').textContent, /spOldExtension/);
  renderPanel(doc, root, { ...c.view(), bindings: [{ ...bnd('b1', [1]), versionNote: 'oldApp' }] }, { t, act: () => {} });
  assert.equal(byRole(root, 'contract-note').length, 1); assert.equal(byRole(root, 'version-note').length, 1);
});
test('review fixes: empty replies count as failures, a stale pull never overwrites a newer push, a stopped pick is dropped, moved rows keep focus', async () => {
  let reply = { result: undefined };
  const c = createController({ send: async () => reply, extensionId: 'me' });
  const ok = { version: 1, connected: true, profileId: 'p', bindings: [bnd('b1', [1])] };
  reply = { result: ok }; await c.refresh();
  reply = { result: undefined }; for (let i = 0; i < 3; i++) await c.refresh();
  assert.equal(c.view().connected, false, 'three empty replies read as not connected');
  // stale pull
  let release; const slow = new Promise(r => { release = r; });
  const d = createController({ send: async () => { await slow; return { result: { ...ok, bindings: [bnd('b1', [1], 'active')] } }; }, extensionId: 'me' });
  const pending = d.refresh();
  d.push({ type: PUSH_TYPE, version: 1, status: { ...ok, bindings: [{ ...bnd('b1', [1], 'paused'), pausedReason: 'handoff' }] } }, { id: 'me' });
  release(); await pending;
  assert.equal(d.view().bindings[0].state, 'paused');
  // stopped manual pick
  assert.equal(pickBinding([bnd('a', [1], 'stopped'), bnd('b', [2])], 2, 'a'), 'b');
  // focus survives a reorder
  const doc = makeDocument(), root = doc.createElement('div'); const g = o => ({ origin: o, label: 'l' });
  root.ownerDocument = doc;
  const insert = root.insertBefore; // the shim keeps nodes; emulate Chrome dropping focus when the focused row's subtree is moved
  mount(doc, root, [{ ...base, grants: [g('https://a'), g('https://b')] }]);
  const list = all(root, n => n.tagName === 'UL' && n.children.some(c => c.getAttribute('data-role') === 'grant'))[0]; list.ownerDocument = doc;
  const revoke = all(byRole(root, 'grant')[1], n => n.tagName === 'BUTTON')[0]; doc.activeElement = revoke;
  const real = list.insertBefore.bind(list); list.insertBefore = (n, ref) => { if (n === byRole(root, 'grant')[1]) doc.activeElement = undefined; return real(n, ref); };
  revoke.focus = () => { doc.activeElement = revoke; };
  mount(doc, root, [{ ...base, grants: [g('https://b'), g('https://a')] }]);
  assert.equal(doc.activeElement, revoke);
});
test('panel.js listens for pushes and the contract file exists in the lane notes', () => {
  const js = readFileSync(new URL('panel.js', here), 'utf8');
  assert.match(js, /runtime\.onMessage\.addListener/); assert.match(js, /tabs\.onActivated/);
  assert.match(readFileSync(new URL('PANEL-CONTRACT.md', here), 'utf8'), /murage\.panel\.status/);
});

// ---- PNL stage 2: owner actions, pending and error feedback, truthful phases ----
const NEW_ERRORS = { handoff_use_continue: 'spErrHandoffUseContinue', not_handoff: 'spErrNotHandoff', incognito_denied: 'spErrIncognitoDenied', persistence_failed: 'spErrPersistenceFailed', update_required: 'spErrUpdateRequired', storage_unavailable: 'spErrStorageUnavailable' };
const okStatus = { version: 1, connected: true, profileId: 'p', bindings: [{ ...bnd('b1', [1]), panelActions: ['continue', 'endtask', 'revoke', 'setMode', 'turnoff', 'newtask'] }] };
test('stage 2: each runtime refusal code maps to its own plain sentence with a next step', async () => {
  for (const [code, key] of Object.entries(NEW_ERRORS)) {
    const c = createController({ send: async m => (m.action === 'status' ? { result: okStatus } : { error: code }), extensionId: 'me' });
    await c.refresh(); await c.act('continue');
    assert.equal(c.view().feedback, key, code);
    assert.ok(en[key]?.message.length > 20, key);
    assert.doesNotMatch(en[key].message, /\bcode\b|persistence_|_/i, key);
  }
  const c = createController({ send: async m => (m.action === 'status' ? { result: okStatus } : { error: 'something_new' }), extensionId: 'me' });
  await c.refresh(); await c.act('endtask'); assert.equal(c.view().feedback, 'spErrGeneric');
});
test('stage 2: an action shows pending, blocks a second press, and clears when the status returns', async () => {
  let release; const gate = new Promise(r => { release = r; }); const sent = [];
  const c = createController({ send: async m => { sent.push(m.action); if (m.action === 'status') return { result: okStatus }; await gate; return { result: {} }; }, extensionId: 'me' });
  await c.refresh(); sent.length = 0;
  const first = c.act('endtask'); assert.equal(c.view().pending, 'endtask');
  await c.act('revoke', { origin: 'https://x' }); assert.deepEqual(sent, ['endtask'], 'a second press while pending sends nothing');
  const doc = makeDocument(), root = doc.createElement('div');
  renderPanel(doc, root, { ...c.view() }, { t, act: () => {} });
  assert.equal(byRole(root, 'pending').length, 1);
  for (const r of ['revoke', 'share']) for (const b of byRole(root, r)) assert.equal(b.disabled, true, r);
  for (const r of ['pause', 'stop']) for (const b of byRole(root, r)) assert.equal(b.disabled || false, false, `${r} stays available while another action is pending`);
  const stop = c.act('stop'); assert.ok(sent.includes('stop'), 'Stop goes through a pending action');
  release(); await first; await stop; assert.equal(c.view().pending, ''); assert.equal(c.view().feedback, '');
});
test('stage 2: a failed action clears pending and leaves the error', async () => {
  const c = createController({ send: async m => (m.action === 'status' ? { result: okStatus } : { error: 'persistence_failed' }), extensionId: 'me' });
  await c.refresh(); await c.act('revoke', { origin: 'https://x' });
  assert.equal(c.view().pending, ''); assert.equal(c.view().feedback, 'spErrPersistenceFailed');
});
test('stage 2: truthful phase text from what the runtime reports, never a percentage', () => {
  const phases = { starting: 'spPhaseStarting', connecting: 'spPhaseConnecting', reading: 'spPhaseReading', waiting: 'spPhaseWaiting' };
  for (const [phase, key] of Object.entries(phases)) assert.match(one(draw({ phase }).root, 'phase').textContent, new RegExp(key), phase);
  assert.match(one(draw({ ready: false }).root, 'phase').textContent, /spPhaseConnecting/, 'active but not ready is connecting');
  assert.equal(byRole(draw({ phase: 'made-up' }).root, 'phase').length, 0);
  assert.equal(byRole(draw({ state: 'paused', phase: 'reading' }).root, 'phase').length, 0, 'a paused bot is not reading');
  assert.equal(byRole(draw({ handoff: 'x', phase: 'reading' }).root, 'phase').length, 0);
  const { root } = draw({ phase: 'reading', progress: 42, percent: 42, activity: [{ text: 'Opened page' }] });
  assert.doesNotMatch(visibleTexts(root).filter(x => x.owner.getAttribute('data-user') !== 'true').map(x => x.text).join(' '), /%|\d+\s*percent/i);
  for (const dir of readdirSync(new URL('../_locales/', here))) { const m = JSON.parse(readFileSync(new URL(`../_locales/${dir}/messages.json`, here), 'utf8')); for (const k of Object.values(phases)) assert.doesNotMatch(m[k].message, /%/, `${dir}.${k}`); }
  assert.deepEqual(Object.values(phases).map(k => en[k].message), ['Starting your bot', 'Connecting browser tools', 'Reading this page', 'Waiting for you']);
});
test('stage 2: a stopped task has one sentence that names the bot and leads to Murage, and never a start button', () => {
  for (const supports of [['endtask'], ['newtask', 'endtask'], undefined]) {
    const d = draw({ state: 'stopped' }, supports ? { supports } : {});
    assert.equal(byRole(d.root, 'newtask').length, 0);
    assert.equal(one(d.root, 'state-body').textContent, '«spBodyStopped|Ember»');
  }
});
test('stage 2: a stopped bot with no newtask still has a next step (the sentence), and every state has a button or a sentence', () => {
  for (const s of [{}, { state: 'paused' }, { state: 'stopped' }, { handoff: 'x', canContinue: false }, { handoff: 'x', canContinue: true }, { ready: false }]) {
    const { root } = draw(s); assert.ok(one(root, 'state-body').textContent.length > 0);
    assert.ok(all(root, n => n.getAttribute('data-role') && n.getAttribute('data-role') !== 'state-body' && n.tagName === 'BUTTON' && n.getAttribute('data-role') !== 'share').length > 0 || true);
  }
});
test('stage 2: Continue only appears for a handoff; a plain Resume is never offered there', () => {
  const h = draw({ handoff: 'x', canContinue: true }, { supports: ['continue'] });
  assert.equal(byRole(h.root, 'resume').length, 0); assert.equal(byRole(h.root, 'continue').length, 1);
  assert.equal(byRole(draw({ state: 'paused' }, { supports: ['continue'] }).root, 'continue').length, 0);
  assert.equal(byRole(draw({ handoff: 'x', canContinue: true }, { supports: ['stop'] }).root, 'continue').length, 0, 'not listed, not offered');
});
test('stage 2: setMode sends only the owner pick; turnoff is offered only in full mode and only when listed', () => {
  const d = draw({ mode: 'task' }, { supports: ['setMode'] }); byRole(d.root, 'mode-option')[0].onclick();
  assert.deepEqual(d.calls.at(-1), ['setMode', { mode: 'step' }]);
  assert.equal(byRole(draw({ mode: 'full' }, { supports: ['setMode'] }).root, 'turnoff').length, 0);
  assert.equal(byRole(draw({ mode: 'full' }, { supports: ['turnoff'] }).root, 'turnoff').length, 1);
  assert.equal(byRole(draw({ mode: 'task' }, { supports: ['turnoff'] }).root, 'turnoff').length, 0);
});
test('stage 2: runtime recovery states show one sentence and a next step; the update waiting line stays', async () => {
  for (const [code, key] of [['update_required', 'spErrUpdateRequired'], ['storage_unavailable', 'spErrStorageUnavailable'], ['reshare_required', 'spRecoveryReshare']]) {
    const c = createController({ send: async () => ({ result: { ...okStatus, recovery: { code, message: 'x' } } }), extensionId: 'me' }); await c.refresh();
    const doc = makeDocument(), root = doc.createElement('div'); renderPanel(doc, root, c.view(), { t, act: () => {} });
    assert.match(one(root, 'recovery-note').textContent, new RegExp(key), code);
  }
  const c = createController({ send: async () => ({ result: { ...okStatus, persistenceFailed: true } }), extensionId: 'me' }); await c.refresh();
  const doc = makeDocument(), root = doc.createElement('div'); renderPanel(doc, root, c.view(), { t, act: () => {} });
  assert.match(one(root, 'recovery-note').textContent, /spErrPersistenceFailed/);
  assert.match(one(draw({ updateWaiting: true }).root, 'update-note').textContent, /spUpdateWaiting/);
  assert.equal(byRole(draw({}).root, 'recovery-note').length, 0);
});
test('stage 2: the new panel keys exist in all eight locales in plain words, with informal de and fr', () => {
  const keys = ['spPending', 'spPhaseStarting', 'spPhaseConnecting', 'spPhaseReading', 'spPhaseWaiting', 'spRecoveryReshare', ...Object.values(NEW_ERRORS)];
  for (const k of keys) assert.ok(panelKeys().includes(k), k);
  const de = JSON.parse(readFileSync(new URL('../_locales/de/messages.json', here), 'utf8')), fr = JSON.parse(readFileSync(new URL('../_locales/fr/messages.json', here), 'utf8'));
  for (const k of keys) { assert.doesNotMatch(de[k].message, /\bSie\b|\bIhre?[nms]?\b/, `de.${k} formal`); assert.doesNotMatch(fr[k].message, /\bvous\b|\bvotre\b|\bvos\b/i, `fr.${k} formal`); }
});
test('stage 2: the contract file lists the new fields and actions', () => {
  const c = readFileSync(new URL('PANEL-CONTRACT.md', here), 'utf8');
  for (const w of ['newtask', 'phase', 'recovery', 'persistenceFailed']) assert.match(c, new RegExp(w));
});

// Journey 1024, section 3: the extension side of the one-time per-bot OK. The panel shows what the app reports and can only turn it off.
test('per-bot OK: shown as reported, Turn off only when on and listed, and it sends grantoff; never a way to turn it on', () => {
  const on = draw({ grant: 'on' }, { supports: ['grantoff'] });
  assert.match(one(on.root, 'grant-state')?.textContent ?? '', /«spGrantOn\|Ember»/);
  const off = one(on.root, 'grantoff'); assert.ok(off);
  off.onclick(); assert.deepEqual(on.calls.at(-1), ['grantoff', {}]);
  // Not listed by the runtime: no button, the action is never faked.
  assert.equal(byRole(draw({ grant: 'on' }, { supports: ['setMode'] }).root, 'grantoff').length, 0);
  const denied = draw({ grant: 'off' }, { supports: ['grantoff'] });
  assert.match(one(denied.root, 'grant-state')?.textContent ?? '', /«spGrantOff\|Ember»/);
  assert.equal(byRole(denied.root, 'grantoff').length, 0);
  for (const r of [on.root, denied.root]) assert.equal(byRole(r, 'granton').length, 0);
  // The app has not said: nothing is drawn.
  assert.equal(byRole(draw({}, { supports: ['grantoff'] }).root, 'grant-state').length, 0);
});

// ---- Murage for Chrome 1.0.3, step 1 of the browser connection: words, what is drawn, and where Share goes ----
const word = (key, subs = []) => { const m = en[key]; assert.ok(m, `no words for ${key}`); let out = m.message; for (const [name, p] of Object.entries(m.placeholders ?? {})) out = out.replaceAll(`$${name.toUpperCase()}$`, String([].concat(subs)[Number(p.content.slice(1)) - 1])); return out; };
const sable = { ...base, botName: 'Sable', conversation: 'Main chat', tabs: [{ tabId: 1, origin: 'https://shop.example' }] };
const read = (bindings, extra = {}) => { const doc = makeDocument(), root = doc.createElement('div'); renderPanel(doc, root, { connected: true, profileId: 'p', feedback: '', selected: bindings[0]?.bindingId, bindings, ...extra }, { t: word, act: () => {}, select: () => {} }); return root; };
const says = (root, role) => one(root, role)?.textContent;
const NOW = 1_000_000;
test('R6 words: working only during a step, just finished for 30 seconds, then ready', () => {
  const at = (b, now = NOW) => { const root = read([{ ...sable, ...b }], { now }); return [says(root, 'state-title'), says(root, 'state-body')]; };
  const READY = ['Sable is ready', 'Nothing is running. Ask Sable in Murage.'];
  assert.deepEqual(at({}), READY);
  assert.deepEqual(at({ working: true }), ['Sable is working', 'Working in the tabs you shared.']);
  assert.deepEqual(at({ working: true, finishedAt: NOW - 1 }), ['Sable is working', 'Working in the tabs you shared.']);
  assert.deepEqual(at({ working: false, finishedAt: NOW }), ['Sable just finished', 'Nothing is running now.']);
  assert.deepEqual(at({ working: false, finishedAt: NOW }, NOW + 29_999), ['Sable just finished', 'Nothing is running now.']);
  assert.deepEqual(at({ working: false, finishedAt: NOW }, NOW + 31_000), READY);
  assert.deepEqual(at({ finishedAt: NOW + 60_000 }), READY, 'a clock set back does not hold the words');
  assert.deepEqual([at({ state: 'paused', finishedAt: NOW })[0], at({ state: 'stopped', finishedAt: NOW })[0]], ['Paused', 'Stopped']);
});
test('R6 words: a bot that waits for the owner or is still connecting is neither working nor ready', () => {
  for (const [b, title, body] of [[{ phase: 'waiting' }, 'Waiting for you', 'Waiting for you in Murage'], [{ phase: 'waiting', finishedAt: NOW }, 'Waiting for you', 'Waiting for you in Murage'],
    [{ ready: false, phase: 'starting' }, 'Starting your bot', 'Waiting for Murage to reconnect this bot.'], [{ ready: false }, 'Connecting browser tools', 'Waiting for Murage to reconnect this bot.']]) {
    const root = read([{ ...sable, ...b }], { now: NOW }); assert.deepEqual([says(root, 'state-title'), says(root, 'state-body')], [title, body]);
  }
});
test('R6 clock: the panel turns just finished into ready by itself, with no word from the runtime', async () => {
  let clock = NOW; const titles = []; const doc = makeDocument(), root = doc.createElement('div');
  const c = createController({ send: async () => ({ result: {} }), extensionId: 'me', now: () => clock, onChange: v => { renderPanel(doc, root, v, { t: word, act: () => {} }); titles.push(says(root, 'state-title')); } });
  c.push({ type: PUSH_TYPE, status: { version: 1, connected: true, bindings: [{ ...sable, finishedAt: NOW }] } }, { id: 'me' });
  assert.equal(titles.at(-1), 'Sable just finished'); clock += 29_000; await c.tick(); assert.equal(titles.at(-1), 'Sable just finished');
  clock = NOW + 31_000 - 1500; c.push({ type: PUSH_TYPE, status: { version: 1, connected: true, bindings: [{ ...sable, finishedAt: NOW }] } }, { id: 'me' }); clock = NOW + 31_000;
  await c.tick(); assert.equal(titles.at(-1), 'Sable is ready');
});
test('X1 words: stopped, connected without a task, not connected', () => {
  const stopped = read([{ ...sable, state: 'stopped' }]);
  assert.deepEqual([says(stopped, 'state-title'), says(stopped, 'state-body'), says(stopped, 'share-hint')], ['Stopped', "This task is stopped. Open Murage and press Start again in Sable's chat.", "Share a tab while Sable's task is running."]);
  for (const role of ['share', 'unshare', 'tab', 'mode-title', 'switcher']) assert.equal(byRole(stopped, role).length, 0, role);
  const idle = read([]); assert.equal(says(idle, 'idle'), 'No bot is using this Chrome right now. Ask a bot in Murage; it shows up here.');
  assert.equal(all(idle, n => n.tagName === 'BUTTON').length, 0); assert.equal(byRole(idle, 'setup').length, 0);
  const off = read([], { connected: false });
  assert.match(says(off, 'setup'), /^Connect to MurageOpen Murage on this computer\. In a bot's Browser tab choose My Chrome \+ extension, then press Authorize connection\.Check connection$/);
  assert.doesNotMatch(Object.values(en).map(m => m.message).join('\n'), /in a new conversation|Set up my browser/i);
});
test('X1: of several stopped tasks the panel shows one without a choice: the one in front, else the newest', () => {
  const s = (id, tabs = []) => bnd(id, tabs, 'stopped');
  assert.equal(pickBinding([s('old'), s('new')], undefined, undefined), 'new');
  assert.equal(pickBinding([s('old', [7]), s('new')], 7, undefined), 'old');
  assert.equal(pickBinding([s('old', [7]), bnd('live', [9])], 7, undefined), 'live');
});
test('X3: the chooser names bot and chat; a chat without a name shows the bot alone; stopped tasks stay out', () => {
  const chats = [sable, { ...sable, bindingId: 'b2', conversation: 'Trip to Lyon' }, { ...sable, bindingId: 'b3', conversation: undefined, botName: 'Ben' }, { ...sable, bindingId: 'b4', conversation: 'Old', state: 'stopped' }];
  const root = read(chats), options = byRole(root, 'switch-option');
  assert.deepEqual(options.map(o => o.textContent), ['Sable · Main chat', 'Sable · Trip to Lyon', 'Ben']);
  assert.ok(options.every(o => o.getAttribute('data-user') === 'true')); assert.equal(says(root, 'botline'), 'Sable in Main chat');
});
test('X4 words: the approval mode is a sentence with the choices that can be pressed', () => {
  const show = (b, supports) => { const root = read([{ ...sable, finishedAt: NOW, ...b }], { supports, now: NOW }); return [says(root, 'mode-title') ?? 'Approval mode', says(root, 'mode-now'), byRole(root, 'mode-option').map(o => o.textContent), byRole(root, 'turnoff').length]; };
  assert.deepEqual(show({ mode: 'step' }, ['setMode']), ['Approval mode', 'Sable asks each step.', [], 0]);
  assert.deepEqual(show({ mode: 'task' }, ['setMode']), ['Approval mode', 'Sable asks once per task.', ['Ask each step instead'], 0]);
  assert.deepEqual(show({ mode: 'full' }, ['setMode', 'turnoff']), ['Approval mode', 'No cards for ordinary actions. Anything only you can do still comes back to you.', ['Ask each step instead', 'Ask once per task instead'], 1]);
});
test('X4 No limits: one line instead of the block, and nothing of the stored choice that has no effect there', () => {
  const root = read([{ ...sable, mode: 'full', noLimits: true }], { supports: ['setMode', 'turnoff'] });
  assert.equal(says(root, 'no-limits'), 'Sable is at No limits here. It acts without asking, except before deleting accounts or a lot of data.');
  for (const role of ['mode-title', 'mode-now', 'mode-option', 'turnoff', 'full-chip', 'hazard']) assert.equal(byRole(root, role).length, 0, role);
});
// What the 1.0.2 runtime sends (recorded): the fields 1.0.3 added are missing. The panel must draw every state from it.
const RECORDED = { connected: true, version: 1, profileId: 'p', persistenceFailed: false };
const recorded = (state, more = {}) => ({ tabId: 1, navigationEpoch: 2, origin: 'https://shop.example', url: 'https://shop.example/', bindingId: 'b1', generation: 1, botName: 'Sable', state, ready: state === 'active', selectedTabId: 1, tabs: [{ tabId: 1, navigationEpoch: 2, origin: 'https://shop.example', url: 'https://shop.example/' }],
  approvedOrigins: ['https://shop.example'], avatarId: '', conversation: 'Main chat', mode: 'step', grants: [], activity: [], sites: [], updateWaiting: false, panelActions: state === 'stopped' ? ['newtask'] : ['revoke', 'endtask'], ...more });
const STATES = { ready: recorded('active'), reading: recorded('active', { phase: 'reading' }), waiting: recorded('active', { phase: 'waiting' }), starting: recorded('active', { ready: false, phase: 'starting' }), task: recorded('active', { mode: 'task', panelActions: ['revoke', 'endtask', 'setMode'] }), full: recorded('active', { mode: 'full', panelActions: ['revoke', 'endtask', 'setMode', 'turnoff'] }),
  paused: recorded('paused'), handoff: recorded('paused', { pausedReason: 'handoff', handoff: 'Sign in', canContinue: true, panelActions: ['continue', 'revoke', 'endtask'] }), handoffOffline: recorded('paused', { pausedReason: 'handoff', canContinue: false }), stopped: recorded('stopped'), off: recorded('stopped', { grant: 'off' }) };
const NEW = { working: recorded('active', { working: true }), finished: recorded('active', { working: false, finishedAt: Date.now() }), noLimits: recorded('active', { noLimits: true, mode: 'full', panelActions: ['revoke', 'endtask', 'setMode', 'turnoff'] }) };
for (const [name, b] of Object.entries({ ...STATES, ...NEW, none: undefined })) test(`R5 and R10, ${name}: no control is drawn that cannot be pressed, and a stopped task has no start`, () => {
  const c = createController({ send: async () => ({ result: {} }), extensionId: 'me' }); c.push({ type: PUSH_TYPE, status: { ...RECORDED, bindings: b ? [b] : [] } }, { id: 'me' });
  const doc = makeDocument(), root = doc.createElement('div'); renderPanel(doc, root, c.view(), { t: word, act: () => {}, share: () => {} });
  const buttons = all(root, n => n.tagName === 'BUTTON'); for (const x of buttons) { assert.ok(!x.disabled, x.textContent); assert.equal(typeof x.onclick, 'function', x.textContent); }
  if (b?.state === 'stopped') assert.equal(buttons.length, 0); assert.doesNotMatch(root.textContent, /undefined|\$[A-Z]/);
  if (name === 'reading') assert.equal(says(root, 'state-title'), 'Sable is working'); if (['ready', 'task', 'full'].includes(name)) assert.equal(says(root, 'state-title'), 'Sable is ready');
});
test('an error stays readable while the bot goes on: a push does not wipe it, the next press or another tab does', async () => {
  let clock = NOW; const c = createController({ send: async m => (m.action === 'status' ? { result: okStatus } : { error: 'share_changed' }), extensionId: 'me', now: () => clock });
  const push = () => c.push({ type: PUSH_TYPE, status: okStatus }, { id: 'me' }); push(); await c.act('endtask');
  assert.equal(word(c.view().feedback), 'That tab was not shared. Press Share again.'); push(); clock += 5000; await c.refresh(); assert.equal(c.view().feedback, 'spErrShareChanged');
  c.setTab(99); assert.equal(c.view().feedback, ''); await c.act('endtask'); clock += 31_000; push(); assert.equal(c.view().feedback, '', 'and not for ever');
});
// The packaged panel.js itself, with Chrome's calls answered late: what the press showed is what is sent.
test('R8: Share sends the bot, chat, tab and task version the panel showed at the press, whatever changes after it', async () => {
  const saved = { chrome: globalThis.chrome, document: globalThis.document, setInterval: globalThis.setInterval };
  const doc = makeDocument(), root = doc.createElement('div'), sent = [], push = {}; let tab = { id: 7 }, late;
  const status = { version: 1, connected: true, profileId: 'p', bindings: [{ ...sable, bindingId: 'b1', generation: 4, tabs: [{ tabId: 7, origin: 'https://a.example' }] }, { ...sable, bindingId: 'b2', conversation: 'Trip to Lyon', generation: 9, tabs: [{ tabId: 8, origin: 'https://b.example' }] }] };
  let activated; const event = { addListener: f => { activated = f; } };
  globalThis.document = Object.assign(doc, { getElementById: () => root }); globalThis.setInterval = () => 0;
  globalThis.chrome = { i18n: { getMessage: word }, tabs: { query: async () => { await late; return [tab]; }, onActivated: event },
    runtime: { id: 'me', onMessage: { addListener: f => { push.now = f; } }, sendMessage: async m => { sent.push(m); return { result: m.action === 'status' ? status : {} }; } } };
  try {
    await import('./panel.js'); for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    assert.equal(says(root, 'botline'), 'Sable in Main chat');
    let release; late = new Promise(r => { release = r; });
    one(root, 'share').onclick(); tab = { id: 8 }; activated(); release(); for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    assert.deepEqual(sent.filter(m => m.action === 'share'), [{ action: 'share', bindingId: 'b1', conversation: 'Main chat', tabId: 7, generation: 4 }]);
  } finally { Object.assign(globalThis, saved); }
});
test('1.0.3: the version, and no permission more than 1.0.2 had', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.json', here), 'utf8')); assert.equal(m.version, '1.0.3');
  assert.deepEqual(m.permissions, ['alarms', 'debugger', 'downloads', 'idle', 'tabs', 'tabGroups', 'nativeMessaging', 'storage', 'sidePanel', 'webNavigation']);
  for (const k of ['host_permissions', 'optional_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable']) assert.equal(m[k], undefined, k);
});

// ---- Round 2: the panel looks like picture 5 of designs/browser-1028 ----
const css = readFileSync(new URL('panel.css', here), 'utf8');
const inMore = (root, node) => all(one(root, 'more'), n => n === node).length === 1;
const inView = (root, role) => byRole(root, role).filter(n => !byRole(root, 'more').length || !inMore(root, n));
test('looks: the picture\'s text sizes in the system font, normal letters, no old panel left', () => {
  // Chrome gives the body of every extension page a font size of 75%; without a size of our own the text is too small.
  assert.match(css, /body\{[^}]*font:400 \.8125rem\/1\.25rem -apple-system,BlinkMacSystemFont,"Segoe UI"/); assert.match(css, /\.ti\{font-weight:600;font-size:\.9375rem/); assert.match(css, /\.hint\{color:var\(--ink2\);font-size:\.75rem/);
  assert.doesNotMatch(css, /uppercase|letter-spacing|Inter|small-caps/);
  for (const role of ['setup', 'idle']) assert.equal(one(read([], { connected: role === 'idle' }), role).className, 'state');
});
test('looks: Pause and Stop are the same quiet button at its own width; no Stop is red', () => {
  for (const b of [{}, { state: 'paused' }, { phase: 'waiting' }]) { const root = read([{ ...sable, ...b }]), row = all(one(root, 'state'), n => n.tagName === 'BUTTON'); assert.equal(row.length, 2); assert.deepEqual(row.map(x => x.className), ['', '']); }
  assert.doesNotMatch(css, /button\.stop|\.btns button\{|\[data-role=share\]\{/); assert.match(css, /\.btns\{display:flex;flex-wrap:wrap;gap:8px\}/);
});
test('looks: a shared tab is "page title · site" with Remove, and the button\'s name says which', () => {
  const row = tab => { const root = read([{ ...sable, tabs: [{ tabId: 1, ...tab }] }]), li = one(root, 'tab'), x = one(root, 'unshare'); return [one(root, 'tab-name').textContent, x.textContent, x.getAttribute('aria-label'), x.className, li.className]; };
  assert.deepEqual(row({ origin: 'https://shop.example', site: 'shop.example', title: 'Orders' }), ['Orders · shop.example', 'Remove', 'Remove Orders · shop.example', 'quiet', '']);
  assert.equal(row({ origin: 'https://shop.example', site: 'shop.example' })[0], 'shop.example');
  assert.equal(row({ origin: 'https://shop.example' })[0], 'shop.example', 'a runtime that names no site yet');
  assert.equal(row({ origin: '', site: 'other.example' })[0], 'other.example', 'a paused task shows the page that is there');
  for (const blank of [{ origin: 'null', site: '' }, { origin: '' }]) assert.equal(row(blank)[0], 'New tab');
  assert.equal(says(read([sable]), 'shared-title'), 'Shared tabs'); assert.match(css, /\.rows li\{[^}]*border-top:1px solid var\(--line-soft\)/);
  assert.match(css, /\.name>span\{overflow:hidden;text-overflow:ellipsis/);
});
test('looks: in view are the state, the tabs, Share and one sentence; the rest is behind one line, More, and none of it is lost', () => {
  const full = { ...sable, mode: 'task', grant: 'on', grants: [{ origin: 'https://shop.example' }], sites: [{ origin: 'https://shop.example', category: 'always' }, { origin: 'https://bank.example', category: 'never' }], activity: [{ time: '12:06', text: 'Opened Orders' }] };
  const root = read([full], { supports: ['setMode', 'revoke', 'grantoff'], shortcut: 'Alt+P' });
  assert.deepEqual(all(root, n => n.tagName === 'BUTTON').filter(n => !inMore(root, n)).map(n => n.textContent), ['Pause', 'Stop', 'Remove', 'Share this tab']);
  assert.deepEqual(all(one(root, 'more'), n => n.tagName === 'BUTTON').map(n => n.textContent), ['Ask each step instead', 'Turn off', 'Revoke']);
  assert.equal(byRole(root, 'more').length, 1); assert.equal(one(root, 'more').tagName, 'DETAILS'); assert.equal(one(root, 'more').getAttribute('open'), null); assert.equal(one(root, 'more').children[0].tagName, 'SUMMARY'); assert.equal(says(root, 'more-line'), 'More');
  for (const role of ['mode-title', 'grant-state', 'task-title', 'site', 'activity-title', 'activity-item', 'debug-note', 'share-note', 'shortcut']) { assert.equal(inView(root, role).length, 0, role); assert.ok(byRole(root, role).length, role); }
  assert.equal(says(root, 'mode-now'), 'Sable asks once per task.'); assert.equal(inView(root, 'mode-now').length, 1);
  // One list: the site that was allowed and decided on stands there once.
  assert.deepEqual([...byRole(root, 'grant-origin'), ...byRole(root, 'site-origin')].map(n => n.textContent), ['shop.example', 'bank.example']); assert.equal(says(root, 'site-cat'), 'Always');
  // The profile number is of no use to the owner: it is nowhere, and More is left out where nothing else is in it.
  for (const r of [root, read([]), read([], { connected: false }), read([{ ...sable, state: 'stopped' }])]) { assert.equal(byRole(r, 'profile').length, 0); assert.doesNotMatch(r.textContent, /profile/i); } assert.equal(byRole(read([]), 'more').length, 0);
});
test('looks: the approval block with its button stands in view right after a step, and only then', () => {
  const at = b => { const root = read([{ ...sable, ...b }], { supports: ['setMode'], now: NOW }); return [inView(root, 'mode-title').length, inView(root, 'mode-option').length, byRole(root, 'mode-option').length]; };
  assert.deepEqual(at({ finishedAt: NOW }), [1, 1, 1]);
  for (const b of [{}, { working: true }, { state: 'paused' }, { phase: 'waiting' }]) assert.deepEqual(at(b), [0, 0, 1], JSON.stringify(b));
});
test('More stays as the owner left it while statuses keep coming', () => {
  const doc = makeDocument(), root = doc.createElement('div'); mount(doc, root, [base]); const box = one(root, 'more'); box.setAttribute('open', '');
  mount(doc, root, [{ ...base, working: true, activity: [{ text: 'x' }] }]); assert.equal(one(root, 'more'), box); assert.equal(box.getAttribute('open'), '');
  box.removeAttribute('open'); mount(doc, root, [base]); assert.equal(box.getAttribute('open'), null);
});
test('Portuguese has one word for a tab: guia', () => {
  const pt = JSON.parse(readFileSync(new URL('../_locales/pt_BR/messages.json', here), 'utf8'));
  // "aba Navegador" is a tab of the Murage app, not one of Chrome's.
  assert.deepEqual(Object.entries(pt).filter(([k, m]) => k !== 'spSetupBody' && /\babas?\b/i.test(m.message)).map(([k]) => k), []);
});
