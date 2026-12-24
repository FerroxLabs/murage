// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MAX_DOCK_BOTS } from "../shared/notify-surfaces.mjs";
import { createCursorDisplay } from "./cursor-display.mjs";

const PRELOAD = fileURLToPath(new URL("./attention-window-preload.cjs", import.meta.url));
export const WAYLAND_REASON = "Needs an X11 session: Wayland cannot keep it on top.";
const KINDS = ["bubble", "dock"];
const STATES = new Set(["idle", "working", "needs-you", "problem"]);
const HOUR = 3600000;
const EDGES = ["left", "right", "top", "bottom"];
const CARD_WIDTH = 320, CARD_GAP = 8, MAX_CARD_HEIGHT = 560;
const railSize = kind => kind === "bubble" ? 72 : 64;
const isSide = edge => edge === "left" || edge === "right";

/** N14: where the owner dragged each window, by kind and display: {"bubble:<displayId>": {edge, ratio}}; the pill's row adds drop. One small JSON
 * file, read once and replaced whole; anything unreadable is the default place. */
export function placementStore(file) {
  let rows = null;
  const read = () => {
    if (rows) return rows;
    try { const value = JSON.parse(readFileSync(file, "utf8")); rows = value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
    catch { rows = {}; }
    return rows;
  };
  return {
    get(kind, displayId) {
      if (!file) return null;
      const row = read()[`${kind}:${displayId}`];
      return row && EDGES.includes(row.edge) && Number.isFinite(row.ratio) && row.ratio >= 0 && row.ratio <= 1 ? row : null;
    },
    set(kind, displayId, row) {
      if (!file) return;
      const next = { ...read(), [`${kind}:${displayId}`]: row };
      for (const key of Object.keys(next).slice(0, -64)) delete next[key];
      writeFileSync(`${file}.tmp`, JSON.stringify(next)); renameSync(`${file}.tmp`, file);
      rows = next;
    },
  };
}

/** Main-only roster: botStates() returns [{botId, name, state, problem?, needsYouCount?, avatar?, chief?, hidden?, visible?}].
 * The dock shows only the owner's dockBots (up to MAX_DOCK_BOTS), or the chief and the pinned bot when none are picked (N11).
 * Watcher frames call setBotState(botId, "idle" | "working" | "needs-you").
 * sync() follows preference, roster and presence changes. No polling is owned here.
 * loadUrlFor must be the exact function supplied to createAttentionIpc.
 * unregister MUST invalidate the attention host's tokens, including on privacy hides.
 */
export function createFloatWindows({ BrowserWindow, screen, attentionIpc, loadUrlFor, platform,
  capabilities = () => null, prefs, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  presence = () => null, botStates = () => [], placementsFile = null, placements = placementStore(placementsFile), onPanelOpen = () => {}, powerMonitor, cursorDisplay, away = () => false }) {
  const cursor = cursorDisplay ?? createCursorDisplay({ screen, powerMonitor, setTimer, clearTimer });
  const windows = new Map(), states = new Map(), hidden = new Map();
  let lastRead = null;
  let stopped = false, prefKey = null, displayTimer = null;
  const preferences = () => { try { return prefs() ?? {}; } catch { return {}; } };
  const available = kind => {
    try {
      const cap = capabilities();
      return ["darwin", "win32", "linux"].includes(platform) &&
        (platform !== "linux" || cap?.session === "x11") && cap?.surfaces?.[kind]?.available !== false;
    } catch { return false; }
  };
  const privateNow = () => {
    try {
      const value = presence();
      return !value || [value.fullscreen, value.sharing, value.locked].some(flag => flag !== false);
    } catch { return true; }
  };
  const roster = () => {
    try {
      const rows = botStates();
      if (!Array.isArray(rows)) return [];
      const seen = new Set();
      return rows.filter(row => {
        if (!row || typeof row.botId !== "string" || seen.has(row.botId) || row.hidden === true || row.visible === false) return false;
        seen.add(row.botId); return STATES.has(states.get(row.botId) ?? row.state);
      }).map(row => ({ botId: row.botId, name: typeof row.name === "string" ? row.name : "",
        state: row.state === "problem" || row.needsYouCount > 0 ? row.state : states.get(row.botId) ?? row.state,
        ...(row.problem ? { problem: row.problem } : {}),
        ...(row.needsYouCount !== undefined ? { needsYouCount: row.needsYouCount } : {}),
        ...(row.avatar ? { avatar: row.avatar } : {}),
        ...(row.chief === true ? { chief: true } : {}) }));
    } catch { return []; }
  };
  const dockRoster = () => {
    const p = preferences(), rows = roster();
    const pick = ids => [...new Set(ids)].map(id => rows.find(row => row.botId === id)).filter(Boolean);
    // Picks of removed or hidden bots fall back like no pick: the dock never goes empty while it is on.
    const picked = pick(Array.isArray(p.dockBots) ? p.dockBots : []);
    return (picked.length ? picked : pick([rows.find(row => row.chief)?.botId, p.pinnedBotId])).slice(0, MAX_DOCK_BOTS)
      .map(({ chief, ...row }) => row);
  };
  const shown = kind => kind === "dock" ? dockRoster() : roster().filter(row => row.botId === preferences().pinnedBotId).map(({ chief, ...row }) => row);
  const wanted = kind => {
    const p = preferences();
    return !stopped && p.surfaces?.[kind] === true && available(kind) && !privateNow() && !hidden.has(kind) &&
      shown(kind).length > 0 &&
      (kind !== "bubble" || ![...windows.values()].some(record => record.kind === "dock") ||
        !dockRoster().some(bot => bot.botId === p.pinnedBotId));
  };
  const rosterKey = kind => JSON.stringify(shown(kind));
  const cancelFlush = record => {
    if (record.timer !== null) clearTimer(record.timer);
    record.timer = null; record.dirty = false;
  };
  const remove = record => {
    if (windows.get(record.key) !== record) return;
    windows.delete(record.key); cancelFlush(record);
    if (record.dragTimer !== null) clearTimer(record.dragTimer);
    record.dragTimer = null;
    attentionIpc.unregister(record.windowId);
    if (!record.win.isDestroyed()) record.win.destroy();
    followCursor();
  };
  const stripLength = kind => kind === "bubble" ? 72 : dockRoster().length * 58 + 6;
  const position = (record, columns = false) => {
    if (record.dragTimer !== null) return;
    const area = record.display.workArea;
    const placed = columns ? null : placements.get(record.kind, record.display.id);
    const edge = placed?.edge ?? "right", ratio = placed?.ratio ?? 0.5;
    const side = isSide(edge);
    const dock = record.kind === "bubble" ? windows.get("dock") : null;
    const gap = dock ? Math.min(12, Math.max(0, area.width - 2)) : 0;
    const widthLimit = columns ? Math.floor((area.width - gap) / 2) : area.width;
    const rail = railSize(record.kind);
    const length = stripLength(record.kind);
    const stripWidth = Math.min(widthLimit, side ? rail : length);
    const stripHeight = Math.min(area.height, side ? length : rail);
    const fit = record.expanded ? Math.min(MAX_CARD_HEIGHT, record.cardHeight) : 0;
    const width = !record.expanded ? stripWidth
      : Math.min(widthLimit, side ? stripWidth + CARD_GAP + CARD_WIDTH : Math.max(stripWidth, CARD_WIDTH));
    const height = !record.expanded ? stripHeight
      : Math.min(area.height, side ? Math.max(fit, stripHeight) : stripHeight + CARD_GAP + fit);
    const along = (span, size) => Math.round(Math.max(0, span - size) * ratio);
    const offset = dock && !placed ? (dock.bounds?.width ?? railSize("dock")) + gap : 0;
    let next = {
      x: area.x + (side ? edge === "left" ? 0 : Math.max(0, area.width - width - offset)
        : Math.min(area.width - width, along(area.width, stripWidth))),
      y: area.y + (side ? Math.min(area.height - height, along(area.height, stripHeight))
        : edge === "top" ? 0 : area.height - height),
      width, height,
    };
    // Never on top of the dock on the same display (a saved place skips the default columns): the bubble moves along its edge
    // past the dock, or beside it when the edge has no room.
    const dockBounds = dock?.bounds;
    const clear = (a, b) => a.x >= b.x + b.width + gap || b.x >= a.x + a.width + gap || a.y >= b.y + b.height + gap || b.y >= a.y + a.height + gap;
    if (dockBounds && !clear(next, dockBounds)) {
      const inside = b => b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height;
      const space = Math.max(gap, 12);
      const vertical = [{ ...next, y: dockBounds.y + dockBounds.height + space }, { ...next, y: dockBounds.y - next.height - space }];
      const horizontal = [{ ...next, x: dockBounds.x + dockBounds.width + space }, { ...next, x: dockBounds.x - next.width - space }];
      const alongX = placed?.edge === "top" || placed?.edge === "bottom";
      next = (alongX ? horizontal.concat(vertical) : vertical.concat(horizontal))
        .find(b => inside(b) && clear(b, dockBounds)) ?? next;
    }
    record.edge = edge;
    if (JSON.stringify(next) !== JSON.stringify(record.bounds)) { record.bounds = next; record.win.setBounds(next); }
  };
  /** N14: the owner dragged the window and it has stopped. Snap to the nearest edge of the display where it landed (MAIN-RULING
   * :19593 (5), the dock too) and remember the place for that display. Our own setBounds is not a drag. */
  const snap = record => {
    if (windows.get(record.key) !== record || record.win.isDestroyed()) return;
    let b;
    try { b = record.win.getBounds(); } catch { return; }
    if (!b || JSON.stringify(b) === JSON.stringify(record.bounds)) return;
    const rail = railSize(record.kind), length = stripLength(record.kind);
    const wasSide = isSide(record.edge);
    const w = Math.min(b.width, wasSide ? rail : length), h = Math.min(b.height, wasSide ? length : rail);
    const x = record.edge === "right" ? b.x + b.width - w : b.x;
    const y = record.edge === "bottom" ? b.y + b.height - h : b.y;
    const cx = x + w / 2, cy = y + h / 2;
    const display = screen.getDisplayNearestPoint?.({ x: cx, y: cy }) ?? record.display;
    const area = display.workArea;
    const distance = { left: cx - area.x, right: area.x + area.width - cx, top: cy - area.y, bottom: area.y + area.height - cy };
    const edge = EDGES.reduce((best, next) => distance[next] < distance[best] ? next : best);
    const side = isSide(edge);
    const span = (side ? area.height : area.width) - length, at = side ? y - area.y : x - area.x;
    try { placements.set(record.kind, display.id, { edge, ratio: span > 0 ? Math.max(0, Math.min(1, at / span)) : 0.5 }); } catch { /* kept for this run only */ }
    record.bounds = null;
    if (display.id !== record.display.id) moveTo(display); else layout();
  };
  // Docks first: the bubble keeps clear of the dock on its display. When the saved places leave it no room (a small screen, an
  // expanded card), both take the default side-by-side columns, which never overlap; the saved places are kept for later.
  const overlap = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const layout = () => {
    const edges = new Map([...windows.values()].map(record => [record, record.edge]));
    for (const kind of ["dock", "bubble"]) for (const current of windows.values()) if (current.kind === kind) position(current);
    const bubble = windows.get("bubble"), dock = windows.get("dock");
    if (bubble && dock && overlap(bubble.bounds, dock.bounds)) { position(dock, true); position(bubble, true); }
    for (const [record, edge] of edges) if (edge && edge !== record.edge) change(record);
  };
  const moveTo = display => {
    if ([...windows.values()].every(record => record.display.id === display.id)) return;
    for (const record of windows.values()) record.display = display;
    layout();
  };
  // While the owner works in Murage the windows are hidden, not closed: a card's unsent draft lives in its page.
  // A share, lock or full-screen app hides them here at once; the next sync closes them.
  const present = () => {
    const hide = away() === true || privateNow(), ready = [...windows.values()].filter(record => record.ready);
    if (!hide && ready.length && ready.every(record => !record.shown)) moveTo(cursor.select(screen.getAllDisplays()));
    for (const record of ready) if (record.shown === hide) {
      record.shown = !hide;
      if (hide) { if (record.expanded) closeCard(record); record.win.hide(); } else record.win.showInactive();
    }
    followCursor();
  };
  const followCursor = () => {
    const records = [...windows.values()];
    cursor.update(moveTo, records.some(record => record.shown), records.some(record => record.expanded || record.dragTimer !== null));
  };
  const flush = record => {
    record.timer = null;
    if (windows.get(record.key) !== record || !record.ready || !record.dirty || !wanted(record.kind)) return;
    record.dirty = false; record.lastPush = now();
    record.win.webContents.send("attention-window:changed");
  };
  const change = record => {
    record.dirty = true;
    if (!record.ready || record.timer !== null || !wanted(record.kind)) return;
    const delay = Math.max(0, record.lastPush + 500 - now());
    if (delay === 0) flush(record);
    else record.timer = setTimer(() => flush(record), delay);
  };
  const create = (key, kind, display) => {
    const win = new BrowserWindow({ width: 72, height: 72, frame: false, transparent: true, focusable: platform === "darwin",
      alwaysOnTop: true, skipTaskbar: true, show: false, resizable: false,
      ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } });
    const record = { key, kind, display, win, windowId: win.webContents.id, ready: false, shown: false, expanded: false, cardHeight: 1, edge: null, timer: null, dirty: false, lastPush: -Infinity, loaded: null, rosterKey: rosterKey(kind), dragTimer: null };
    windows.set(key, record);
    const lost = () => {
      if (windows.get(key) !== record) return;
      remove(record);
      if (kind === "dock") return syncBubble();
    };
    win.on("closed", lost);
    const dragging = () => {
      if (record.dragTimer !== null) clearTimer(record.dragTimer);
      record.dragTimer = setTimer(() => { record.dragTimer = null; snap(record); followCursor(); }, 250);
      followCursor();
    };
    win.on("will-move", dragging);
    // On X11 only the move event is available. Own setBounds updates record.bounds first.
    win.on("move", () => {
      if (JSON.stringify(win.getBounds()) !== JSON.stringify(record.bounds)) dragging();
    });
    win.on("blur", () => { if (record.expanded && windows.get(key) === record) closeCard(record); });
    try {
      win.setContentProtection(true);
      win.setAlwaysOnTop(true, "status");
      if (platform === "darwin") win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
      attentionIpc.register(record.windowId, kind);
      for (const event of ["will-navigate", "will-frame-navigate", "will-attach-webview"]) win.webContents.on(event, event => event.preventDefault());
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("render-process-gone", lost);
      position(record);
      record.loaded = Promise.resolve().then(() => {
        if (windows.get(key) === record) return win.loadURL(loadUrlFor(kind));
      }).then(() => {
        if (windows.get(key) !== record) return;
        // A lock, preference change or hide during load must never show late.
        if (!wanted(kind)) { remove(record); return; }
        record.ready = true; present();
        if (record.dirty) change(record);
      }).catch(lost);
    } catch { remove(record); }
    return record;
  };
  const cancelHide = kind => {
    const hold = hidden.get(kind);
    if (hold) clearTimer(hold.timer);
    hidden.delete(kind);
  };
  const ensure = (key, kind, display) => {
    let record = windows.get(key);
    if (!record) record = create(key, kind, display);
    else {
      record.display = display;
      const nextRoster = rosterKey(kind);
      if (nextRoster !== record.rosterKey) { record.rosterKey = nextRoster; change(record); }
    }
    return record.loaded;
  };
  const targetDisplay = () => {
    const displays = screen.getAllDisplays();
    const previous = windows.values().next().value?.display;
    return displays.find(display => display.id === previous?.id) ?? cursor.select(displays);
  };
  const syncBubble = (display) => {
    const bubble = windows.get("bubble");
    if (wanted("bubble")) {
      const loaded = ensure("bubble", "bubble", display ?? targetDisplay());
      layout();
      return loaded;
    }
    if (bubble) remove(bubble);
  };
  const sync = async () => {
    if (stopped) return;
    if (displayTimer !== null) { clearTimer(displayTimer); displayTimer = null; }
    const nextKey = JSON.stringify(preferences());
    if (prefKey !== nextKey) {
      for (const kind of KINDS) cancelHide(kind);
      for (const record of [...windows.values()]) remove(record);
      prefKey = nextKey;
    }
    // A new roster read is main's truth for every dot (MACROW M7: seeding only unseen bots kept the first read's
    // idle over a later pending approval). Watcher frames and the bubble rung move a dot until the next read; a
    // sync on the same read (display change, preference change) keeps them.
    const read = botStates();
    if (read !== lastRead) { lastRead = read; states.clear(); }
    const dock = windows.get("dock");
    const wantDock = wanted("dock");
    if (!wantDock && dock) remove(dock);
    const display = wantDock || wanted("bubble") ? targetDisplay() : null;
    const pending = [wantDock ? ensure("dock", "dock", display) : null, syncBubble(display)];
    layout();
    present();
    await Promise.all(pending);
  };
  const displayChanged = () => {
    if (stopped || displayTimer !== null || !windows.size) return;
    displayTimer = setTimer(() => { displayTimer = null; void sync(); }, 0);
  };
  for (const event of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(event, displayChanged);
  const setBotState = (botId, state) => {
    if (stopped || typeof botId !== "string" || !STATES.has(state)) return false;
    const previous = states.get(botId) ?? roster().find(row => row.botId === botId)?.state;
    if (previous === state) return false;
    // Only visible bots in the supplied roster may reach an outside window.
    if (!roster().some(row => row.botId === botId)) return false;
    states.set(botId, state);
    for (const record of windows.values()) if (shown(record.kind).some(row => row.botId === botId)) {
      record.rosterKey = rosterKey(record.kind); change(record);
    }
    return true;
  };
  const hideForAnHour = kind => {
    if (stopped || !KINDS.includes(kind)) return { ok: false };
    cancelHide(kind);
    const hold = { timer: null };
    hidden.set(kind, hold);
    for (const record of [...windows.values()]) if (record.kind === kind) remove(record);
    if (kind === "dock") syncBubble();
    hold.timer = setTimer(() => {
      if (hidden.get(kind) !== hold || stopped) return;
      hidden.delete(kind); void sync();
    }, HOUR);
    return { ok: true };
  };
  /** A Mac panel keeps the keyboard after its card closes; the app the owner was in gets it back. */
  // At rest a Mac window may take the focus (pill-window.mjs release): a press or drag must not bring Murage's main window forward.
  const rest = win => {
    win.setFocusable(false);
    if (platform !== "darwin") return;
    if (win.isFocused?.()) win.blur();
    win.setFocusable(true);
  };
  const isResting = windowId => [...windows.values()].some(record => record.windowId === windowId && !record.expanded);
  const forInfo = info => [...windows.values()].find(record => record.windowId === info.windowId && record.kind === info.kind && wanted(record.kind));
  const closeCard = record => {
    record.expanded = false;
    record.cardHeight = 1;
    // On Windows setFocusable(false) also activates the next window, which takes the focus from the one the owner just clicked.
    // A card that has already lost the focus only leaves the taskbar again.
    if (platform === "win32" && record.win.isFocused?.() === false) record.win.setSkipTaskbar(true);
    else rest(record.win);
    record.win.webContents.send("attention-window:panel", false);
    layout();
    followCursor();
  };
  const fold = except => {
    for (const record of windows.values()) if (record !== except && record.expanded) {
      closeCard(record);
    }
    layout();
  };
  return {
    present,
    sync, setBotState, hideForAnHour,
    fold: () => fold(null),
    /** Card retirement can change content without changing the bot's dot. */
    refresh(info) {
      const record = forInfo(info);
      if (record) change(record);
    },
    /** Main-only input to createAttentionWindowHost; no identities cross IPC. */
    readState(info) {
      const record = forInfo(info);
      if (!record) return null;
      return { bots: shown(info.kind), edge: record.edge, expanded: record.expanded };
    },
    /** An explicit click expands the card. Only then may the window take input. */
    isResting,
    setExpanded(info, expanded) {
      const record = forInfo(info);
      if (!record || !record.ready || typeof expanded !== "boolean") return { ok: false };
      record.expanded = expanded;
      if (!expanded) record.cardHeight = 1;
      followCursor();
      if (expanded) { onPanelOpen(); fold(record); } else layout();
      if (expanded) { record.win.setFocusable(true); record.win.focus(); } else rest(record.win);
      return { ok: true };
    },
    resize(info, height) {
      const record = forInfo(info);
      if (!record?.expanded || !Number.isSafeInteger(height) || height < 1 || height > MAX_CARD_HEIGHT) return { ok: false };
      if (record.cardHeight !== height) { record.cardHeight = height; layout(); }
      return { ok: true };
    },
    status() {
      let reason = null;
      try { if (platform === "linux" && capabilities()?.session === "wayland") reason = WAYLAND_REASON; } catch {}
      return { reason, available: { bubble: available("bubble"), dock: available("dock") },
        windows: [...windows.values()].map(record => ({ kind: record.kind, windowId: record.windowId, displayId: record.display.id, visible: record.shown })),
        hidden: KINDS.filter(kind => hidden.has(kind)) };
    },
    destroy() {
      stopped = true;
      if (displayTimer !== null) clearTimer(displayTimer);
      displayTimer = null;
      for (const kind of KINDS) cancelHide(kind);
      for (const record of [...windows.values()]) remove(record);
      if (!cursorDisplay) cursor.destroy();
      for (const event of ["display-added", "display-removed", "display-metrics-changed"]) screen.removeListener(event, displayChanged);
      states.clear();
    },
  };
}

/** Thin adapter for the existing router's bubble rung. The delivery owner calls
 * show(entry) only for that rung, and close() on retirement. Card authority and
 * window-bound tokens remain in host.items/act. Dock is state-driven only.
 */
export function createFloatSurface({ floatWindows, host }) {
  return {
    available: () => floatWindows.status().available.bubble,
    async show(entry) {
      await floatWindows.sync();
      const window = floatWindows.status().windows.find(row => row.kind === "bubble" && row.visible);
      if (!window || !floatWindows.readState({ kind: "bubble", windowId: window.windowId })?.bots.some(row => row.botId === entry?.frame?.botId)) return null;
      floatWindows.setBotState(entry.frame.botId, "needs-you");
      return `float:bubble:${window.windowId}`;
    },
    close() {
      for (const window of floatWindows.status().windows) if (window.kind === "bubble") {
        host.invalidateWindow(window.windowId, { retainBotKeys: true, retainCards: true });
        floatWindows.refresh(window);
      }
      // The watcher's next bot frame is the authority for the remaining dot.
    },
  };
}
