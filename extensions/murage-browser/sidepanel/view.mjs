// SPDX-License-Identifier: AGPL-3.0-or-later
// Side panel view (T33, PNL stage 1): pure DOM building, text set as text only. Every visible string is a chrome.i18n key; only
// page-derived or bot-derived text (origins, activity lines, names, the handoff line) is set as plain text and
// marked data-user="true".
const KEYS = ['spHeaderBrand', 'spHeaderSuffix', 'spConnected', 'spNotConnected', 'spBotLine', 'spStateYourTurn', 'spStatePaused', 'spStateStopped', 'overlayWorking',
  'spModeFull', 'spModeTitle', 'spNowStep', 'spNowTask', 'spHintFull', 'spPickStep', 'spPickTask', 'spNoLimits', 'spTurnOff', 'spGrantTitle', 'spGrantOn', 'spGrantOff', 'spTaskAccess', 'spAllowedForTask',
  'spRevoke', 'spRevokeAria', 'spActivityTitle', 'spSiteAlways', 'spSiteNever', 'spSiteAsks', 'spSharedTitle', 'spNoTabs',
  'spMore', 'spNewTab', 'spUnshareAria', 'btnShare', 'btnUnshare', 'btnPause', 'btnStop', 'btnResume', 'btnEndTask', 'btnContinue', 'spDebugNote',
  'spUpdateWaiting', 'spOldExtension', 'spOldApp', 'spShortcutHint', 'spSetupTitle', 'spSetupBody', 'spCheckConnection', 'spBodyWorking', 'spReady', 'spBodyReady', 'spFinished', 'spBodyFinished', 'spIdle', 'spShareWhen', 'overlayWaiting', 'spErrShareChanged',
  'spBodyPaused', 'spBodyStopped', 'spBodyReconnect', 'spShareHint', 'spErrHostOffline', 'spErrSiteDenied', 'spErrHumanHandover', 'spErrBindingInactive',
  'spErrTabOwned', 'spErrUnknownBinding', 'spErrBindingStopped', 'spErrGeneric', 'spSwitchTitle', 'spBodyYourTurn',
  'spPending', 'spPhaseStarting', 'spPhaseConnecting', 'spPhaseReading', 'spPhaseWaiting', 'spRecoveryReshare', 'spErrHandoffUseContinue', 'spErrNotHandoff',
  'spErrIncognitoDenied', 'spErrPersistenceFailed', 'spErrUpdateRequired', 'spErrStorageUnavailable'];
export const panelKeys = () => [...KEYS];
import { patchChildren } from './patch.mjs';
import { URGENT } from './controller.mjs';
// Handoff reads from the paused state (the server reports pausedReason 'handoff'). The older shape, an active binding with
// a handoff line, still renders the same way.
export const isHandoff = b => (b.state === 'paused' && b.pausedReason === 'handoff') || (b.state === 'active' && typeof b.handoff === 'string');
// Bot identity colours: Murage's EMBER_COLORS (src/lib/mascot.ts) minus the product orange, red and coral, which read as
// the accent or as danger. The protocol carries no bot colour yet (NOTES.md, request for T44), so a binding's optional
// `botColor` wins when it is a plain #rrggbb, else the colour comes from a stable hash of the bot name.
const BOT_COLORS = ['#009957', '#377FE6', '#8057C8', '#0EA5C6', '#D84F8B', '#D8A729', '#01A492'];
const lum = h => { const n = parseInt(h.slice(1), 16); const l = c => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * l(n >> 16) + 0.7152 * l((n >> 8) & 255) + 0.0722 * l(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
export function botColor(name, given) {
  let bg = typeof given === 'string' && /^#[0-9a-fA-F]{6}$/.test(given) ? given : undefined;
  if (!bg) { let h = 0; for (const ch of String(name ?? '')) h = (h * 31 + ch.codePointAt(0)) >>> 0; bg = BOT_COLORS[h % BOT_COLORS.length]; }
  const ink = ratio(bg, '#0a0a0a') >= ratio(bg, '#ffffff') ? '#0a0a0a' : '#ffffff';
  return { bg, ink };
}
// Only a base64 WebP, PNG or JPEG data URL (no SVG, no remote URL), within 16 KB; anything else draws the letter.
export const avatarUrl = v => typeof v === 'string' && v.length <= 16384 && /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ? v : undefined;
// The current approval mode is a sentence; the choices are the tighter ones, since the panel can only tighten (spec 5, coordinator ruling).
// Full permissive is turned on in the desktop app only (spec 5, F8): never from here.
const MODE = { step: ['spNowStep', []], task: ['spNowTask', ['step']], full: ['spHintFull', ['step', 'task']] };
const PICK = { step: 'spPickStep', task: 'spPickTask' };
// How long "just finished" stands after a step has ended.
export const FINISHED_MS = 30000;
const chatName = b => b.conversation ? `${b.botName} · ${b.conversation}` : b.botName;
// What the bot is doing, only as the runtime reports it. Anything else is not shown: the panel never guesses a phase and never shows a percentage.
const PHASE = { starting: 'spPhaseStarting', connecting: 'spPhaseConnecting', reading: 'spPhaseReading', waiting: 'spPhaseWaiting' };
// An address the way the pictures write it: without https://. Any other scheme stays readable.
const bare = origin => String(origin).replace(/^https:\/\//, '');
const hostOf = origin => { try { return new URL(origin).host; } catch { return String(origin); } };
const SITE = { always: 'spSiteAlways', never: 'spSiteNever', asks: 'spSiteAsks' };

// Per mounted panel: failures apply only to the exact bytes for that binding.
const avatarViews = new WeakMap();
export function renderPanel(doc, root, view, io) {
  const state = avatarViews.get(root) ?? { failed: new Map() };
  const render = Symbol();
  Object.assign(state, { doc, view, io, render }); avatarViews.set(root, state);
  for (const id of state.failed.keys()) if (!view.bindings.some(b => b.bindingId === id)) state.failed.delete(id);
  const t = (key, subs) => { if (!KEYS.includes(key)) throw Error(`unknown panel key ${key}`); return io.t(key, subs); };
  const can = action => !view.supports || view.supports.includes(action);
  const el = (tag, role, text, attrs = {}) => {
    const n = doc.createElement(tag); if (role) n.setAttribute('data-role', role);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text; return n;
  };
  const user = (tag, role, text, attrs) => el(tag, role, text, { ...attrs, 'data-user': 'true' });
  // While an owner action is pending every action button is off, so one press cannot become two.
  const busy = Boolean(view.pending);
  const button = (role, label, onclick, cls = '', aria) => { const b = el('button', role, label, aria ? { 'aria-label': aria } : {}); b.className = cls; b.setAttribute('type', 'button'); b.onclick = onclick; if (busy && !URGENT.includes(role)) b.disabled = true; return b; };
  const send = (action, extra = {}) => () => io.act(action, extra);
  const out = [], more = [];

  const header = el('header');
  const titleEl = el('span', 'title'); titleEl.append(el('span', 'brand', t('spHeaderBrand')), ' ', el('span', 'brand-suffix', t('spHeaderSuffix')));
  const conn = el('span', 'connection', undefined, { role: 'status' });
  if (view.connected) conn.append(el('span', 'connection-dot', undefined, { 'aria-hidden': 'true' }));
  conn.append(view.connected ? t('spConnected') : t('spNotConnected'));
  header.append(titleEl, conn);
  out.push(header);
  if (view.feedback) { const f = el('p', 'feedback', t(view.feedback), { role: 'alert' }); out.push(f); }
  if (view.recovery) { const r = el('p', 'recovery-note', t(view.recovery), { role: 'status' }); r.className = 'hint'; out.push(r); }

  const b = view.connected ? view.bindings.find(x => x.bindingId === view.selected) ?? view.bindings[0] : undefined;
  if (view.connected && !b) {
    const s = el('section', 'idle'); s.className = 'state'; s.append(el('p', undefined, t('spIdle'))); out.push(s);
  } else if (!b) {
    const s = el('section', 'setup'); s.className = 'state';
    const h = el('h2', 'setup-title', t('spSetupTitle')), p = el('p', undefined, t('spSetupBody')); h.className = 'ti';
    const row = el('div'); row.className = 'btns'; row.append(button('reconnect', t('spCheckConnection'), send('reconnect'))); s.append(h, p, row);
    out.push(s);
  } else {
    const main = el('main');
    const bot = el('div', 'bot'); bot.className = 'bot';
    const bc = botColor(b.botName, b.botColor); const url = avatarUrl(b.botAvatar);
    const pic = state.failed.get(b.bindingId) === url ? undefined : url;
    // The bot's own picture when the app sends one (CHROME-PANEL-AVATAR); the coloured letter otherwise. Decorative: the name follows.
    const av = pic ? el('span', 'avatar', undefined, { 'aria-hidden': 'true', 'data-key': pic, style: `--bot:${bc.bg};--bot-ink:${bc.ink};` }) : user('span', 'avatar', [...b.botName][0] ?? '', { 'aria-hidden': 'true', style: `--bot:${bc.bg};--bot-ink:${bc.ink};` });
    if (pic) {
      const img = el('img', 'avatar-image', undefined, { src: pic, alt: '', width: '36', height: '36', draggable: 'false' });
      img.onerror = () => {
        const current = state.view.connected ? state.view.bindings.find(x => x.bindingId === state.view.selected) ?? state.view.bindings[0] : undefined;
        if (state.render !== render || current?.bindingId !== b.bindingId || avatarUrl(current.botAvatar) !== pic) return;
        state.failed.set(b.bindingId, pic);
        renderPanel(state.doc, root, state.view, state.io);
      };
      av.append(img);
    }
    av.className = 'av';
    const names = el('div'); names.append(user('div', 'botname', b.botName));
    if (b.conversation !== undefined) names.append(el('div', 'botline', t('spBotLine', [b.botName, b.conversation])));
    bot.append(av, names); main.append(bot);
    // Chooser: only when more than one task is running, each named with bot and chat. The panel follows the task that owns the current
    // tab; this lets the owner look at another one. Stopped tasks are never offered.
    const running = view.bindings.filter(x => x.state !== 'stopped');
    if (running.length > 1 && io.select) {
      const sw = el('div', 'switcher', undefined, { role: 'radiogroup', 'aria-label': t('spSwitchTitle') }); sw.className = 'seg';
      for (const x of running) {
        const on = x.bindingId === b.bindingId; const o = user('button', 'switch-option', chatName(x), { role: 'radio', 'aria-checked': String(on), type: 'button', 'data-key': x.bindingId });
        o.className = on ? 'on' : ''; o.onclick = () => io.select(x.bindingId); sw.append(o);
      }
      main.append(sw);
    }

    // State card
    const handoff = isHandoff(b);
    // At No limits the stored approval mode has no effect, so nothing of it is drawn.
    const full = b.mode === 'full' && !b.noLimits;
    const card = el('section', 'state', undefined, { 'aria-live': 'polite' }); card.className = `state ${handoff ? 'wait' : b.state}`;
    if (full) card.append(el('div', 'hazard', undefined, { 'aria-hidden': 'true' }));
    const title = el('div', 'state-title-row'); title.className = 'ti';
    // What a live task is doing: waiting for the owner or not connected yet (the runtime's phase says which), a step under way, one that
    // has just ended, or nothing. "Working" is only the second; an app card in Murage goes before it.
    const phaseKey = !handoff && b.state === 'active' ? PHASE[b.phase] ?? (b.ready === false ? PHASE.connecting : undefined) : undefined;
    const ago = (view.now ?? Date.now()) - b.finishedAt, held = phaseKey && b.phase !== 'reading';
    const [titleText, bodyText] = handoff ? [t('spStateYourTurn'), t('spBodyYourTurn')] : b.state === 'paused' ? [t('spStatePaused'), t('spBodyPaused')] : b.state === 'stopped' ? [t('spStateStopped'), t('spBodyStopped', [b.botName])]
      : held ? [t(phaseKey), t(b.phase === 'waiting' ? 'overlayWaiting' : 'spBodyReconnect')] : b.working || b.phase === 'reading' ? [t('overlayWorking', [b.botName]), t('spBodyWorking')]
      : ago >= 0 && ago < FINISHED_MS ? [t('spFinished', [b.botName]), t('spBodyFinished')] : [t('spReady', [b.botName]), t('spBodyReady', [b.botName])];
    const tt = el('span', 'state-title'); tt.append(held ? el('span', 'phase', titleText) : titleText);
    title.append(tt); if (full) { const chip = el('span', 'full-chip', t('spModeFull')); chip.className = 'tag'; title.append(chip); }
    const body = handoff && typeof b.handoff === 'string' && b.handoff ? user('p', 'state-body', b.handoff) : el('p', 'state-body', bodyText);
    const btns = el('div'); btns.className = 'btns';
    if (handoff) { if (b.canContinue && can('continue')) btns.append(button('continue', t('btnContinue'), send('continue'), 'go')); btns.append(can('endtask') ? button('endtask', t('btnEndTask'), send('endtask')) : button('stop', t('btnStop'), send('stop'))); }
    else if (b.state === 'active') btns.append(button('pause', t('btnPause'), send('pause')), button('stop', t('btnStop'), send('stop')));
    else if (b.state === 'paused') btns.append(button('resume', t('btnResume'), send('resume')), button('stop', t('btnStop'), send('stop')));
    // Reading is a part of working: the line stands under the title.
    const phase = phaseKey && !held ? el('p', 'phase', t(phaseKey)) : undefined; if (phase) phase.className = 'hint';
    const pend = busy ? el('p', 'pending', t('spPending')) : undefined; if (pend) pend.className = 'hint';
    card.append(title, ...(phase ? [phase] : []), body, ...(pend ? [pend] : []), ...(btns.children.length ? [btns] : [])); main.append(card);

    // How the bot asks: a sentence. The choices (only the tighter ones, only those that can be pressed) stand under it right after a step,
    // when the owner has just seen how it went; at any other time they are in More. At No limits the stored choice has no effect.
    const asks = b.state !== 'stopped' && !b.noLimits ? MODE[b.mode] : undefined, justFinished = titleText === t('spFinished', [b.botName]);
    const choices = el('div'); choices.className = 'btns';
    if (asks && can('setMode')) for (const m of asks[1]) { const o = button('mode-option', t(PICK[m]), send('setMode', { mode: m })); o.setAttribute('data-key', m); choices.append(o); }
    if (full && can('turnoff')) choices.append(button('turnoff', t('spTurnOff'), send('turnoff')));
    const hasChoices = choices.children.length > 0;

    // Sharing. A stopped task holds no tab; while the task is not running one sentence says when Share is there.
    if (b.state !== 'stopped') {
      const share = el('section', 'sharing'); share.append(el('h2', 'shared-title', t('spSharedTitle')));
      const ul = el('ul', 'tabs'); ul.className = 'rows';
      for (const tab of b.tabs) {
        const li = el('li', 'tab', undefined, { 'data-key': String(tab.tabId) }), label = el('span', 'tab-name'); label.className = 'name';
        // The title comes from the page, the site from Chrome: the site stands last and is never pushed out by a long title.
        const blank = tab.origin === 'null' && !tab.site, site = tab.site || hostOf(tab.origin);
        if (blank || !site) label.append(t('spNewTab'));
        else { if (tab.title) label.append(user('span', 'tab-title', tab.title), el('span', 'tab-dot', ' · ', { 'data-user': 'true' })); label.append(user('span', 'tab-site', site)); }
        li.append(label, button('unshare', t('btnUnshare'), send('unshare', { tabId: tab.tabId }), 'quiet', t('spUnshareAria', [label.textContent]))); ul.append(li);
      }
      share.append(b.tabs.length ? ul : el('p', 'no-tabs', t('spNoTabs')));
      if (b.state === 'active') { const row = el('div'); row.className = 'btns'; row.append(button('share', t('btnShare'), () => io.share?.())); share.append(row); }
      else { share.append(el('p', 'share-hint', t('spShareWhen', [b.botName]))); share.lastChild.className = 'hint'; }
      main.append(share);
    } else { main.append(el('p', 'share-hint', t('spShareWhen', [b.botName]))); main.lastChild.className = 'hint'; }

    if (b.state !== 'stopped' && b.noLimits) { main.append(el('p', 'no-limits', t('spNoLimits', [b.botName]))); main.lastChild.className = 'hint'; }
    else if (asks && justFinished && hasChoices) { const sec = el('section', 'mode'); sec.append(el('h2', 'mode-title', t('spModeTitle')), el('p', 'mode-now', t(asks[0], [b.botName])), choices); main.append(sec); }
    else if (asks) { main.append(el('p', 'mode-now', t(asks[0], [b.botName]))); main.lastChild.className = 'hint'; }

    // What needs the owner's eye when it is there at all.
    const note = (role, key, subs) => { const p = el('p', role, t(key, subs)); p.className = 'hint'; return p; };
    if (b.updateWaiting) main.append(note('update-note', 'spUpdateWaiting', [b.botName]));
    if (b.versionNote) main.append(note('version-note', b.versionNote === 'oldApp' ? 'spOldApp' : 'spOldExtension'));

    // ---- More: everything an owner needs now and then, behind one closed line ----
    if (asks && hasChoices && !justFinished) { const sec = el('section', 'more-mode'); sec.append(el('h2', 'mode-title', t('spModeTitle')), choices); more.push(sec); }

    // The owner's one-time OK for this bot (journey 1024, section 3): shown as the app reports it. From here it can only be
    // turned off; turning it on needs the Murage app on the computer, so there is no button for that.
    if (b.grant === 'on' || b.grant === 'off') {
      const sec = el('section', 'more-grant'); sec.append(el('h2', 'grant-title', t('spGrantTitle')), el('p', 'grant-state', t(b.grant === 'on' ? 'spGrantOn' : 'spGrantOff', [b.botName])));
      if (b.grant === 'on' && can('grantoff')) { const row = el('div'); row.className = 'btns'; row.append(button('grantoff', t('spTurnOff'), send('grantoff'))); sec.append(row); }
      more.push(sec);
    }

    // One list of sites: what this task was allowed, and what the owner decided for the site.
    const sites = new Map((b.grants ?? []).map(g => [g.origin, { grant: g }]));
    for (const s of b.sites ?? []) sites.set(s.origin, { ...sites.get(s.origin), category: s.category });
    if (sites.size) {
      const sec = el('section', 'more-sites'), ul = el('ul'); ul.className = 'rows'; sec.append(el('h2', 'task-title', t('spTaskAccess')));
      for (const [origin, { grant, category }] of sites) {
        const li = el('li', grant ? 'grant' : 'site', undefined, { 'data-key': origin }), o = el('span'); o.className = 'o'; o.append(user('span', grant ? 'grant-origin' : 'site-origin', bare(origin)));
        if (grant?.label) o.append(user('span', 'grant-label', grant.label)); if (category) o.append(el('span', 'site-cat', t(SITE[category] ?? 'spSiteAsks')));
        li.append(o);
        if (grant && can('revoke')) li.append(button('revoke', t('spRevoke'), send('revoke', { origin }), 'quiet', t('spRevokeAria', [bare(origin)])));
        else if (category === 'always' && can('revoke-site')) li.append(button('site-revoke', t('spRevoke'), send('revoke-site', { origin }), 'quiet', t('spRevokeAria', [bare(origin)])));
        ul.append(li);
      }
      sec.append(ul); more.push(sec);
    }

    if (b.activity?.length) {
      const sec = el('section', 'more-activity'), ul = el('ul'); ul.className = 'rows act'; sec.append(el('h2', 'activity-title', t('spActivityTitle', [b.botName])), ul);
      for (const [i, a] of b.activity.entries()) { const li = el('li', 'activity-item', undefined, { 'data-key': String(i) }); li.append(user('time', undefined, a.time ?? ''), user('span', undefined, a.text)); ul.append(li); }
      more.push(sec);
    }
    if (b.state === 'active') more.push(note('share-note', 'spShareHint'));
    more.push(note('debug-note', 'spDebugNote', [b.botName]));
    if (view.shortcut) more.push(note('shortcut', 'spShortcutHint', [view.shortcut]));
    out.push(main);
  }
  if (view.contractAhead) out.push(el('p', 'contract-note', t('spOldExtension'), { class: 'hint' }));
  // The line stays as the owner left it: patch.mjs never touches its open state.
  if (more.length) { const box = el('details', 'more'); box.append(el('summary', 'more-line', t('spMore')), ...more); out.push(box); }
  patchChildren(root, out);
}
