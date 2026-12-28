// SPDX-License-Identifier: AGPL-3.0-or-later
// Side panel controller (PNL stage 1). Holds the status the panel shows and decides what to draw; panel.js only wires it to
// chrome.*. Status arrives by push (PANEL-CONTRACT.md); polling is the fallback for a runtime that does not push yet.
export const CONTRACT_VERSION = 1;
export const PUSH_TYPE = 'murage.panel.status';
export const FAILURES_BEFORE_OFFLINE = 3;
export const POLL_MS = 2000;
export const PUSH_QUIET_MS = 30000;
// How long an error stays when nothing else is pressed.
export const FEEDBACK_MS = 30000;
export const URGENT = ['stop', 'pause'];
const BASE_ACTIONS = ['stop', 'pause', 'resume', 'share', 'unshare', 'reconnect'];
const ERRORS = { host_offline: 'spErrHostOffline', site_denied: 'spErrSiteDenied', human_handover: 'spErrHumanHandover', binding_inactive: 'spErrBindingInactive', tab_owned: 'spErrTabOwned', unknown_binding: 'spErrUnknownBinding', binding_stopped: 'spErrBindingStopped', share_changed: 'spErrShareChanged',
  handoff_use_continue: 'spErrHandoffUseContinue', not_handoff: 'spErrNotHandoff', incognito_denied: 'spErrIncognitoDenied', persistence_failed: 'spErrPersistenceFailed', update_required: 'spErrUpdateRequired', storage_unavailable: 'spErrStorageUnavailable' };
// What the runtime reports when it is running but cannot keep state (status.recovery.code), and the sentence for each.
const RECOVERY = { update_required: 'spErrUpdateRequired', storage_unavailable: 'spErrStorageUnavailable', reshare_required: 'spRecoveryReshare', persistence_failed: 'spErrPersistenceFailed' };
const OFFLINE = Object.freeze({ connected: false, bindings: [], profileId: '' });

// The task the panel shows: the owner's explicit pick, else the one that owns the current tab, else the first running one. With none
// running it is a stopped one, never a choice among them: the one that had the tab in front, else the newest.
export function pickBinding(bindings, tabId, manual) {
  if (manual && bindings.some(b => b.bindingId === manual && b.state !== 'stopped')) return manual;
  const has = b => tabId !== undefined && b.tabs?.some(t => t.tabId === tabId), live = bindings.filter(b => b.state !== 'stopped');
  return (live.find(has) ?? live[0] ?? bindings.findLast(has) ?? bindings.at(-1))?.bindingId;
}

export function createController({ send, extensionId, now = Date.now, onChange }) {
  let pushes = 0, running = [], status = OFFLINE, tabId, manual, feedback = '', feedbackAt = 0, shortcut = '', failures = 0, lastPush = -Infinity, versionAhead = false;
  const bindings = () => status.bindings ?? [];
  const selected = () => pickBinding(bindings(), tabId, manual);
  const changed = () => onChange?.(view());
  // CHROME-PANEL-AVATAR: the status carries each bot's picture id only. The panel asks the runtime for the bytes of the bot it
  // shows, once per id, and keeps them while some binding still names that id; so a status never carries pictures.
  const pictures = new Map(), asking = new Set();
  const isPicture = v => typeof v === 'string' && v.length <= 16384 && /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);
  function wantPicture() {
    const ids = new Set(bindings().map(x => x.botAvatarId).filter(Boolean));
    for (const id of [...pictures.keys()]) if (!ids.has(id)) pictures.delete(id);
    const sel = selected(), b = bindings().find(x => x.bindingId === sel), id = b?.botAvatarId;
    if (typeof id !== 'string' || pictures.has(id) || asking.has(id)) return;
    asking.add(id);
    Promise.resolve().then(() => send({ action: 'avatar', bindingId: sel })).then(response => {
      const r = response?.result;
      if (r && r.botAvatarId === id && isPicture(r.botAvatar)) { pictures.set(id, r.botAvatar); changed(); }
    }, () => {}).finally(() => asking.delete(id));
  }
  function view() {
    const sel = selected(), b = bindings().find(x => x.bindingId === sel);
    const recovery = RECOVERY[status.recovery?.code] ?? (status.persistenceFailed ? RECOVERY.persistence_failed : '');
    const withPictures = bindings().map(x => pictures.has(x.botAvatarId) ? { ...x, botAvatar: pictures.get(x.botAvatarId) } : x);
    return { ...status, bindings: withPictures, contractAhead: versionAhead, selected: sel, now: now(), feedback, pending: running[0] ?? '', recovery, shortcut, supports: [...new Set([...BASE_ACTIONS, ...(b?.panelActions ?? [])])] };
  }
  function apply(next) {
    if (!next || typeof next !== 'object') throw Error('spErrGeneric');
    failures = 0; if (now() - feedbackAt >= FEEDBACK_MS) feedback = '';
    versionAhead = Number(next.version) > CONTRACT_VERSION;
    status = { connected: Boolean(next.connected), bindings: Array.isArray(next.bindings) ? next.bindings : [], profileId: String(next.profileId ?? ''), version: next.version,
      ...(next.recovery && typeof next.recovery === 'object' ? { recovery: { code: String(next.recovery.code ?? '') } } : {}), persistenceFailed: next.persistenceFailed === true };
    changed(); wantPicture();
  }
  async function request(action, extra = {}) {
    const response = await send({ action, bindingId: selected(), ...extra });
    if (response?.error) throw Error(ERRORS[response.error] ?? 'spErrGeneric');
    return response?.result;
  }
  return {
    view,
    selected,
    async refresh() {
      const seen = pushes;
      try { const next = await request('status'); if (pushes === seen) apply(next); else failures = 0; }
      catch { failures++; if (failures >= FAILURES_BEFORE_OFFLINE) { status = OFFLINE; changed(); } }
    },
    // A pushed status. Only this extension's own runtime may send one.
    push(message, sender) {
      if (!message || message.type !== PUSH_TYPE || sender?.id !== extensionId || !message.status || typeof message.status !== 'object') return false;
      pushes++; lastPush = now(); apply(message.status); return true;
    },
    // Called on a timer: polls only while pushes are not arriving.
    async tick() {
      // "Just finished" ends with the clock, not with a message.
      if (bindings().some(b => b.finishedAt)) changed();
      if (now() - lastPush >= PUSH_QUIET_MS) await this.refresh();
    },
    // Share is what the panel shows at the press: bot, chat, tab and task version, read here before anything waits. The runtime checks all four.
    share() {
      const b = bindings().find(x => x.bindingId === selected()); if (!b) return;
      return this.act('share', { bindingId: b.bindingId, ...(b.conversation !== undefined ? { conversation: b.conversation } : {}), tabId, generation: b.generation });
    },
    // One owner action at a time, except that Stop and Pause always go through: a slow action must never leave the owner unable to stop the bot.
    async act(action, extra) {
      if (running.length && !URGENT.includes(action)) return;
      feedback = ''; running.push(action); changed();
      try { await request(action, extra); running.splice(running.indexOf(action), 1); await this.refresh(); }
      catch (error) { running.splice(running.indexOf(action), 1); feedback = String(error.message).startsWith('spErr') ? error.message : 'spErrGeneric'; feedbackAt = now(); changed(); }
    },
    select(id) { manual = id; feedback = ''; changed(); wantPicture(); },
    setTab(id) { if (id !== tabId) { tabId = id; manual = undefined; feedback = ''; changed(); wantPicture(); } },
    setShortcut(s) { shortcut = s ?? ''; changed(); },
    get failures() { return failures; },
  };
}
