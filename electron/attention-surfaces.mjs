// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOTIFY-EVERYWHERE-1019 S6 + S9 composition (NOTIFY19f). One place that builds the attention windows' gate, the card/roster host,
// the tray panel and the floating bubble/dock, and wires their effects to main. Electron, the actions authority and every read are
// injected, so the composition runs under test with fakes; main.mjs supplies the real ones.
//
//   gate     createAttentionIpc over ONE loadUrlFor (the gate's urlFor and every window's loadURL are the same function).
//            Every window registered through it is forgotten by the host when it closes (host.invalidateWindow): tokens never outlive a window.
//   host     createAttentionWindowHost; readItems(kind) = itemsFromAttention over the current home's /api/desktop/attention and
//            /api/desktop/tray reads and the previews preference, captured together.
//   panel    createTrayPanel, built the first time it is asked for (the tray icon does not exist until the lifecycle creates it).
//   float    createFloatWindows + createFloatSurface (the router's bubble rung, handed to createAttentionMain as showSurface/closeSurface).
//
//   pill     follows the current local Needs you count on Mac; the router's pill rungs reach it through routerSurfaces.
// The shared host and items reader own refresh ordering and draft continuity for every window.
import { setTimeout as delay } from "node:timers/promises";
import { createAttentionIpc } from "./attention-ipc.mjs";
import { createAttentionWindowHost } from "./attention-window-host.mjs";
import { itemsFromAttention } from "./attention-items.mjs";
import { createFloatSurface, createFloatWindows, placementStore } from "./float-windows.mjs";
import { createTrayPanel } from "./tray-panel.mjs";
import { createPillWindow } from "./pill-window.mjs";
import { createCursorDisplay } from "./cursor-display.mjs";

/** The window-kind to outside-surface map (shared/outside-limits.mjs): the tray panel kinds are all "flyout". */
export const surfaceForKind = kind => (kind === "bubble" || kind === "dock" || kind === "pill" ? kind : "flyout");

/** The router's surface hooks as main passes them to createAttentionMain: the surfaces are built after the router, so each hook reads
 * the current composition (null before it exists: no pill, no surface). */
export function attentionRouterDeps(surfaces) {
  return {
    pillAvailable: (home, kind) => surfaces()?.routerSurfaces.pillAvailable(home, kind) === true,
    showSurface: async (rung, entry) => { const current = surfaces(); return current ? current.routerSurfaces.show(rung, entry) : null; },
    closeSurface: () => surfaces()?.routerSurfaces.close(),
    onCounts: () => { surfaces()?.routerSurfaces.counts(); },
  };
}

const PROBLEMS = ["sign-in", "no-signal", "stopped"];
const isFloat = kind => kind === "bubble" || kind === "dock";
const temporaryReadFailure = error => (error?.status >= 500 && error.status < 600) || error?.name === "TimeoutError" ||
  ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(error?.cause?.code);

export function createAttentionSurfaces({ electron, ipcMain, platform, tray, actions, prefs, capabilities, presence, presenceWatch,
  transportFor, readLocal, readPreviews, readLocalAttachment, openApp, openTarget, openNeedsYou, sendToBot, pauseAutomations, loadUrlFor,
  getSafeAreaTop, presenceRefresh, floatPlacementsFile = null, log = () => {} }) {
  const gate = createAttentionIpc({ urlFor: loadUrlFor });
  const cursorDisplay = createCursorDisplay({ screen: electron.screen, powerMonitor: electron.powerMonitor });
  const registered = new Set();
  let host = null, panel = null, disposed = false, stopWatch = null, roster = [], syncGeneration = 0, privacyEpoch = 0, botRefresh = null, focusTimer = null, wentAway = false, floatsDue = false, pillHeld = false, shownTrouble = "";
  const say = line => { try { log(line); } catch { /* logging never interrupts a surface */ } };

  const baseRegister = gate.register, baseUnregister = gate.unregister;
  gate.register = (id, kind) => { baseRegister(id, kind); registered.add(id); };
  gate.unregister = id => { baseUnregister(id); registered.delete(id); host?.invalidateWindow(id); };

  /** The owner is working in a Murage window. The floating windows are registered at the gate and never count. */
  const inApp = () => {
    try { const id = electron.BrowserWindow.getFocusedWindow?.()?.webContents.id; return id !== undefined && !registered.has(id); } catch { return false; }
  };
  /** The dock, bubble and pill leave the screen while the owner works in Murage; for the pill that reads as a full-screen app. */
  const away = () => { const now = inApp(); if (now) wentAway = true; return now; };
  const pillPresence = () => { const q = presence(); return q && away() ? { ...q, fullscreen: true } : q; };

  const readFloatSnapshot = async (includeCounts, readSnapshotPreviews, retry = true) => {
    const [tray, attention, previews] = await Promise.allSettled([
      readLocal(floatTrayRoute(undefined, includeCounts)), readLocal("/api/desktop/attention"), readSnapshotPreviews?.(),
    ]);
    for (const result of [tray, attention, previews]) {
      if (result.status === "rejected" && (!retry || !temporaryReadFailure(result.reason))) throw result.reason;
    }
    if ((tray.status === "fulfilled" && !Array.isArray(tray.value?.bots)) ||
        (attention.status === "fulfilled" && !Array.isArray(attention.value?.open))) throw new Error("Invalid floating card snapshot");
    if (tray.status === "fulfilled" && attention.status === "fulfilled" && previews.status === "fulfilled") return [tray.value, attention.value, previews.value];
    // Retry the whole snapshot once so recovery has a fresh roster and current cards.
    await delay(200);
    return readFloatSnapshot(includeCounts, readSnapshotPreviews, false);
  };

  const readItems = async kind => {
    if (isFloat(kind)) {
      const [tray, attention, previews] = await readFloatSnapshot(false, readPreviews);
      return { ...itemsFromAttention({ attention, tray, home: "local", previews: previews === true, receipts: [] }),
        floatBotIds: new Set(tray.bots.map(bot => bot?.id)) };
    }
    const [attention, trayRead, previews] = await Promise.all([readLocal("/api/desktop/attention"), readLocal("/api/desktop/tray"), readPreviews()]);
    return itemsFromAttention({ attention, tray: trayRead, home: "local", previews: previews === true, receipts: [] });
  };

  const rosterFrom = (trayRead, attention) => {
    const needs = new Set([...(attention?.open ?? []), ...(trayRead?.items ?? []).filter(row => row?.reconnectIncidentId)].map(row => row?.botId).filter(Boolean));
    const working = new Set((trayRead?.working ?? []).map(row => row?.botId).filter(Boolean));
    return (Array.isArray(trayRead?.bots) ? trayRead.bots : []).filter(bot => bot && typeof bot.id === "string").map(bot => {
      const needsYouCount = Number.isSafeInteger(bot.needsYouCount) && bot.needsYouCount >= 0 ? bot.needsYouCount : undefined;
      const problem = PROBLEMS.includes(bot.problem) ? bot.problem : null;
      const state = problem ? "problem" : (needsYouCount ?? Number(needs.has(bot.id))) > 0 ? "needs-you" : working.has(bot.id) ? "working" : "idle";
      return { botId: bot.id, name: typeof bot.name === "string" ? bot.name : "", state, problem, needsYouCount, avatar: bot.avatar,
        ...(bot.chief === true ? { chief: true } : {}) };
    });
  };

  const placements = placementStore(floatPlacementsFile); // one store: the pill, bubble and dock share the file
  const floatWindows = createFloatWindows({
    BrowserWindow: electron.BrowserWindow, screen: electron.screen, attentionIpc: gate, loadUrlFor, platform, capabilities, prefs,
    cursorDisplay, away,
    presence: () => { const q = presence() ?? {}; return { fullscreen: q.fullscreen === true, sharing: q.sharing === true, locked: q.locked === true }; },
    botStates: () => roster, placements,
    onPanelOpen: () => { pillWindow?.fold(); panel?.hide(); },
  });

  const pillWindow = platform === "darwin" ? createPillWindow({
    BrowserWindow: electron.BrowserWindow, screen: electron.screen, powerMonitor: electron.powerMonitor,
    attentionIpc: gate, loadUrlFor, platform, presence: pillPresence, presenceRefresh, getSafeAreaTop, cursorDisplay, placements,
    onPanelOpen: () => { floatWindows.fold(); panel?.hide(); },
  }) : null;
  const pillWanted = () => pillWindow && prefs()?.surfaces?.pill === true;
  /** Finished jobs on the pill have their own switch besides the pill's. */
  const receiptsWanted = () => pillWanted() === true && prefs()?.surfaces?.receipt !== false;
  const chiefHomeWanted = () => { try { return prefs()?.chiefHome === true; } catch { return false; } };
  pillWindow?.onChange((windowId, { discard }) => {
    host.invalidateWindow(windowId, discard ? undefined : { retainCards: true });
    keepWatch();
  });

  host = createAttentionWindowHost({
    actions, floatWindows, readLocalAttachment, surfaceFor: surfaceForKind, log,
    transportFor: entry => transportFor(entry.home),
    readItems: kind => kind === "pill" && pillWindow ? pillWindow.readItems() : readItems(kind),
    pillExpand: pillWindow?.pillExpand,
    pillFit: (windowId, height) => pillWindow?.pillFit?.(windowId, height) === true,
    panelFit: (windowId, height) => panel?.fit(windowId, height) === true,
    openTarget: async target => {
      if (!target || typeof target !== "object") return;
      if (target.kind === "needs-you") { await openNeedsYou(); return; }
      await openApp();
      if (target.kind === "app") return;
      const voice = target.voice === "dictate" || target.voice === "call" ? { voice: target.voice } : {};
      if (target.kind === "bot") { if (typeof target.botId === "string") openTarget({ kind: "compose", botId: target.botId, ...voice }); return; }
      if (target.kind === "chief") {
        const trayRead = await readLocal("/api/desktop/tray");
        const chief = (Array.isArray(trayRead?.bots) ? trayRead.bots : []).find(bot => bot?.chief === true && typeof bot.id === "string");
        if (chief) openTarget({ kind: "compose", botId: chief.id, ...voice });
        return;
      }
      if (target.kind === "connector") { openTarget({ kind: "connector", threadId: target.threadId, reconnectIncidentId: target.reconnectIncidentId }); return; }
      if (target.kind === "approval") openTarget({ kind: "approval", threadId: target.threadId, messageId: target.messageId, ...(target.botId ? { botId: target.botId } : {}) });
    },
    sendToChief: async (text, sendId) => sendToBot("chief", text, sendId),
    sendToPinned: async (text, sendId) => sendToBot("pinned", text, sendId),
    sendToFloatBot: (botId, text, sendId) => sendToBot({ botId }, text, sendId),
    pauseAutomations: async () => pauseAutomations(),
  });
  gate.install(ipcMain, host);

  const floatSurface = createFloatSurface({ floatWindows, host });

  /** What main hands the router (N01): the pill rungs are on when this Mac has the pill, the owner chose it, the pill can show now
   * (not full screen, sharing, locked or unknown presence) and the event is the local home's (the pill reads only the local Needs you
   * count). Otherwise the card falls to the banner. A card on the pill is the Needs you summary (a count push re-syncs it at once); a
   * finished job is a pill receipt; the bubble rung is the float surface. */
  const routerSurfaces = {
    pillAvailable: (home, kind) => home === "local" && pillWanted() === true && pillWindow?.canShow?.(kind) === true,
    show: async (rung, entry) => {
      if (rung === "bubble") { const id = await floatSurface.show(entry); return id ? [id] : null; }
      if (rung !== "receipt-pill" || !receiptsWanted()) return null;
      const id = `receipt:${entry.key}`, epoch = privacyEpoch;
      // A privacy change while the names were read leaves the receipt unnamed; one while its window loads withdraws it
      // (invalidateAll empties the pill; ASTRA 28ad215a32). A count refresh (sync) changes neither (ASTRA 66a82fdec8).
      const read = await finishedWords(entry);
      // With nothing up no watch runs, so a share that began during the read is not committed yet (ASTRA cc45fd3b8e).
      try { await presenceRefresh?.(); } catch { /* the pill checks committed presence before showing */ }
      const words = epoch === privacyEpoch ? read : { previews: false };
      // MAIN-RULING r204 (1): the switches win. The pill or its finished jobs turned off during those reads or the window load
      // never open it (ASTRA ab74171204); the pill asks before it stores a row and again before it comes on screen.
      const result = await pillWindow.receipt({ itemId: id, ...words }, { isCurrent: receiptsWanted });
      return result?.shown ? [id] : null;
    },
    close: () => floatSurface.close(),
    counts: () => { if (pillWanted()) void sync(); else changed(); },
  };

  /** MAIN-RULING r195 (5): the pill's finished-job line names the bot and the job. The offer carries ids only, so the names come
   * from the local tray read, which leaves them out with previews off (the line then stays generic). A delegated reply's ids name
   * the asking bot, not the one that finished, so it stays generic too. */
  async function finishedWords(entry) {
    const threadId = entry?.frame?.threadId, deliveryId = entry?.frame?.deliveryId;
    if (entry?.home !== "local" || typeof threadId !== "string" || !threadId || (typeof deliveryId === "string" && deliveryId.startsWith("delegation:"))) return { previews: false };
    try {
      const read = await readLocal(`${floatTrayRoute(entry.frame.botId)}&finished=${encodeURIComponent(threadId)}`);
      const finished = read?.finished;
      if (!finished || finished.threadId !== threadId || typeof finished.botName !== "string" || !finished.botName) return { previews: false };
      if (typeof entry.frame.botId === "string" && finished.botId !== entry.frame.botId) return { previews: false };
      return { previews: true, receiptBot: finished.botName, receiptJob: typeof finished.title === "string" ? finished.title : "",
        avatar: (Array.isArray(read.bots) ? read.bots : []).find(bot => bot.id === finished.botId)?.avatar };
    } catch { return { previews: false }; }
  }

  /** Windows ask for fresh content through their gated items(); this only tells them to. */
  function changed() {
    if (disposed) return;
    for (const win of electron.BrowserWindow.getAllWindows?.() ?? []) {
      let id = null;
      try { id = win.webContents?.id ?? null; } catch { id = null; }
      if (id !== null && registered.has(id)) { try { win.webContents.send("attention-window:changed"); } catch { /* a closing window */ } }
    }
  }

  /** Follow the current roster, Needs you count, and presence. New reads fence slower snapshots. With nothing waiting the pill
   * is the Chief's home (N12). */
  async function sync({ pillOnly = false } = {}) {
    if (disposed) return;
    if (!pillOnly) floatsDue = true;
    floatWindows.present();
    const ticket = ++syncGeneration;
    const current = () => !disposed && ticket === syncGeneration;
    const wantsPill = pillWanted(), wantsFloats = floatsDue && (floatWanted() || floatWindows.status().windows.length > 0);
    if (wantsPill) { pillWindow.hideIfBlocked(); if (!receiptsWanted()) pillWindow.settleReceipts(); }
    else if (pillWindow?.count()) pillWindow.hideAll();
    if (!wantsPill && !wantsFloats) { releaseWatch(); changed(); return; }
    let trayRead, attention, previews;
    try {
      if (wantsFloats) {
        [trayRead, attention, previews] = await readFloatSnapshot(true, wantsPill ? () => readPreviews().catch(() => false) : undefined);
      } else {
        [trayRead, attention, previews] = await Promise.all([
          // The float=1 roster carries each bot's problem, which the idle pill shows too (v2 item 6).
          readLocal(floatTrayRoute()), readLocal("/api/desktop/attention"), readPreviews().catch(() => false),
        ]);
      }
    } catch { /* An unavailable snapshot clears the surfaces. */ }
    if (!current()) return;
    const count = wantsPill && Number.isSafeInteger(trayRead?.needsYou) ? trayRead.needsYou : 0;
    // N12: with nothing waiting, the pill is the chief of staff's home, only when the owner has one and kept the Chief at the
    // notch (its own switch, MAIN r196). Otherwise the idle pill is hidden.
    const chief = wantsPill && chiefHomeWanted() ? (Array.isArray(trayRead?.bots) ? trayRead.bots : []).find(bot => bot?.chief === true && typeof bot.id === "string") : null;
    // v2 item 6: with nothing waiting, the first bot with a roster problem is the pill (over the home). Named only with previews on.
    const troubled = wantsPill ? troubledBot(trayRead) : null;
    shownTrouble = troubleKey(troubled);
    if (count > 0 || chief || troubled) {
      try { await presenceRefresh?.(); } catch { /* the pill checks committed presence before showing */ }
      if (!current()) return;
    }
    if (wantsPill) {
      const snapshot = itemsFromAttention({ attention, tray: trayRead, home: "local", previews });
      const avatars = new Map((Array.isArray(trayRead?.bots) ? trayRead.bots : []).filter(Boolean).map(bot => [bot.id, bot.avatar]));
      // The count snapshot has no delivery claim on the registered approval.
      const items = snapshot.items.slice(0, 100).map(item => ({ ...item, outsideOk: {}, avatar: avatars.get(item.botId) }));
      await pillWindow.syncNeedsYou({ count, items, previews: snapshot.previews,
        home: chief ? { name: typeof chief.name === "string" ? chief.name : "", avatar: chief.avatar } : null,
        problem: troubled ? { kind: troubled.problem, name: typeof troubled.name === "string" ? troubled.name : "", avatar: troubled.avatar } : null }, { isCurrent: () => current() && pillWanted() === true });
    }
    if (!current()) return;
    if (wantsFloats) {
      floatsDue = false;
      roster = rosterFrom(trayRead, attention);
      try { await floatWindows.sync(); } catch (error) { say(`attention-surfaces: float sync failed ${error?.message ?? error}`); }
    }
    if (!current()) return;
    pillHeld = count > 0 || Boolean(chief) || Boolean(troubled);
    keepWatch();
    // A pill-only refresh told the pill itself; asking a hidden card to read again could cost its draft.
    if (!pillOnly || wantsFloats) changed();
  }
  /** A waiting item or float hidden by sharing/fullscreen must see that end. Any row on the pill (a named finished job too) must
   * see a share, lock or full screen begin, as the menu bar popover does (MAIN r204); that watch ends with the last row. */
  function keepWatch() {
    if (disposed) return;
    if (floatWanted() || floatWindows.status().windows.length > 0 || (pillWanted() && (pillHeld || pillWindow.count() > 0))) {
      if (!stopWatch) stopWatch = presenceWatch?.() ?? null;
    } else releaseWatch();
  }
  function troubledBot(trayRead) {
    return (Array.isArray(trayRead?.bots) ? trayRead.bots : []).find(bot => typeof bot?.id === "string" && PROBLEMS.includes(bot.problem)) ?? null;
  }
  function troubleKey(bot) { return bot ? `${bot.problem}:${bot.id}` : ""; }
  /** With no float on, a bot update refreshes the pill only when its problem line changes: a busy bot must not redraw it. */
  async function troubleMoved() {
    try { return pillWanted() === true && troubleKey(troubledBot(await readLocal(floatTrayRoute()))) !== shownTrouble; } catch { return false; }
  }
  /** The tray read lists only the first bots; the floats also need the pinned bot and the dock picks, wherever they sort. */
  function floatTrayRoute(botId, includeCounts = true) {
    let state = null;
    try { state = prefs(); } catch { /* no preference: the plain read */ }
    const ids = [...new Set([botId, state?.pinnedBotId, ...(Array.isArray(state?.dockBots) ? state.dockBots : [])].filter(id => typeof id === "string" && id))];
    return `/api/desktop/tray?${includeCounts ? "float=1&" : ""}include=${ids.map(encodeURIComponent).join(",")}`;
  }
  function floatWanted() {
    try { const state = prefs(); return state?.surfaces?.bubble === true || state?.surfaces?.dock === true; } catch { return false; }
  }
  function releaseWatch() { if (stopWatch) { const stop = stopWatch; stopWatch = null; try { stop(); } catch { /* released */ } } }

  /** The Inbox watcher sends ids only. Refresh once after a burst of bot updates. */
  function botFrame(frame) {
    if (disposed || !frame || typeof frame.botId !== "string") return;
    if (frame.kind === "bot" && botRefresh === null && (floatWanted() || pillWanted())) {
      botRefresh = setTimeout(async () => { botRefresh = null; if (floatWanted() || await troubleMoved()) void sync(); }, 500);
      botRefresh.unref?.();
    }
    if (frame.state !== "working" && frame.state !== "needs-you" && frame.state !== "idle") return;
    const state = frame.state;
    try { floatWindows.setBotState(frame.botId, state); } catch { /* an unknown bot is ignored by the manager */ }
  }

  /** Focus moves through several windows on one click (a floating card activates the app first): act on where it settles. */
  /** The focused pill, bubble or dock with nothing open: pressed or dragged. It does not count as the owner being in Murage. */
  function restingFocus() {
    if (platform !== "darwin") return null; // elsewhere these windows refuse the focus at rest
    try {
      const win = electron.BrowserWindow.getFocusedWindow?.(), id = win?.webContents.id;
      return id !== undefined && (floatWindows.isResting(id) || pillWindow?.isResting(id) === true) ? win : null;
    } catch { return null; }
  }
  function focusChanged() {
    // Switching to Murage can give the focus to a piece pressed earlier: with the pointer elsewhere it goes on to an open Murage window.
    const resting = restingFocus();
    if (resting) try {
      const at = electron.screen.getCursorScreenPoint(), b = resting.getBounds();
      if (at.x < b.x || at.y < b.y || at.x >= b.x + b.width || at.y >= b.y + b.height) 
        electron.BrowserWindow.getAllWindows().find(win => !registered.has(win.webContents.id) && win.isVisible() && !win.isMinimized())?.focus();
    } catch { /* it keeps the focus until the next click */ }
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      // Any read may already have hidden a surface before this settles, so a return always syncs once.
      if (disposed || (!inApp() && !wentAway)) return;
      wentAway = false;
      // The floats need no new read (a failed one would close them); the pill's rows were dropped and are read again.
      floatWindows.present();
      if (pillWanted()) void sync({ pillOnly: true });
    }, 120);
    focusTimer.unref?.();
  }

  /** Privacy change, home change or teardown: every window forgets every card and token it holds. */
  function invalidateAll() {
    syncGeneration++; privacyEpoch++;
    if (pillWindow?.count()) pillWindow.hideAll();
    for (const id of [...registered]) host.invalidateWindow(id);
    changed();
  }

  /** Whether this is one of the floating windows or the panel, not a window the owner works in. */
  const owns = win => { try { return registered.has(win.webContents.id); } catch { return false; } };

  const realPanel = () => (panel ??= createTrayPanel({ BrowserWindow: electron.BrowserWindow, tray, screen: electron.screen, platform, attentionIpc: gate, loadUrlFor,
    presence: () => presence(), onPanelOpen: () => { floatWindows.fold(); pillWindow?.fold(); } }));
  const trayPanel = {
    show: bounds => realPanel().show(bounds),
    toggle: bounds => realPanel().toggle(bounds),
    hide: () => panel?.hide(),
    destroy: () => panel?.destroy(),
    isOpen: () => panel?.isOpen() === true,
  };

  function dispose() {
    disposed = true;
    clearTimeout(botRefresh); clearTimeout(focusTimer);
    if (stopWatch) { try { stopWatch(); } catch { /* released */ } stopWatch = null; }
    pillWindow?.destroy();
    try { floatWindows.destroy(); } catch { /* windows already gone */ }
    cursorDisplay.destroy();
    try { panel?.destroy(); } catch { /* window already gone */ }
    for (const id of [...registered]) host.invalidateWindow(id);
  }

  return { gate, host, floatWindows, floatSurface, routerSurfaces, trayPanel, sync, changed, botFrame, focusChanged, restingFocus, owns, invalidateAll, dispose, readItems };
}
