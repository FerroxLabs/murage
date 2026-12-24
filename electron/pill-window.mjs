// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { fileURLToPath } from "node:url";
import { createCursorDisplay } from "./cursor-display.mjs";

const PRELOAD = fileURLToPath(new URL("./attention-window-preload.cjs", import.meta.url));
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const NEEDS_YOU = "needs-you";
// N12: the chief of staff's home row. It keeps the pill up when nothing waits; any other row takes the pill over.
const HOME = "home";
// v2 item 6: a bot's roster problem. Like the home row it is not a shown row; with nothing waiting it outranks the home.
const PROBLEM = "problem", PROBLEMS = ["sign-in", "no-signal", "stopped"];
const live = row => row.item.kind !== "home" && row.item.kind !== "problem";
const finite = n => typeof n === "number" && Number.isFinite(n);
// v2 item 6: the collapsed pill is one 36 px capsule; with no notch it floats 6 px under the menu bar.
const CAPSULE = 36, CAPSULE_WIDTH = 280, FLOAT_GAP = 6, PANEL = 560;

/** Mac-only, event-driven panel. Items are MAIN-only attention host records plus
 * itemId, kind, previews (explicit boolean), createdAt and optional receiptText.
 * Call readItems from the shared host's readItems('pill'); connect pillFocus and
 * pillExpand to that host. onChange runs BEFORE the renderer's changed message,
 * including teardown, so the host can invalidate its tokens synchronously. Listeners get
 * (windowId, {discard}); discard is true for hideAll and window close.
 * Supply the same loadUrlFor as the IPC gate. powerMonitor supplies suspend and
 * resume; screen supplies display events. Presence changes call hideAll, with
 * held events owned by the caller. No hidden content is retained for replay.
 * Auxiliary top rectangles use Electron display coordinates (DIP).
 * show/receipt accept a main-only isCurrent callback to cancel delivery across
 * the awaited window load, before any native presentation.
 */
export function createPillWindow({ BrowserWindow, screen, attentionIpc, loadUrlFor,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  presence = () => null, presenceRefresh, getSafeAreaTop = () => 0, powerMonitor,
  platform = process.platform, replyTyping = false, onPanelOpen = () => {}, cursorDisplay, placements = null }) {
  const cursor = cursorDisplay ?? createCursorDisplay({ screen, powerMonitor, setTimer, clearTimer });
  const rows = new Map(), listeners = new Set(), subscriptions = [];
  let win = null, loaded = null, visible = false, expanded = false, disposed = false, suspended = false;
  let display = null;
  // fitted: the expanded page's content height (v2 item 6), null until it reports; every collapse forgets it.
  let sequence = 0, destroyTimer = null, layoutTimer = null, hideGeneration = 0, fitted = null, dragTimer = null, bounds = null;
  const ordered = () => [...rows.values()].sort((a, b) => a.at - b.at || a.order - b.order);
  // A receipt keeps the pill "finished" for its 6 s even when a card arrives behind it: Pill.tsx draws receipts only when finished or
  // expanded, so a collapsed card would hide it until it expires (ASTRA b8f116aeae). The card's capsule follows when the receipt ends.
  // The idle chief's home row (N12) is not a shown row: with nothing else the pill is "home".
  const shown = () => [...rows.values()].filter(live);
  const state = () => !shown().length ? rows.has(PROBLEM) ? "problem" : rows.has(HOME) ? "home" : "hidden" : expanded ? shown().length > 1 ? "stacked" : "expanded"
    : shown().some(row => row.item.kind === "receipt") ? "finished" : "collapsed";
  const reason = () => {
    if (suspended) return "suspend";
    try {
      const p = presence();
      for (const key of ["locked", "sharing", "fullscreen"]) if (p?.[key] === true) return key;
      return ["locked", "sharing", "fullscreen"].every(key => p?.[key] === false) ? null : "presence";
    } catch { return "presence"; }
  };
  // discard:true = presence/privacy withdrawal or window close (drop card identity); false = a stack
  // change or retirement push (the host keeps card ids so a Reply draft survives the refresh).
  const notify = (current = win, send = true, discard = false, windowId = current?.webContents?.id) => {
    if (windowId === undefined) return;
    for (const listener of listeners) listener(windowId, { discard });
    if (send && !current.isDestroyed()) current.webContents.send("attention-window:changed");
  };
  const cancelDestroy = () => {
    hideGeneration++;
    if (destroyTimer !== null) clearTimer(destroyTimer);
    destroyTimer = null;
  };
  const cancelLayout = () => {
    if (layoutTimer !== null) clearTimer(layoutTimer);
    if (dragTimer !== null) clearTimer(dragTimer);
    layoutTimer = null; dragTimer = null;
  };
  const clearRows = () => {
    for (const row of rows.values()) if (row.timer !== null) clearTimer(row.timer);
    rows.clear(); expanded = false; fitted = null;
  };
  const dropWindow = () => {
    cancelDestroy(); cancelLayout(); visible = false;
    followCursor();
    const old = win; win = null; loaded = null;
    if (old && !old.isDestroyed()) old.destroy();
  };
  const hide = () => {
    expanded = false; fitted = null; visible = false; cancelLayout();
    followCursor();
    if (!win || win.isDestroyed()) return;
    win.setFocusable(false); win.hide();
    if (destroyTimer !== null) return;
    const ticket = ++hideGeneration, deadline = now() + 120000;
    destroyTimer = setTimer(() => { if (ticket === hideGeneration && !rows.size) dropWindow(); }, Math.max(0, deadline - now()));
    destroyTimer?.unref?.();
  };
  const hideAll = () => { clearRows(); notify(win, true, true); hide(); };
  const geometryFor = display => {
    const area = display.workArea, bounds = display.bounds ?? area;
    let top = 0;
    try { const value = getSafeAreaTop(display.id); if (finite(value) && value > 0) top = value; } catch {}
    const notch = display.internal !== false && top > 0;
    const left = display.auxiliaryTopLeftArea, right = display.auxiliaryTopRightArea;
    const gap = left && right && [left.x, left.width, right.x].every(finite) && right.x > left.x + left.width;
    const width = Math.round(Math.min(expanded ? 380 : CAPSULE_WIDTH, area.width));
    // Where the owner dragged it on this display; until then the top centre. Open, it keeps its middle and stays on the screen.
    const placed = placements?.get("pill", display.id);
    if (placed && finite(placed.drop)) {
      const height = Math.round(Math.min(expanded ? fitted ?? PANEL : CAPSULE, area.height));
      const middle = area.x + placed.ratio * Math.max(0, area.width - CAPSULE_WIDTH) + CAPSULE_WIDTH / 2;
      return { x: Math.round(clamp(middle - width / 2, area.x, area.x + area.width - width)),
        y: Math.round(area.y + Math.min(clamp(placed.drop, 0, 1) * Math.max(0, area.height - CAPSULE), area.height - height)), width, height };
    }
    const center = notch && gap ? (left.x + left.width + right.x) / 2 : bounds.x + bounds.width / 2;
    // v2 item 7: until the real-Mac notch-join canary passes (1.0.27), every screen gets the floating pill: right under the notch,
    // or 6 px under the menu bar where there is none. Collapsed it is the 36 px capsule itself.
    const y = clamp(notch ? Math.max(area.y, bounds.y + top) : area.y + FLOAT_GAP, area.y, area.y + area.height - 1);
    const height = Math.round(Math.min(expanded ? fitted ?? PANEL : CAPSULE, area.y + area.height - y));
    return { x: Math.round(clamp(center - width / 2, area.x, area.x + area.width - width)), y: Math.round(y), width, height };
  };
  const position = () => {
    if (!win || win.isDestroyed() || dragTimer !== null) return;
    bounds = geometryFor(display);
    win.setBounds(bounds);
  };
  // Our own setBounds is not a drag; a few points of system rounding are not one either.
  const dragged = () => {
    const now = win.getBounds();
    return Math.abs(now.x - bounds.x) + Math.abs(now.y - bounds.y) > 3 ? now : null;
  };
  const dropped = () => {
    dragTimer = null;
    if (!win || win.isDestroyed() || !visible) return;
    const at = dragged();
    if (at) {
      const middle = at.x + at.width / 2;
      display = screen.getDisplayNearestPoint?.({ x: Math.round(middle), y: at.y }) ?? display;
      const area = display.workArea, share = (value, span) => span > 0 ? clamp(value / span, 0, 1) : 0;
      try {
        placements?.set("pill", display.id, { edge: "top", ratio: share(middle - CAPSULE_WIDTH / 2 - area.x, area.width - CAPSULE_WIDTH),
          drop: share(at.y - area.y, area.height - CAPSULE) });
      } catch { /* not saved: it goes back to its last place */ }
    }
    position(); followCursor();
  };
  const dragging = () => {
    if (dragTimer !== null) clearTimer(dragTimer);
    dragTimer = setTimer(dropped, 250);
    followCursor();
  };
  const moveTo = next => {
    if (display?.id === next.id) return;
    display = next;
    position();
  };
  const followCursor = () => cursor.update(moveTo, visible, expanded || dragTimer !== null);
  const refreshDisplay = () => {
    const displays = screen.getAllDisplays();
    display = (visible && displays.find(next => next.id === display?.id)) || cursor.select(displays);
  };
  const scheduleLayout = () => {
    if (disposed || !win || !rows.size || layoutTimer !== null) return;
    layoutTimer = setTimer(() => {
      layoutTimer = null;
      if (!win || !rows.size) return;
      if (reason()) { hideAll(); return; }
      try { refreshDisplay(); position(); followCursor(); } catch { hideAll(); }
    }, 0);
    layoutTimer?.unref?.();
  };
  const listen = (source, event, callback) => {
    if (!source?.on) return;
    source.on(event, callback); subscriptions.push(() => source.removeListener(event, callback));
  };
  for (const event of ["display-metrics-changed", "display-added", "display-removed"]) listen(screen, event, scheduleLayout);
  listen(powerMonitor, "lock-screen", hideAll);
  listen(powerMonitor, "suspend", () => { suspended = true; hideAll(); });
  listen(powerMonitor, "resume", () => { suspended = false; scheduleLayout(); });
  // Native display sleep/wake adapters may emit these on screen as well.
  for (const event of ["display-sleep", "display-wake"]) listen(screen, event, scheduleLayout);
  // At rest the pill may take the focus: macOS wakes the app on any press or drag here, and a pill that refuses the focus
  // would bring Murage's main window forward instead. Closing the panel hands the keyboard back.
  const release = target => { target.setFocusable(false); if (target.isFocused?.()) target.blur(); target.setFocusable(true); };
  const settle = itemId => {
    const row = rows.get(itemId);
    if (!row) return false;
    if (row.timer !== null) clearTimer(row.timer);
    rows.delete(itemId);
    if (!shown().some(row => row.item.kind !== "receipt")) {
      const open = expanded;
      expanded = false; fitted = null;
      if (open && win && !win.isDestroyed()) release(win);
      followCursor();
    }
    notify();
    if (!rows.size) hide(); else position();
    return true;
  };
  const show = async (item, { isCurrent = () => true } = {}) => {
    if (disposed || platform !== "darwin") return { shown: false, reason: disposed ? "destroyed" : "platform" };
    if (!isCurrent()) return { shown: false, reason: "withdrawn" };
    const blocked = reason();
    if (blocked) { hideAll(); return { shown: false, reason: blocked }; }
    const summary = item?.kind === "summary" && item.itemId === NEEDS_YOU, home = item?.kind === "home" && item.itemId === HOME;
    const problem = item?.kind === "problem" && item.itemId === PROBLEM && PROBLEMS.includes(item.problem);
    if (!item || typeof item.itemId !== "string" || !item.itemId || (!summary && !home && !problem && item.kind !== "receipt" && (!item.threadId || !item.messageId)))
      return { shown: false, reason: "item" };
    if (!rows.has(item.itemId) && rows.size >= 100) return { shown: false, reason: "capacity" };
    const previous = rows.get(item.itemId), wasOpen = expanded;
    if (previous?.timer !== null && previous?.timer !== undefined) clearTimer(previous.timer);
    const kind = summary || home || problem || item.kind === "approval" || item.kind === "receipt" ? item.kind : "question";
    const previews = item.previews === true;
    const row = { item: { ...item, kind, display: previews ? item.display : null, level: previews ? item.level : "",
      avatar: previews ? item.avatar : undefined,
      receiptText: previews && typeof item.receiptText === "string" ? item.receiptText : "",
      receiptBot: previews && typeof item.receiptBot === "string" ? item.receiptBot : "",
      receiptJob: previews && typeof item.receiptJob === "string" ? item.receiptJob : "",
      name: previews && (home || problem) && typeof item.name === "string" ? item.name : "",
      outsideOk: previews && kind === "approval" ? item.outsideOk : {},
      actionToken: undefined, replyFocusToken: undefined },
      at: previous?.at ?? (finite(item.createdAt) ? item.createdAt : now()), order: previous?.order ?? ++sequence, timer: null };
    rows.set(item.itemId, row); cancelDestroy();
    if (!shown().some(row => row.item.kind !== "receipt")) { expanded = false; fitted = null; }
    let current = win;
    try {
      if (!win || win.isDestroyed()) {
        const created = new BrowserWindow({ width: CAPSULE_WIDTH, height: CAPSULE, type: "panel", frame: false, transparent: true,
          focusable: true, show: false, skipTaskbar: true, resizable: false,
          webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } });
        win = created; current = created;
        const windowId = created.webContents.id;
        created.on("closed", () => {
          notify(created, false, true, windowId); attentionIpc.unregister(windowId);
          if (win === created) { clearRows(); cancelDestroy(); cancelLayout(); win = null; loaded = null; visible = false; followCursor(); }
        });
        created.setContentProtection(true);
        created.setAlwaysOnTop(true, "status");
        created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
        attentionIpc.register(windowId, "pill");
        created.on("will-move", () => { if (win === created && visible) dragging(); });
        created.on("move", () => { if (win === created && visible && dragged()) dragging(); });
        created.on("blur", () => { if (win === created && visible && expanded) setExpanded(false); });
        for (const event of ["will-navigate", "will-frame-navigate", "will-attach-webview"])
          created.webContents.on(event, event => event.preventDefault());
        created.webContents.on("before-input-event", (event, input) => {
          if (!expanded || input.type !== "keyDown" || input.key !== "Escape") return;
          event.preventDefault();
          setExpanded(false);
        });
        created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        loaded = Promise.resolve().then(() => { if (!created.isDestroyed()) return created.loadURL(loadUrlFor("pill")); });
      }
      if (!visible) refreshDisplay();
      position(); notify(); await loaded;
      // A share, lock or full screen that began while the window loaded is read before the window comes on screen.
      if (!visible) try { await presenceRefresh?.(); } catch { /* the committed presence decides below */ }
      if (win !== current || current.isDestroyed() || rows.get(item.itemId) !== row) return { shown: false, reason: "withdrawn" };
      if (!isCurrent()) { settle(item.itemId); return { shown: false, reason: "withdrawn" }; }
      const changed = reason();
      if (changed) { hideAll(); return { shown: false, reason: changed }; }
      if (!visible) { current.setFocusable(true); current.showInactive(); visible = true; followCursor(); }
      else if (!expanded) { if (wasOpen) release(current); followCursor(); }
      if (kind === "receipt") {
        row.timer = setTimer(() => { if (rows.get(item.itemId) === row) settle(item.itemId); }, 6000);
        row.timer?.unref?.();
      }
      return { shown: true };
    } catch {
      if (win === current) { clearRows(); notify(); dropWindow(); }
      return { shown: false, reason: "window" };
    }
  };
  const setExpanded = value => {
    expanded = value; fitted = null;
    if (value) { win.setFocusable(true); win.focus(); } else release(win);
    followCursor();
    position();
    notify();
  };
  return {
    show, settle, receipt: (item, options) => show({ ...item, kind: "receipt" }, options), hideAll,
    /** Finished jobs were switched off: their lines leave at once. */
    settleReceipts() { for (const [id, row] of [...rows]) if (row.item.kind === "receipt") settle(id); },
    hideIfBlocked() { if (rows.size && reason()) hideAll(); },
    /** snapshot.home = {name} when the owner has a chief of staff: with nothing waiting the pill is her home (N12). The home
     * row is shown before Needs you settles, so the pill never blinks between them. */
    async syncNeedsYou(snapshot, options) {
      // A snapshot that went stale while the window loaded must not settle the newer snapshot's row.
      const current = () => { try { return options?.isCurrent?.() !== false; } catch { return false; } };
      if (snapshot.count <= 0) {
        if (!snapshot.problem) settle(PROBLEM);
        else { const result = await show({ kind: "problem", itemId: PROBLEM, previews: snapshot.previews, name: snapshot.problem.name, problem: snapshot.problem.kind, avatar: snapshot.problem.avatar }, options); if (!current()) return result; }
        if (snapshot.home) { const result = await show({ ...snapshot.home, kind: "home", itemId: HOME, previews: snapshot.previews }, options); if (current()) settle(NEEDS_YOU); return result; }
        settle(NEEDS_YOU); settle(HOME); return;
      }
      settle(PROBLEM);
      // The home row stays under it: state() lets every other row take the pill over.
      return show({ ...snapshot, kind: "summary", itemId: NEEDS_YOU }, options);
    },
    destroy() { disposed = true; clearRows(); dropWindow(); if (!cursorDisplay) cursor.destroy(); for (const stop of subscriptions) stop(); listeners.clear(); },
    count: () => rows.size, geometryFor,
    readItems() {
      if (rows.size && reason()) hideAll();
      const entries = ordered();
      const summary = rows.get(NEEDS_YOU)?.item;
      return { previews: summary?.previews ?? true,
        items: summary?.items ?? entries.filter(row => row.item.kind !== "receipt" && live(row)).map(row => row.item),
        receipts: entries.filter(row => row.item.kind === "receipt").map(row => ({ text: row.item.receiptText,
          ...(row.item.receiptBot ? { bot: row.item.receiptBot, job: row.item.receiptJob, avatar: row.item.avatar } : {}) })),
        pill: { state: state(), count: summary?.count ?? shown().length, fromNeedsYou: Boolean(summary) }, running: [],
        chief: rows.has(HOME) ? { name: rows.get(HOME).item.name, avatar: rows.get(HOME).item.avatar } : null,
        problem: rows.has(PROBLEM) ? { kind: rows.get(PROBLEM).item.problem, name: rows.get(PROBLEM).item.name, avatar: rows.get(PROBLEM).item.avatar } : null };
    },
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    pillExpand(windowId, value) {
      if (!visible || win?.webContents.id !== windowId || reason() || !shown().length) return false;
      if (value) onPanelOpen();
      setExpanded(value === true);
      return true;
    },
    /** v2 item 6: the expanded page reports its content height; the window fits it, 36 to 560 (then the page scrolls).
     * Collapsed, hidden or another window: refused, so a late report never stretches the capsule. */
    pillFit(windowId, height) {
      if (!visible || !expanded || !win || win.isDestroyed() || win.webContents.id !== windowId || !finite(height) || height <= 0) return false;
      const next = clamp(Math.ceil(height), CAPSULE, PANEL);
      if (next !== fitted) { fitted = next; position(); }
      return true;
    },
    fold() { if (expanded) setExpanded(false); },
    isResting: windowId => win?.webContents.id === windowId && !expanded,
    pillFocus(windowId, value = true) {
      if (!win || win.isDestroyed() || win.webContents.id !== windowId) return false;
      if (!value) return true;
      if (!replyTyping || !visible || !expanded || reason()) return false;
      try { win.setFocusable(true); return true; } catch { return false; }
    },
    /** The router offers the pill rung only when show() would not refuse now (FABLE H1). A receipt also needs a pill that draws
     * it: expanded, or holding only receipts; a card on the collapsed pill takes the banner (ASTRA bfbf8f6dcc), but the expanded
     * pill draws receipts and a focused app gets no banner, so it keeps them (ASTRA bf171f19b9 precheck, Pill.tsx). */
    canShow: kind => !disposed && platform === "darwin" && !reason()
      && (kind !== "receipt" || expanded || shown().every(row => row.item.kind === "receipt")),
  };
}

/** Delivery seam, deliberately not installed in attention-main/main.mjs.
 * Forward surfaces.show('pill'|'receipt-pill', entry) here; result is string[]
 * or null. Forward close(ids, entry) here for ids beginning 'pill:'. mapItem
 * must read the validated card using entry's captured home/transport and return
 * a main-only host record with explicit previews. Never map display from an
 * unvalidated offer. host is createAttentionWindowHost's result. Wire its
 * readItems('pill') to pillWindow.readItems(), surfaceFor('pill') to 'pill',
 * pillFocus/pillExpand to the matching window methods, and replyTyping only
 * after S0 evidence. Wire privacy/presence withdrawal to pillWindow.hideAll().
 * Call dispose at shutdown (window.destroy is separate). No delivery protocol
 * is implemented here. The caller owns holding/retry when show returns null.
 */
export function createPillSurface({ pillWindow, host, mapItem }) {
  const stop = pillWindow.onChange((windowId, { discard = false } = {}) =>
    discard ? host.invalidateWindow(windowId) : host.invalidateWindow(windowId, { retainCards: true }));
  const ids = new WeakMap(); let sequence = 0, disposed = false;
  return {
    async show(rung, entry, generation = entry.generation) {
      if (disposed || (rung !== "pill" && rung !== "receipt-pill")) return null;
      const isCurrent = () => !entry.dead && !disposed && entry.generation === generation;
      if (!isCurrent()) return null;
      let item;
      try { item = await mapItem(entry); } catch { return null; }
      if (!item || !isCurrent()) return null;
      const id = `pill:${++sequence}`;
      const mapped = { ...item, itemId: id, kind: rung === "receipt-pill" ? "receipt" : entry.frame?.kind };
      const result = await (rung === "receipt-pill" ? pillWindow.receipt(mapped, { isCurrent }) : pillWindow.show(mapped, { isCurrent }));
      if (!result.shown) return null;
      if (!isCurrent()) { pillWindow.settle(id); return null; }
      let owned = ids.get(entry);
      if (!owned) { owned = new Set(); ids.set(entry, owned); }
      owned.add(id); return [id];
    },
    close(surfaceIds, entry) {
      const owned = ids.get(entry);
      for (const id of surfaceIds ?? []) if (owned?.delete(id)) pillWindow.settle(id);
    },
    dispose() { disposed = true; pillWindow.hideAll(); stop(); },
  };
}
