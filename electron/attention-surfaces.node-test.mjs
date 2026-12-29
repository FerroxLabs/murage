// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createAttentionSurfaces, surfaceForKind } from "./attention-surfaces.mjs";
import { createItemsReader } from "../src/attention-ui/items-reader.mjs";
import { createLockState } from "./lock-state.mjs"; import { createPresenceGuard } from "./presence-guard.mjs"; import { wirePresence } from "./presence-wiring.mjs"; import { notifySurfaceDefaults } from "../shared/notify-surfaces.mjs";

const URL_FOR = { popover: "file:///app/ui/src/tray-panel/index.html", flyout: "file:///app/ui/src/tray-panel/index.html", popup: "file:///app/ui/src/tray-panel/index.html",
  pill: "file:///app/ui/src/pill/index.html", bubble: "file:///app/ui/src/float/bubble.html", dock: "file:///app/ui/src/float/dock.html" };

function rig({ previews = true, hold = null, platform = "linux", electron, presence = () => ({}), presenceRefresh, presenceWatch, openNeedsYou, readLocalAttachment, beforeRead } = {}) {
  const handlers = new Map(), minted = [], invalidated = [], opened = [], sent = [], targets = [], watches = [], created = [];
  const transport = { current: () => "port|pid", readCard: async () => ({ open: true }), post: async () => ({ ok: true }) };
  const attention = { epoch: "E1", open: [{ threadId: "t1", messageId: "m1", requestId: "r1", botId: "b1", display: { botName: "Ada", title: "Run a command", willRun: "ls" }, outsideOk: { flyout: true }, digest: "d".repeat(64) }] };
  const tray = { needsYou: 1, items: [], working: [{ botId: "b2", botName: "Bo", doing: "x" }], bots: [{ id: "b1", name: "Ada", chief: true }, { id: "b2", name: "Bo", chief: false }] };
  const prefs = notifySurfaceDefaults("new", "linux");
  const surfaces = createAttentionSurfaces({
    electron: electron ?? { BrowserWindow: class { constructor() { created.push(1); throw new Error("no window expected"); } static getAllWindows() { return []; } }, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 800, height: 600 } }), on() {}, removeListener() {} } },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, platform, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: entry => { minted.push(entry); return "t".repeat(32); }, invalidateSurface: id => invalidated.push(id), act: async () => ({ ok: true }) },
    prefs: () => prefs, capabilities: () => ({ session: "x11", surfaces: {} }), presence, presenceRefresh, presenceWatch: () => { watches.push(1); const stop = presenceWatch?.(); return () => { watches.push(-1); stop?.(); }; },
    transportFor: home => (home === "local" ? transport : null),
    readLocal: async route => {
      if (hold) await hold.promise;
      if (beforeRead) await beforeRead(route);
      const body = JSON.parse(JSON.stringify(route === "/api/desktop/attention" ? attention : tray));
      // As server/tray-summary.ts: the per-bot count and problem ride only on the float=1 roster read.
      // The finished job's names ride only on its own read, and only while previews are on there.
      if (!/[?&]finished=/.test(route) || (typeof previews === "function" ? await previews() : previews) !== true) delete body.finished;
      if (route !== "/api/desktop/attention" && !/[?&]float=1(&|$)/.test(route)) body.bots = body.bots.map(({ needsYouCount, problem, ...bot }) => bot);
      return body;
    },
    readPreviews: async () => typeof previews === "function" ? previews() : previews, readLocalAttachment, openApp: async () => { opened.push("app"); }, openTarget: target => targets.push(target),
    sendToBot: async (who, text) => { sent.push([who, text]); return { ok: true }; }, pauseAutomations: async () => ({ ok: true }),
    openNeedsYou, loadUrlFor: kind => URL_FOR[kind] ?? null, log: () => {} });
  const invoke = (channel, id, kind, ...args) => handlers.get(channel)({ sender: { id }, senderFrame: { url: URL_FOR[kind], parent: null } }, ...args);
  return { surfaces, handlers, minted, invalidated, opened, sent, targets, invoke, watches, created, transport, prefs, tray, attention };
}

test("S6: the window gate serves a registered panel its cards with an action token bound to the transport it read, and refuses anyone else", async () => {
  const r = rig();
  r.surfaces.gate.register(7, "popover");
  const result = await r.invoke("attention-window:items", 7, "popover");
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 1);
  assert.match(result.items[0].actionToken, /^t+$/);
  assert.equal(r.minted[0].surface, "flyout", "the panel kinds all answer on the flyout surface");
  assert.equal(r.minted[0].transport, r.transport);
  assert.equal(r.minted[0].identity, "port|pid");
  assert.deepEqual(await r.invoke("attention-window:items", 8, "popover"), { ok: false, reason: "refused" }, "an unregistered window");
  assert.deepEqual(await r.invoke("attention-window:items", 7, "bubble"), { ok: false, reason: "refused" }, "a page that is not the one main loaded");
  assert.equal(surfaceForKind("popup"), "flyout");
  assert.equal(surfaceForKind("dock"), "dock");
});

test("S6: closing a window spends the tokens it was shown, and previews off shows no card content or action", async () => {
  const r = rig();
  r.surfaces.gate.register(7, "flyout");
  await r.invoke("attention-window:items", 7, "flyout");
  r.surfaces.gate.unregister(7);
  assert.ok(r.invalidated.length >= 1, "the host forgot the window's surface");
  assert.deepEqual(await r.invoke("attention-window:items", 7, "flyout"), { ok: false, reason: "refused" });
  const off = rig({ previews: false });
  off.surfaces.gate.register(9, "popup");
  const read = await off.invoke("attention-window:items", 9, "popup");
  assert.equal(read.items[0].display, null);
  assert.equal(read.items[0].actionToken, undefined);
  assert.equal(off.minted.length, 0);
});

test("S6: the panel's Open and Tell-the-chief effects reach main by the gated path only", async () => {
  const r = rig();
  r.surfaces.gate.register(7, "popover");
  const items = await r.invoke("attention-window:items", 7, "popover");
  const open = await r.invoke("attention-window:open", 7, "popover", items.items[0].openToken);
  assert.deepEqual(open, { ok: true });
  assert.deepEqual(r.opened, ["app"]);
  assert.deepEqual(r.targets, [{ kind: "approval", threadId: "t1", messageId: "m1", botId: "b1" }]);
  assert.deepEqual(await r.invoke("attention-window:send-to-chief", 7, "popover", "hello", "0f8fad5b-d9cb-469f-a165-70867728950e"), { ok: true });
  assert.deepEqual(r.sent, [["chief", "hello"]]);
  assert.deepEqual(await r.invoke("attention-window:open", 7, "popover", items.items[0].openToken), { ok: false, reason: "unknown" }, "an open capability is single use");
});

test("S9: with no floating surface on, sync reads the roster, creates no window and holds no presence watch; teardown is quiet", async () => {
  const r = rig();
  await r.surfaces.sync();
  assert.deepEqual(r.created, []);
  assert.deepEqual(r.watches, []);
  r.surfaces.botFrame({ botId: "b1", state: "working" });
  r.surfaces.botFrame(null);
  r.surfaces.invalidateAll();
  r.surfaces.dispose();
  await r.surfaces.sync();
  assert.deepEqual(r.created, [], "a disposed set builds nothing");
});

test("Astra r1 FIX: presence stays watched while a float is wanted, even when none is visible, and is released only when none is wanted", async () => {
  const r = rig();
  await r.surfaces.sync();
  assert.deepEqual(r.watches, [], "nothing wanted: no watch");
  r.prefs.surfaces.bubble = true;
  await r.surfaces.sync();
  await r.surfaces.sync();
  assert.deepEqual(r.watches, [1], "a wanted float holds exactly one watch although nothing is visible (a hidden float must see fullscreen or sharing end)");
  r.prefs.surfaces.bubble = false;
  await r.surfaces.sync();
  assert.deepEqual(r.watches, [1, -1], "the watch is released once nothing floating is wanted or exists");
  r.surfaces.dispose();
});

test("Astra r2 FIX: a sync that was reading when floats were switched off does not take the presence watch back", async () => {
  let release; const hold = { promise: new Promise(resolve => { release = resolve; }) };
  const r = rig({ hold });
  r.prefs.surfaces.bubble = true;
  const slow = r.surfaces.sync(); // captured "wanted" before its reads
  r.prefs.surfaces.bubble = false;
  release();
  await slow;
  assert.deepEqual(r.watches, [], "the preference is read again after the awaits: nothing wanted, nothing watched");
  r.surfaces.dispose();
});

test("Astra r1 FIX: a watcher frame with no valid state leaves the roster's dot alone", async () => {
  const set = [];
  const r = rig();
  r.surfaces.floatWindows.setBotState = (id, state) => set.push([id, state]);
  r.surfaces.botFrame({ botId: "b1" });
  r.surfaces.botFrame({ botId: "b1", state: "bogus" });
  r.surfaces.botFrame({ botId: "b1", state: "working" });
  r.surfaces.botFrame({ botId: "b1", state: "needs-you" });
  r.surfaces.botFrame({ botId: "b1", state: "idle" });
  assert.deepEqual(set, [["b1", "working"], ["b1", "needs-you"], ["b1", "idle"]], "only a frame that carries a state moves a dot");
});

test("S9: the bubble rung is the float surface the router is given", () => {
  const r = rig();
  assert.equal(typeof r.surfaces.floatSurface.show, "function");
  assert.equal(typeof r.surfaces.floatSurface.close, "function");
});

test("an existing Needs you snapshot presents a protected pill and follows preferences and committed presence", async () => {
  const windows = [];
  class Window extends EventEmitter {
    constructor() {
      super();
      windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: 42, send() {}, setWindowOpenHandler() {} });
    }
    setContentProtection(value) { this.protected = value; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces(...value) { this.workspaces = value; }
    setBounds(bounds) { this.bounds = bounds; }
    setFocusable() {}
    isDestroyed() { return false; }
    loadURL(url) { this.url = url; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.emit("closed"); }
  }
  const builtIn = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [builtIn];
  screen.getPrimaryDisplay = () => builtIn;
  const presence = { locked: false, sharing: false, fullscreen: false };
  let inboxOpens = 0;
  const hold = { promise: Promise.resolve() };
  const r = rig({ platform: "darwin", hold, electron: { BrowserWindow: Window, screen }, presence: () => presence,
    openNeedsYou: () => inboxOpens++ });
  try {
    r.prefs.surfaces.pill = true;
    // This test is about the Needs you snapshot. With a chief of staff the idle pill stays up as her home (MAIN-RULING :19584 (3),
    // witnessed by the N12 home test below), so this owner has none and the count-0 hides below still mean "nothing to show".
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 81;
    r.attention.open[0].outsideOk.pill = true;
    await r.surfaces.sync();
    const w = windows[0];
    assert.ok(w?.visible);
    assert.equal(w.protected, true);
    assert.deepEqual(w.workspaces, [true, { visibleOnFullScreen: false }]);
    assert.deepEqual(w.bounds, { x: 616, y: 44, width: 280, height: 36 }, "v2: the 36 px capsule floats 6 px under a notchless menu bar");
    assert.equal(w.url, URL_FOR.pill);
    let data = await r.invoke("attention-window:items", 42, "pill");
    assert.equal(data.pill.count, 81);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].actionToken, undefined);
    presence.fullscreen = true;
    let release;
    hold.promise = new Promise(resolve => { release = resolve; });
    const blocked = r.surfaces.sync();
    assert.equal(w.visible, false, "the committed fullscreen signal hides before the server read");
    release();
    await blocked;
    presence.fullscreen = false;
    await r.surfaces.sync();
    assert.equal(w.visible, true);
    // While the owner works in a Murage window the pill leaves; its own window having the focus never hides it.
    const focus = async window => { Window.getFocusedWindow = () => window; r.surfaces.focusChanged(); await new Promise(resolve => setTimeout(resolve, 300)); };
    await focus({ webContents: { id: 7 } });
    assert.equal(w.visible, false, "a Murage window has the focus");
    await focus(null);
    assert.equal(w.visible, true, "the owner switched to another app");
    await focus(w);
    assert.equal(w.visible, true, "the pill itself has the focus");
    await focus(null);
    // A read that hides the pill before the focus settles still brings it back once the owner is gone again.
    Window.getFocusedWindow = () => ({ webContents: { id: 7 } });
    await r.surfaces.sync();
    assert.equal(w.visible, false);
    await focus(null);
    assert.equal(w.visible, true, "a quick visit to Murage");
    r.attention.open = [];
    await r.surfaces.sync();
    data = await r.invoke("attention-window:items", 42, "pill");
    assert.equal(data.pill.count, 81);
    assert.deepEqual(await r.invoke("attention-window:open", 42, "pill", data.pill.toggleToken), { ok: true });
    assert.equal(inboxOpens, 1);
    r.tray.needsYou = 0;
    await r.surfaces.sync();
    assert.equal(w.visible, false);
    r.tray.needsYou = 1;
    await r.surfaces.sync();
    assert.equal(w.visible, true);
    hold.promise = new Promise(resolve => { release = resolve; });
    const stale = r.surfaces.sync();
    r.prefs.surfaces.pill = false;
    await r.surfaces.sync();
    assert.equal(w.visible, false);
    release();
    await stale;
    assert.equal(w.visible, false, "an older snapshot cannot reopen a disabled pill");
  } finally {
    r.surfaces.dispose();
  }
});

test("MACROW M7: the bubble and dock dot follow each roster read, not only the first one (a pending approval after an idle start shows the dot, and clears)", async () => {
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 50 + Window.count++, send() {}, setWindowOpenHandler() {} }); }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; } loadURL() { return Promise.resolve(); } showInactive() {} hide() {} destroy() { this.emit("closed"); }
  }
  Window.count = 0;
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } };
  // The dock and bubble show different bots on the active display.
  const second = { id: 2, bounds: { x: 1440, y: 0, width: 1440, height: 900 }, workArea: { x: 1440, y: 0, width: 1440, height: 900 } };
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display, second]; screen.getPrimaryDisplay = () => display;
  const r = rig({ electron: { BrowserWindow: Window, screen } });
  try {
    Object.assign(r.prefs, { pinnedBotId: "b2", dockBots: ["b1"] }); r.prefs.surfaces.bubble = true; r.prefs.surfaces.dock = true;
    const approval = [...r.attention.open, { ...r.attention.open[0], botId: "b2", threadId: "t2" }];
    const dots = () => ["bubble", "dock"].map(kind => {
      const window = r.surfaces.floatWindows.status().windows.find(row => row.kind === kind);
      return [kind, r.surfaces.floatWindows.readState({ kind, windowId: window?.windowId })?.bots.find(row => row.botId === (kind === "bubble" ? "b2" : "b1"))?.state];
    });
    r.attention.open = []; r.tray.needsYou = 0; r.tray.working = [];
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "idle"], ["dock", "idle"]], "both bots start idle");
    for (const botId of ["b1", "b2"]) r.surfaces.botFrame({ botId, state: "needs-you" });
    screen.emit("display-metrics-changed"); await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(dots(), [["bubble", "needs-you"], ["dock", "needs-you"]], "a display change syncs on the same read: the frame's dot stays (ASTRA dde1a88fb5 High)");
    for (const botId of ["b1", "b2"]) r.surfaces.botFrame({ botId, state: "working" });
    r.attention.open = approval; r.tray.needsYou = 2;
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "needs-you"], ["dock", "needs-you"]], "both bots ask for approval: the next roster read shows both dots");
    r.attention.open = []; r.tray.needsYou = 0; r.tray.working = [];
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "idle"], ["dock", "idle"]], "the approvals are answered: both dots clear");
  } finally { r.surfaces.dispose(); }
});

// N12/N13 (ledger 1026, MAIN-RULING :19584 (3) + :19593 (4)): Dictate and Call reach main by the gated Open channel only, as one-use
// capabilities for a bot main itself put in that window; main opens that bot's chat with the voice it asked for.
function voiceRig(platform, { previews = true, load, ...options } = {}) {
  let nextId = 100;
  const windows = [];
  class Window extends EventEmitter {
    constructor() {
      super(); windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: nextId++, send() {}, setWindowOpenHandler() {} });
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds) { this.bounds = bounds; }
    setFocusable() {}
    focus() {}
    isDestroyed() { return false; }
    loadURL(url) { this.url = url; return load?.(); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [display];
  screen.getPrimaryDisplay = () => display;
  const presence = { locked: false, sharing: false, fullscreen: false };
  const r = rig({ platform, previews, electron: { BrowserWindow: Window, screen }, presence: () => presence, ...options });
  r.presence = presence; r.windows = windows;
  return r;
}
const windowOf = (r, kind) => r.surfaces.floatWindows.status().windows.find(row => row.kind === kind)?.windowId;

for (const kind of ["bubble", "dock"]) {
  test(`a brief roster read failure keeps the open ${kind} window and reply identity`, async t => {
    let fail = false;
    const r = voiceRig("linux", { beforeRead: route => {
      if (!fail || !route.includes("float=1")) return;
      fail = false;
      throw Object.assign(new Error("Service unavailable"), { status: 503 });
    } });
    t.after(() => r.surfaces.dispose());
    r.prefs.surfaces[kind] = true;
    r.prefs.pinnedBotId = "b1";
    const read = id => r.invoke("attention-window:items", id, kind);
    await r.surfaces.sync();
    const id = windowOf(r, kind);
    const before = await read(id);
    assert.ok(before.items[0].cardId);
    assert.equal((await r.invoke("attention-window:set-expanded", id, kind, true)).ok, true);
    fail = true;
    await r.surfaces.sync();
    assert.equal(windowOf(r, kind), id, "the native window holding the draft stays mounted");
    assert.equal(r.surfaces.floatWindows.readState({ kind, windowId: id }).expanded, true);
    assert.equal((await read(id)).items[0].cardId, before.items[0].cardId);
    r.tray.bots = [];
    await r.surfaces.sync();
    assert.equal(windowOf(r, kind), undefined, "a successful empty roster still removes the window");
  });

  test(`a brief ${kind} card read failure renews the same reply identity`, async t => {
    let fail = false;
    const r = voiceRig("linux", { beforeRead: route => {
      if (!fail || route !== "/api/desktop/attention") return;
      fail = false;
      throw Object.assign(new Error("Service unavailable"), { status: 503 });
    } });
    t.after(() => r.surfaces.dispose());
    r.prefs.surfaces[kind] = true;
    r.prefs.pinnedBotId = "b1";
    await r.surfaces.sync();
    const id = windowOf(r, kind);
    const read = () => r.invoke("attention-window:items", id, kind);
    let state;
    const reader = createItemsReader({ read, valid: data => Array.isArray(data.bots), publish: value => { state = value; } });
    t.after(() => reader.dispose());
    const before = await reader.refresh();
    const cardId = before.items[0].cardId;
    reader.setDraft(cardId, { text: "Still writing", replying: true });
    fail = true;
    const after = await reader.refresh();
    assert.equal(state.drafts[cardId]?.text, "Still writing", "the renderer keeps the draft after recovery");
    assert.equal(after.items[0].cardId, cardId);
    assert.notEqual(after.items[0].openToken, before.items[0].openToken);
    assert.deepEqual(await r.invoke("attention-window:open", id, kind, before.items[0].openToken), { ok: false, reason: "unknown" });

    r.tray.bots = r.tray.bots.filter(bot => bot.id !== "b1");
    fail = true;
    const restricted = await reader.refresh();
    assert.deepEqual(restricted.items, [], "the retry checks the current roster even before window reconciliation");
    assert.deepEqual(state.drafts, {});
  });
}

test("a refusal alongside a temporary float read failure clears the reply without retrying", async t => {
  let failing = false;
  const attempts = [];
  const r = voiceRig("linux", { beforeRead: route => {
    if (!failing) return;
    attempts.push(route);
    const status = route === "/api/desktop/attention" ? 503 : 403;
    throw Object.assign(new Error("Snapshot unavailable"), { status });
  } });
  t.after(() => r.surfaces.dispose());
  r.prefs.surfaces.bubble = true;
  r.prefs.pinnedBotId = "b1";
  await r.surfaces.sync();
  const id = windowOf(r, "bubble");
  let state;
  const reader = createItemsReader({
    read: () => r.invoke("attention-window:items", id, "bubble"),
    valid: data => Array.isArray(data.bots),
    publish: value => { state = value; },
  });
  t.after(() => reader.dispose());
  const before = await reader.refresh();
  reader.setDraft(before.items[0].cardId, { text: "Still writing", replying: true });
  failing = true;
  assert.equal(await reader.refresh(), null);
  assert.deepEqual(attempts.map(route => route.split("?")[0]).sort(), ["/api/desktop/attention", "/api/desktop/tray"]);
  assert.deepEqual(state.drafts, {});
  assert.equal(state.failed, true);
});

test("N13: every edge-dock bot carries Dictate and Call that open that bot's chat with the voice asked for", async () => {
  const r = voiceRig("linux");
  try {
    r.prefs.surfaces.dock = true;
    r.prefs.dockBots = ["b1", "b2"]; // N11: the owner picks the dock bots (none picked = chief + pinned, which would leave out Bo)
    await r.surfaces.sync();
    const id = windowOf(r, "dock");
    assert.equal(typeof id, "number", "the dock window exists");
    const data = await r.invoke("attention-window:items", id, "dock");
    assert.deepEqual(data.bots.map(bot => bot.name), ["Ada", "Bo"]);
    const bo = data.bots[1];
    assert.match(bo.callToken ?? "", /^[0-9a-f]{32}$/, "a dock bot has a Call capability");
    assert.match(bo.dictateToken ?? "", /^[0-9a-f]{32}$/, "a dock bot has a Dictate capability");
    assert.deepEqual(await r.invoke("attention-window:open", id, "dock", bo.callToken), { ok: true });
    assert.deepEqual(r.targets, [{ kind: "compose", botId: "b2", voice: "call" }]);
    assert.deepEqual(r.opened, ["app"]);
    assert.deepEqual(await r.invoke("attention-window:open", id, "dock", bo.callToken), { ok: false, reason: "unknown" }, "single use");
    const again = await r.invoke("attention-window:items", id, "dock");
    assert.deepEqual(await r.invoke("attention-window:open", id, "dock", again.bots[0].dictateToken), { ok: true });
    assert.deepEqual(r.targets[1], { kind: "compose", botId: "b1", voice: "dictate" });
  } finally { r.surfaces.dispose(); }
});

test("fresh edge dock shows the sole chief without a pin or a saved pick", async t => {
  const r = voiceRig("linux");
  t.after(() => r.surfaces.dispose());
  r.tray.bots = [{ id: "b1", name: "Ada", chief: true }];
  r.tray.working = [];
  r.tray.needsYou = 0;
  r.attention.open = [];
  r.prefs.surfaces.dock = true;
  await r.surfaces.sync();
  const id = windowOf(r, "dock");
  assert.ok(r.windows.some(win => win.webContents.id === id && win.visible));
  const data = await r.invoke("attention-window:items", id, "dock");
  assert.deepEqual(data.bots.map(bot => bot.name), ["Ada"]);
  assert.deepEqual(r.prefs.dockBots, []);
  assert.equal(r.prefs.pinnedBotId, null);
});

test("N13: with no dock pick the default dock (chief + pinned) carries Dictate and Call on every bot", async () => {
  const r = voiceRig("linux");
  try {
    r.prefs.surfaces.dock = true;
    r.prefs.pinnedBotId = "b2"; // N11: nothing picked, so the dock is the chief (Ada) and the pinned bot (Bo)
    await r.surfaces.sync();
    const id = windowOf(r, "dock");
    assert.equal(typeof id, "number", "the dock window exists");
    const data = await r.invoke("attention-window:items", id, "dock");
    assert.deepEqual(data.bots.map(bot => bot.name), ["Ada", "Bo"]);
    for (const bot of data.bots) {
      assert.match(bot.dictateToken ?? "", /^[0-9a-f]{32}$/, `${bot.name} in the default dock has a Dictate capability`);
      assert.match(bot.callToken ?? "", /^[0-9a-f]{32}$/, `${bot.name} in the default dock has a Call capability`);
    }
    assert.deepEqual(await r.invoke("attention-window:open", id, "dock", data.bots[1].dictateToken), { ok: true });
    assert.deepEqual(r.targets, [{ kind: "compose", botId: "b2", voice: "dictate" }]);
    const again = await r.invoke("attention-window:items", id, "dock");
    assert.deepEqual(await r.invoke("attention-window:open", id, "dock", again.bots[0].callToken), { ok: true });
    assert.deepEqual(r.targets[1], { kind: "compose", botId: "b1", voice: "call" });
  } finally { r.surfaces.dispose(); }
});

test("N13: the pinned bubble carries Dictate and Call for the pinned bot", async () => {
  const r = voiceRig("linux");
  try {
    r.prefs.surfaces.bubble = true;
    r.prefs.pinnedBotId = "b2";
    await r.surfaces.sync();
    const id = windowOf(r, "bubble");
    assert.equal(typeof id, "number", "the bubble window exists");
    const data = await r.invoke("attention-window:items", id, "bubble");
    assert.deepEqual(data.bots.map(bot => bot.name), ["Bo"]);
    assert.match(data.bots[0].dictateToken ?? "", /^[0-9a-f]{32}$/, "the bubble has a Dictate capability");
    assert.deepEqual(await r.invoke("attention-window:open", id, "bubble", data.bots[0].dictateToken), { ok: true });
    assert.deepEqual(r.targets, [{ kind: "compose", botId: "b2", voice: "dictate" }]);
    const again = await r.invoke("attention-window:items", id, "bubble");
    assert.deepEqual(await r.invoke("attention-window:open", id, "bubble", again.bots[0].callToken), { ok: true });
    assert.deepEqual(r.targets[1], { kind: "compose", botId: "b2", voice: "call" });
  } finally { r.surfaces.dispose(); }
});

test("N12: the pill is the chief of staff's home: Dictate and Call open the chief's chat with the voice asked for", async () => {
  const r = voiceRig("darwin");
  try {
    r.prefs.surfaces.pill = true;
    r.prefs.chiefHome = true; // MAIN r196: the Chief at the notch is its own switch
    r.attention.open[0].outsideOk.pill = true;
    await r.surfaces.sync();
    const busy = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(busy.pill.state, "collapsed");
    assert.equal(busy.home, undefined, "Needs you has the pill: no home buttons");
    r.tray.needsYou = 0;
    r.attention.open = [];
    await r.surfaces.sync();
    const data = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(data.ok, true);
    assert.match(data.home?.dictateToken ?? "", /^[0-9a-f]{32}$/, "the pill has a Dictate capability for the chief");
    assert.deepEqual(await r.invoke("attention-window:open", 100, "pill", data.home.dictateToken), { ok: true });
    assert.deepEqual(r.targets, [{ kind: "compose", botId: "b1", voice: "dictate" }], "b1 is the chief in the tray read");
    const again = await r.invoke("attention-window:items", 100, "pill");
    assert.deepEqual(await r.invoke("attention-window:open", 100, "pill", again.home.callToken), { ok: true });
    assert.deepEqual(r.targets[1], { kind: "compose", botId: "b1", voice: "call" });
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    const none = await r.invoke("attention-window:items", 100, "pill");
    assert.deepEqual(await r.invoke("attention-window:open", 100, "pill", none.home.callToken), { ok: true });
    assert.equal(r.targets.length, 2, "no chief: nothing is opened for a voice action");
  } finally { r.surfaces.dispose(); }
});

const idleHome = async (platform, chiefHome = true, options) => {
  const r = voiceRig(platform, options);
  r.prefs.surfaces.pill = true;
  r.prefs.chiefHome = chiefHome; // MAIN r196: the Chief at the notch is its own switch
  r.tray.needsYou = 0;
  r.attention.open = [];
  await r.surfaces.sync();
  return r;
};
const pillState = async r => (await r.invoke("attention-window:items", 100, "pill")).pill?.state;

test("N12: with nothing waiting the pill stays up as the Chief's home", async () => {
  const r = await idleHome("darwin");
  try {
    const data = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(data.pill?.state, "home", "the idle pill is the chief's home, not hidden");
    assert.deepEqual(data.chief, { name: "Ada" });
    assert.equal(data.pill.count, 0);
  } finally { r.surfaces.dispose(); }
});

test("the Chief's pill gets a gated photo and withdraws it when previews turn off", async () => {
  let previews = true;
  const reads = [];
  const r = await idleHome("darwin", true, { previews: () => previews, readLocalAttachment: async path => {
    reads.push(path);
    return new Response("pixels", { headers: { "content-type": "image/png", "content-length": "6" } });
  } });
  try {
    r.tray.bots[0].avatar = { avatarCrop: "circle", avatarUrl: "/api/attachments/chief.png" };
    await r.surfaces.sync();
    const items = () => r.invoke("attention-window:items", 100, "pill");
    const visible = await items();
    assert.deepEqual(visible.chief, { name: "Ada", photo: "data:image/png;base64,cGl4ZWxz" });
    assert.deepEqual(reads, ["/api/attachments/chief.png?w=320"]);
    assert.doesNotMatch(JSON.stringify(visible), /attachments/);
    previews = false; r.surfaces.invalidateAll(); await r.surfaces.sync();
    assert.deepEqual((await items()).chief, { name: "" });
    assert.equal(reads.length, 1);
  } finally { r.surfaces.dispose(); }
});

// MAIN r196 (Sean: "Hide when idle"): the idle pill is hidden unless "Chief at the notch" is on; Needs you still shows it.
test("r196: with Chief at the notch off, nothing waiting hides the pill; the switch brings the home back", async () => {
  const r = await idleHome("darwin", false);
  try {
    const idle = await r.invoke("attention-window:items", 100, "pill");
    assert.notEqual(idle.pill?.state, "home", "Chief at the notch off: the idle pill is hidden, not the Chief's home");
    assert.equal(idle.chief ?? null, null);
    assert.equal(idle.home, undefined, "no Dictate or Call without the switch");
    r.tray.needsYou = 1;
    r.attention.open = [{ threadId: "t1", messageId: "m1", requestId: "r1", botId: "b2", display: { botName: "Bo", title: "Run" }, digest: "d".repeat(64) }];
    await r.surfaces.sync();
    assert.equal(await pillState(r), "collapsed", "Needs you still shows the pill with the switch off");
    r.tray.needsYou = 0;
    r.attention.open = [];
    r.prefs.chiefHome = true;
    await r.surfaces.sync();
    assert.equal(await pillState(r), "home", "the switch on: the idle pill is the Chief's home again");
  } finally { r.surfaces.dispose(); }
});

test("N12: a share hides the home pill and, still watching presence, it comes back when the share ends", async () => {
  const r = await idleHome("darwin");
  try {
    r.presence.sharing = true;
    await r.surfaces.sync();
    assert.notEqual(await pillState(r), "home", "a share hides it");
    assert.ok(!r.watches.includes(-1), "hidden by the share, the pill still watches presence so it can come back");
    r.presence.sharing = false;
    await r.surfaces.sync();
    assert.equal(await pillState(r), "home", "the share ended: the home pill is back");
  } finally { r.surfaces.dispose(); }
});

// GUARDS (green on base by construction: base has no home pill; proven by mutants M15/M18 and M06):
test("N12 guard: Needs you takes the home pill over; no Chief means no home", async () => {
  const r = await idleHome("darwin");
  try {
    r.tray.needsYou = 2;
    r.attention.open = [{ threadId: "t1", messageId: "m1", requestId: "r1", botId: "b2", display: { botName: "Bo", title: "Run" }, digest: "d".repeat(64) }];
    await r.surfaces.sync();
    const data = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(data.pill.state, "collapsed", "Needs you takes the pill over");
    assert.equal(data.pill.count, 2);
    assert.equal(data.home, undefined, "no home buttons while Needs you has the pill");
    r.tray.needsYou = 0;
    r.attention.open = [];
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    await r.surfaces.sync();
    assert.equal(await pillState(r), "hidden", "no chief of staff: no home pill");
  } finally { r.surfaces.dispose(); }
});

// Notify me v2 item 6 (DESIGN "States: ... / problem /"; MAIN r690: from notifyfaces' roster field). With nothing waiting, a bot with a
// problem shows the pill as that problem: "!" and the bot, named only with previews on. Needs you takes it over; it outranks the home.
// Through surfaces.sync (pill on, floats off) and the gated pill read.
for (const previews of [true, false]) test(`v2: a bot's problem shows the idle pill (previews ${previews ? "on" : "off"})`, async () => {
  const r = await idleHome("darwin", true, { previews });
  try {
    r.tray.bots[1].problem = "no-signal";
    await r.surfaces.sync();
    let data = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(data.pill?.state, "problem", "a bot with a problem shows the pill, over the Chief's home");
    assert.deepEqual(data.trouble, { kind: "no-signal", name: previews ? "Bo" : "" });
    assert.equal(data.pill.count, 0);
    assert.equal(data.home, undefined, "no home buttons while a problem has the pill");
    r.tray.needsYou = 1;
    r.attention.open = [{ threadId: "t1", messageId: "m1", requestId: "r1", botId: "b2", display: { botName: "Bo", title: "Run" }, digest: "d".repeat(64) }];
    await r.surfaces.sync();
    data = await r.invoke("attention-window:items", 100, "pill");
    assert.equal(data.pill.state, "collapsed", "Needs you takes the pill over");
    assert.equal(data.trouble, undefined);
    r.tray.needsYou = 0;
    r.attention.open = [];
    r.tray.bots[1].problem = null;
    await r.surfaces.sync();
    assert.equal(await pillState(r), "home", "the problem cleared: back to the Chief's home");
  } finally { r.surfaces.dispose(); }
});

// Notify me v2 item 6: the router's receipt rung names who finished and the job, from the finished job's own tray read, and only when
// previews are on; previews off leaves the generic line. Through routerSurfaces.show and the gated pill read.
// v2 item 6 (DESIGN "Click: opens to 380 wide, fits content"): production wiring. The expanded pill's page reports its height over
// the gated channel and main's pill window fits it; collapsed, the capsule keeps its 36 px.
test("v2: the expanded pill fits its window to the content through main's gate", async () => {
  const r = voiceRig("darwin", { previews: true });
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 1; r.attention.open[0].outsideOk.pill = true;
    await r.surfaces.sync();
    const pill = r.windows.find(win => win.url === URL_FOR.pill), id = pill.webContents.id;
    const fit = height => r.invoke("attention-window:fit-height", id, "pill", height);
    const toggle = async () => {
      const data = await r.invoke("attention-window:items", id, "pill");
      assert.deepEqual(await r.invoke("attention-window:open", id, "pill", data.pill.toggleToken), { ok: true });
    };
    assert.equal(pill.bounds.height, 36);
    await toggle(); assert.deepEqual([pill.bounds.width, pill.bounds.height], [380, 560]);
    assert.deepEqual(await fit(240), { ok: true });
    assert.deepEqual([pill.bounds.width, pill.bounds.height], [380, 240]);
    await toggle(); assert.deepEqual([pill.bounds.width, pill.bounds.height], [280, 36]);
    assert.deepEqual(await fit(240), { ok: false, reason: "window" }, "collapsed: a late report never stretches the capsule");
    assert.equal(pill.bounds.height, 36);
  } finally { r.surfaces.dispose(); }
});

// The names come from the local tray read (MAIN-RULING r195 (5)), as in the r195 tests below.
const FINISHED = { threadId: "t9", botId: "b2", botName: "Bo", title: "Weekly report" };
for (const previews of [true, false]) test(`v2: a finished job on the pill is ${previews ? "named" : "unnamed with previews off"}`, async () => {
  const r = voiceRig("darwin", { previews });
  try {
    r.prefs.surfaces.pill = true; r.prefs.receipt = true;
    r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED;
    await r.surfaces.sync();
    const ids = await r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
    assert.equal(ids?.length, 1);
    const pill = r.windows.find(win => win.url === URL_FOR.pill);
    const data = await r.invoke("attention-window:items", pill.webContents.id, "pill");
    assert.equal(data.pill.state, "finished");
    assert.deepEqual(data.receipts, [previews ? { text: "", bot: "Bo", job: "Weekly report" } : { text: "" }]);
  } finally { r.surfaces.dispose(); }
});

// ASTRA 66a82fdec8 High: production pushes counts (sync) right after starting a receipt; that refresh must not drop the name, while a
// privacy change (invalidateAll) during the preview read still must.
for (const between of ["counts", "privacy"]) test(`v2: a ${between} change while the receipt reads previews ${between === "counts" ? "keeps" : "drops"} the name`, async () => {
  const r = voiceRig("darwin");
  try {
    r.prefs.surfaces.pill = true; r.prefs.receipt = true;
    r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED;
    await r.surfaces.sync();
    const pending = r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
    if (between === "counts") r.surfaces.routerSurfaces.counts(); else r.surfaces.invalidateAll();
    assert.equal((await pending)?.length, 1);
    await new Promise(resolve => setImmediate(resolve));
    const pill = r.windows.find(win => win.url === URL_FOR.pill);
    const data = await r.invoke("attention-window:items", pill.webContents.id, "pill");
    assert.equal(data.pill.state, "finished");
    assert.deepEqual(data.receipts, [between === "counts" ? { text: "", bot: "Bo", job: "Weekly report" } : { text: "" }]);
  } finally { r.surfaces.dispose(); }
});

// ASTRA ab74171204 High (MAIN r204, r701): the switch wins. A pill turned off while a receipt waits for the previews read or the
// window load, or while a count refresh waits for the window, never opens and never names a bot.
for (const [off, at, wait] of [["pill", "receipt", "previews read"], ["pill", "receipt", "window load"], ["pill", "count", "window load"],
  ["receipt", "receipt", "previews read"], ["receipt", "receipt", "window load"]]) {
  test(`v2: the ${off} switched off during a ${at}'s ${wait} stays off`, async () => {
    let release, reached;
    const held = new Promise(resolve => { release = resolve; }), waiting = new Promise(resolve => { reached = resolve; });
    let hold = false;
    const pause = value => { if (!hold) return value; reached(); return held.then(() => value); };
    const r = voiceRig("darwin", { previews: () => wait === "previews read" ? pause(true) : true, load: () => wait === "window load" ? pause() : undefined });
    try {
      r.prefs.surfaces.pill = true;
      r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
      if (at === "receipt") { r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED; await r.surfaces.sync(); }
      hold = true;
      const pending = at === "receipt"
        ? r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } })
        : r.surfaces.sync();
      await waiting;
      hold = false; // only the receipt or refresh under test waits; main's own sync does not
      r.prefs.surfaces[off] = false;
      if (wait === "previews read") await r.surfaces.sync(); // main syncs on the switch
      release();
      const shown = await pending;
      const pill = r.windows.find(win => win.url === URL_FOR.pill);
      assert.equal(pill?.visible === true, false, "the switched-off pill never comes on screen");
      if (at === "receipt") assert.equal(shown, null, "the router is told the pill took nothing");
      if (pill) assert.doesNotMatch(JSON.stringify(await r.invoke("attention-window:items", pill.webContents.id, "pill")), /Bo/);
    } finally { release(); r.surfaces.dispose(); }
  });
}

test("v2: finished jobs switched off take a finished line off the pill at once", async () => {
  const r = voiceRig("darwin");
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED;
    await r.surfaces.sync();
    await r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
    const pill = r.windows.find(win => win.url === URL_FOR.pill);
    assert.equal(pill.visible, true);
    r.prefs.surfaces.receipt = false;
    await r.surfaces.sync(); // main syncs on the switch
    assert.equal(pill.visible, false, "the finished line leaves with its switch");
    assert.doesNotMatch(JSON.stringify(await r.invoke("attention-window:items", pill.webContents.id, "pill")), /Bo/);
  } finally { r.surfaces.dispose(); }
});

test("v2: a share that starts while a receipt reads previews keeps the pill hidden", async () => {
  let shared = false;
  const r = voiceRig("darwin", { previews: () => { shared = true; return true; }, presenceRefresh: async () => { r.presence.sharing = shared; } });
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED;
    const shown = await r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
    assert.equal(r.windows.some(win => win.visible === true), false, "no name over a share that just began");
    assert.equal(shown, null);
  } finally { r.surfaces.dispose(); }
});

test("v2: a finished job alone on the pill hides when a share starts (MAIN r204: the popover's rule)", async () => {
  const r = voiceRig("darwin");
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 0; r.attention.open = []; r.tray.finished = FINISHED;
    await r.surfaces.sync();
    const open = () => r.watches.reduce((sum, n) => sum + n, 0);
    assert.equal(open(), 0, "nothing on the pill: nothing watches");
    assert.equal((await r.surfaces.routerSurfaces.show("receipt-pill", { key: "local|E1|d1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } }))?.length, 1);
    await r.surfaces.sync(); // the count push that follows a delivery
    assert.equal(open(), 1, "the receipt is up: main watches for a share, lock or full screen");
    const pill = r.windows.find(win => win.url === URL_FOR.pill);
    assert.equal(pill.visible, true);
    r.presence.sharing = true;
    await r.surfaces.sync(); // the watch reports the share
    assert.equal(pill.visible, false);
    assert.equal(open(), 0, "the watch ends with the last row");
  } finally { r.surfaces.dispose(); }
});

test("v2: with only the pill on, a bot update shows and clears its problem, and a busy bot does not redraw it", async () => {
  const r = await idleHome("darwin");
  try {
    let pushes = 0;
    r.windows.find(win => win.url === URL_FOR.pill).webContents.send = () => { pushes++; };
    const update = async () => { r.surfaces.botFrame({ kind: "bot", botId: "b2" }); await new Promise(resolve => setTimeout(resolve, 600)); };
    r.tray.bots[1].problem = "stopped";
    await update();
    assert.equal(await pillState(r), "problem", "the stopped bot reaches the pill without waiting for the Inbox");
    pushes = 0;
    await update();
    assert.equal(pushes, 0, "nothing changed: the pill keeps its buttons");
    r.tray.bots[1].problem = null;
    await update();
    assert.equal(await pillState(r), "home");
  } finally { r.surfaces.dispose(); }
});

// MAIN-RULING r195 (5): the pill's finished-job line names the bot and the job instead of "A task has finished.". The router's
// entry carries ids only; the names come from the local tray read (which leaves them out with previews off).
test("r195 (5): a finished-job receipt on the pill carries the bot and the job from the tray read; ids that do not match stay generic", async () => {
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 77, send() {}, setWindowOpenHandler() {} }); }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; } loadURL() {} showInactive() {} hide() {} destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  const r = rig({ platform: "darwin", electron: { BrowserWindow: Window, screen }, presence: () => ({ locked: false, sharing: false, fullscreen: false }) });
  const read = r.surfaces.routerSurfaces;
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 0; r.attention.open = [];
    const receipts = async () => (await r.invoke("attention-window:items", 77, "pill")).receipts;
    const entry = (key, frame) => ({ key, home: "local", frame: { kind: "done", ...frame } });
    r.tray.finished = { threadId: "t9", botId: "b2", botName: "Bo", title: "Weekly report" };
    const shown = await read.show("receipt-pill", entry("k1", { threadId: "t9", botId: "b2", deliveryId: "d1" }));
    assert.equal(shown?.length, 1);
    assert.deepEqual(await receipts(), [{ text: "", bot: "Bo", job: "Weekly report" }]);
    // A delegated reply names the asker, not the bot that finished; a mismatched bot or thread, or no names (previews off): generic.
    for (const [key, frame, finished] of [
      ["k2", { threadId: "t9", botId: "b2", deliveryId: "delegation:m1" }, r.tray.finished],
      ["k3", { threadId: "t9", botId: "b1", deliveryId: "d3" }, r.tray.finished],
      ["k4", { threadId: "t8", botId: "b2", deliveryId: "d4" }, r.tray.finished],
      ["k5", { threadId: "t9", botId: "b2", deliveryId: "d5" }, undefined],
    ]) {
      r.tray.finished = finished;
      await read.show("receipt-pill", entry(key, frame));
      assert.deepEqual((await receipts()).at(-1), { text: "" }, key);
    }
  } finally { r.surfaces.dispose(); }
});

// ASTRA 28ad215a32 High: previews switched off while the finished-job names are being read must never put those names on the pill.
test("r195 (5): a privacy change during the finished-job read withdraws the names", async () => {
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 78, send() {}, setWindowOpenHandler() {} }); }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; } loadURL() {} showInactive() {} hide() {} destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  const hold = { promise: Promise.resolve() };
  const r = rig({ platform: "darwin", hold, electron: { BrowserWindow: Window, screen }, presence: () => ({ locked: false, sharing: false, fullscreen: false }) });
  try {
    r.prefs.surfaces.pill = true;
    r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
    r.tray.needsYou = 0; r.attention.open = [];
    r.tray.finished = { threadId: "t9", botId: "b2", botName: "Bo", title: "Weekly report" };
    let release; hold.promise = new Promise(resolve => { release = resolve; });
    const pending = r.surfaces.routerSurfaces.show("receipt-pill", { key: "k1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
    await new Promise(setImmediate);
    r.surfaces.invalidateAll(); // the owner turned previews off while the names were in flight
    release(); await pending;
    hold.promise = Promise.resolve();
    const read = await r.invoke("attention-window:items", 78, "pill");
    assert.doesNotMatch(JSON.stringify(read ?? {}), /Bo|Weekly report/);
  } finally { r.surfaces.dispose(); }
});

// ASTRA 97dda6075f High (MAIN-RULING r204 (1)): the pill switched off while the finished-job names are read never reopens it.
// ASTRA 97dda6075f High (MAIN-RULING r204 (2)): a named finished job follows the popover's rule: a share starting while it shows hides it.
const receiptRig = ({ presence = { locked: false, sharing: false, fullscreen: false }, hold = null, load = null } = {}) => {
  const windows = [];
  class Window extends EventEmitter {
    constructor() { super(); windows.push(this); this.onScreen = false; this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 79, send() {}, setWindowOpenHandler() {} }); }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; } loadURL() { return load?.promise; } showInactive() { this.onScreen = true; } hide() { this.onScreen = false; } destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  // `screenNow` is the screen; the guard commits it to `presence` only when it reads (presence-guard.mjs refresh()).
  const screenNow = { ...presence };
  const r = rig({ platform: "darwin", hold, electron: { BrowserWindow: Window, screen }, presence: () => presence, presenceRefresh: async () => { Object.assign(presence, screenNow); } });
  r.prefs.surfaces.pill = true;
  r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
  r.tray.needsYou = 0; r.attention.open = [];
  r.tray.finished = { threadId: "t9", botId: "b2", botName: "Bo", title: "Weekly report" };
  const show = () => r.surfaces.routerSurfaces.show("receipt-pill", { key: "k1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } });
  const watching = () => r.watches.reduce((sum, n) => sum + n, 0) > 0;
  const onScreen = () => windows.some(win => win.onScreen);
  return { r, windows, presence, screenNow, show, watching, onScreen, read: async () => JSON.stringify(await r.invoke("attention-window:items", 79, "pill") ?? {}) };
};

test("r204 (1): the pill switched off during the finished-job read stays off: the switch wins", async () => {
  const hold = { promise: Promise.resolve() };
  const { r, show, read } = receiptRig({ hold });
  try {
    let release; hold.promise = new Promise(resolve => { release = resolve; });
    const pending = show();
    await new Promise(setImmediate);
    r.prefs.surfaces.pill = false; await r.surfaces.sync(); // the owner turned the pill off (main.mjs refreshBadgePreferences)
    release();
    assert.equal(await pending, null, "the receipt is not shown");
    hold.promise = Promise.resolve();
    assert.doesNotMatch(await read(), /Bo|Weekly report|"finished"/);
  } finally { r.surfaces.dispose(); }
});

test("r204 (1): the pill switched off while its window loads for a finished job never comes on screen", async () => {
  const load = { promise: null };
  const { r, windows, show, watching, onScreen, read } = receiptRig({ load });
  try {
    let release; load.promise = new Promise(resolve => { release = resolve; });
    const pending = show();
    for (let i = 0; i < 20 && !windows.length; i++) await new Promise(setImmediate);
    assert.equal(windows.length, 1, "the receipt is past its read and waits for the pill window");
    r.prefs.surfaces.pill = false; // the choice alone wins, also before the sync that follows it
    release();
    assert.equal(await pending, null, "the receipt is not shown");
    assert.equal(onScreen(), false);
    assert.doesNotMatch(await read(), /Bo|Weekly report/);
    assert.equal(watching(), false, "no presence watch is left behind");
  } finally { r.surfaces.dispose(); }
});

// Train 8 merge of the two pill lanes: a privacy change empties the pill (invalidateAll), so a named receipt still loading its window
// goes with it.
test("Train 8: a privacy change while the pill window loads for a named finished job keeps it off screen", async () => {
  const load = { promise: null };
  const { r, windows, show, onScreen, read } = receiptRig({ load });
  try {
    let release; load.promise = new Promise(resolve => { release = resolve; });
    const pending = show();
    for (let i = 0; i < 20 && !windows.length; i++) await new Promise(setImmediate);
    assert.equal(windows.length, 1, "the receipt is past its read and waits for the pill window");
    r.surfaces.invalidateAll(); // the owner turned previews off
    release();
    assert.equal(await pending, null, "the named receipt is withdrawn");
    assert.equal(onScreen(), false);
    assert.doesNotMatch(await read(), /Bo|Weekly report/);
  } finally { r.surfaces.dispose(); }
});

test("r204 (2): a named finished job keeps presence watched, so a share starting while it shows hides it; the watch ends with it", async () => {
  const { r, presence, screenNow, show, watching, onScreen, read } = receiptRig();
  try {
    assert.equal((await show())?.length, 1);
    assert.equal(onScreen(), true);
    assert.match(await read(), /Weekly report/, "the owner's own screen shows the job as stored, like the popover");
    // The presence guard reports a change only while someone watches (presence-guard.mjs watch()); main then syncs (main.mjs onChange).
    // The window is checked before any items read: the renderer reads only when told something changed.
    presence.sharing = screenNow.sharing = true;
    if (watching()) await r.surfaces.sync();
    assert.equal(onScreen(), false, "a share hides the named job");
    assert.doesNotMatch(await read(), /Bo|Weekly report/);
    assert.equal(watching(), false, "nothing left on the pill: no presence watch");
  } finally { r.surfaces.dispose(); }
});

// ASTRA cc45fd3b8e High: nothing watches presence until a row is up, so a share that begins while the receipt is pending is known
// only to a fresh read.
test("r204 (2): a share starting while the finished job's names are read keeps the names off a pill already on screen", async () => {
  const hold = { promise: Promise.resolve() };
  const { r, screenNow, show, onScreen, read } = receiptRig({ hold });
  try {
    r.tray.needsYou = 1; await r.surfaces.sync();
    assert.equal(onScreen(), true, "the pill is up with its Needs you count");
    let release; hold.promise = new Promise(resolve => { release = resolve; });
    const pending = show();
    await new Promise(setImmediate);
    screenNow.sharing = true;
    release();
    assert.equal(await pending, null, "a share is on: no named receipt");
    hold.promise = Promise.resolve();
    assert.doesNotMatch(await read(), /Bo|Weekly report/);
    assert.equal(onScreen(), false);
  } finally { r.surfaces.dispose(); }
});

test("r204 (2): a share starting while the pill window loads for a finished job never puts it on screen", async () => {
  const load = { promise: null };
  const { r, windows, screenNow, show, watching, onScreen } = receiptRig({ load });
  try {
    let release; load.promise = new Promise(resolve => { release = resolve; });
    const pending = show();
    for (let i = 0; i < 20 && !windows.length; i++) await new Promise(setImmediate);
    assert.equal(windows.length, 1, "the receipt is past its read and waits for the pill window");
    screenNow.sharing = true;
    release();
    assert.equal(await pending, null, "a share is on: no receipt");
    assert.equal(onScreen(), false);
    assert.equal(watching(), false, "no presence watch is left behind");
  } finally { r.surfaces.dispose(); }
});

// The same rule through the real presence guard, lock state and wiring, joined as main.mjs joins them: only the native readers are
// fixtures. A lock is tried with its OS event, and with the event missing so that only the lock reader knows.
const guardedRig = ({ hold = null, load = null } = {}) => {
  const windows = [], native = { fullscreen: false, sharing: false, focus: false }, os = { locked: false, changed: null, tick: null };
  class Window extends EventEmitter {
    constructor() { super(); windows.push(this); this.onScreen = false; this.everShown = false; this.webContents = new EventEmitter(); Object.assign(this.webContents, { id: 80, send() {}, setWindowOpenHandler() {} }); }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; } loadURL() { return load?.promise; } showInactive() { this.onScreen = this.everShown = true; } hide() { this.onScreen = false; } destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  const powerMonitor = new EventEmitter();
  const lock = createLockState({ powerMonitor, readLocked: async () => os.locked });
  const guard = createPresenceGuard({ platform: "darwin", lock, setTimer: fn => { os.tick = fn; return 1; }, clearTimer: () => { os.tick = null; },
    addon: { read: () => ({ ...native }), onChange: fn => { os.changed = fn; return () => { os.changed = null; }; } } });
  const off = wirePresence({ lock, presenceGuard: guard, attentionMain: { quietChanged() {}, reconcile() {} }, powerMonitor });
  const r = rig({ platform: "darwin", hold, electron: { BrowserWindow: Window, screen, powerMonitor }, presence: () => guard.quiet(), presenceRefresh: () => guard.refresh(), presenceWatch: () => guard.watch() });
  guard.onChange(() => { void r.surfaces.sync(); });
  r.prefs.surfaces.pill = true;
  r.tray.bots = r.tray.bots.map(bot => ({ ...bot, chief: false }));
  r.tray.needsYou = 0; r.attention.open = [];
  r.tray.finished = { threadId: "t9", botId: "b2", botName: "Bo", title: "Weekly report" };
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(setImmediate); };
  const begin = {
    "a share": () => { native.sharing = true; os.changed?.(); },
    "full screen": () => { native.fullscreen = true; os.changed?.(); },
    "a lock": () => { os.locked = true; powerMonitor.emit("lock-screen"); },
    "a lock without its event": () => { os.locked = true; os.tick?.(); },
  };
  return { r, windows, guard, begin, settle,
    show: () => r.surfaces.routerSurfaces.show("receipt-pill", { key: "k1", home: "local", frame: { kind: "done", threadId: "t9", botId: "b2", deliveryId: "d1" } }),
    onScreen: () => windows.some(win => win.onScreen), everShown: () => windows.some(win => win.everShown),
    read: async () => JSON.stringify(await r.invoke("attention-window:items", 80, "pill") ?? {}),
    end: () => { r.surfaces.dispose(); off(); guard.dispose(); } };
};

for (const signal of ["a share", "full screen", "a lock", "a lock without its event"]) {
  test(`r204 (2) presence guard: ${signal} beginning while a named finished job shows hides it`, async () => {
    const g = guardedRig();
    try {
      assert.equal((await g.show())?.length, 1);
      assert.equal(g.onScreen(), true);
      assert.match(await g.read(), /Weekly report/);
      g.begin[signal](); await g.settle();
      assert.equal(g.onScreen(), false, `${signal} hides the named job`);
      assert.doesNotMatch(await g.read(), /Bo|Weekly report/);
      assert.equal(g.guard.polling, false, "nothing left on the pill: the guard stops polling");
    } finally { g.end(); }
  });

  test(`r204 (2) presence guard: ${signal} beginning while the names are read never shows the finished job`, async () => {
    const hold = { promise: Promise.resolve() }, g = guardedRig({ hold });
    try {
      let release; hold.promise = new Promise(resolve => { release = resolve; });
      const pending = g.show();
      await g.settle();
      g.begin[signal]();
      release(); await pending; hold.promise = Promise.resolve();
      assert.equal(g.everShown(), false, `${signal} began first: the finished job never comes on screen`);
      assert.doesNotMatch(await g.read(), /Bo|Weekly report/);
    } finally { g.end(); }
  });

  test(`r204 (2) presence guard: ${signal} beginning while the pill window loads never shows the finished job`, async () => {
    const load = { promise: null }, g = guardedRig({ load });
    try {
      let release; load.promise = new Promise(resolve => { release = resolve; });
      const pending = g.show();
      await g.settle();
      assert.equal(g.windows.length, 1, "the receipt waits for the pill window");
      g.begin[signal]();
      release(); await pending;
      assert.equal(g.everShown(), false, `${signal} began first: the finished job never comes on screen`);
      assert.doesNotMatch(await g.read(), /Bo|Weekly report/);
    } finally { g.end(); }
  });
}

async function panelRig(t, options = {}) {
  const windows = [];
  class Window extends EventEmitter {
    constructor() {
      super(); windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: windows.length, send() {}, setWindowOpenHandler() {} });
    }
    static getAllWindows() { return windows; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds) { this.bounds = bounds; }
    setFocusable(value) { this.focusable = value; }
    showInactive() { this.visible = true; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.emit("closed"); }
  }
  const screen = new EventEmitter();
  const displays = [0, 1000].map((x, id) => ({ id, internal: id === 0, workArea: { x, y: 20, width: 1000, height: 800 } }));
  Object.assign(screen, { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0], getDisplayNearestPoint: () => displays[0] });
  const r = rig({ ...options, platform: "darwin", electron: { BrowserWindow: Window, screen }, presence: () => ({ fullscreen: false, sharing: false, locked: false }) });
  t.after(() => r.surfaces.dispose());
  Object.assign(r.prefs.surfaces, { bubble: true, dock: true, pill: true });
  Object.assign(r.prefs, { pinnedBotId: "b2", dockBots: ["b1"] });
  await r.surfaces.sync();
  const byKind = kind => windows.find(w => w.url === URL_FOR[kind]);
  const pill = byKind("pill"), bubble = byKind("bubble"), dock = byKind("dock");
  const pillItems = () => r.invoke("attention-window:items", pill.webContents.id, "pill");
  const expandPill = async () => r.invoke("attention-window:open", pill.webContents.id, "pill", (await pillItems()).pill.toggleToken);
  const expand = (kind, win) => r.invoke("attention-window:set-expanded", win.webContents.id, kind, true);

  const tray = () => r.surfaces.trayPanel.show();
  r.screen = screen;
  return { r, pill, bubble, dock, windows, expandPill, pillItems, expand, tray, byKind };
}

test("single panel: tray opening folds a bubble", async t => {
  const { r, bubble, expand, tray } = await panelRig(t);
  assert.equal((await expand("bubble", bubble)).ok, true);
  await tray();
  assert.equal(r.surfaces.floatWindows.readState({ kind: "bubble", windowId: bubble.webContents.id }).expanded, false, "tray opening collapses the bubble");
});

test("single panel: pill opening closes a tray", async t => {
  const { r, expandPill, tray } = await panelRig(t);
  await tray();
  assert.equal((await expandPill()).ok, true);
  assert.equal(r.surfaces.trayPanel.isOpen(), false, "pill opening closes the tray");
});

test("single panel: dock opening folds a pill", async t => {
  const { dock, expand, expandPill, pillItems } = await panelRig(t);
  assert.equal((await expandPill()).ok, true);
  assert.equal((await expand("dock", dock)).ok, true);
  assert.equal((await pillItems()).pill.state, "collapsed", "dock opening collapses the pill");
});

test("single panel: only one dock window exists with two displays", async t => {
  const { dock, windows, expand } = await panelRig(t);
  assert.equal(windows.filter(w => w.url === URL_FOR.dock).length, 1);
  assert.equal((await expand("dock", dock)).ok, true);
  assert.equal(dock.focusable, true);
});

test("single panel: bubble opening folds a dock", async t => {
  const { r, bubble, dock, expand } = await panelRig(t);
  assert.equal((await expand("dock", dock)).ok, true);
  assert.equal((await expand("bubble", bubble)).ok, true);
  assert.equal(r.surfaces.floatWindows.readState({ kind: "dock", windowId: dock.webContents.id }).expanded, false, "bubble opening folds the dock");
});

test("the float IPC fits the native window to its measured card height and rejects oversize or collapsed updates", async t => {
  const { r, bubble, expand } = await panelRig(t);
  const height = value => r.invoke("attention-window:resize-float", bubble.webContents.id, "bubble", value);
  await expand("bubble", bubble);
  assert.ok(bubble.bounds.height < 520, "opening is compact before measurement");
  assert.equal((await height(182)).ok, true);
  assert.equal(bubble.bounds.height, 182);
  assert.equal((await height(999)).ok, false);
  assert.equal(bubble.bounds.height, 182);
  assert.equal((await height(560)).ok, true);
  assert.equal(bubble.bounds.height, 560);
  assert.equal((await height(110)).ok, true);
  assert.equal(bubble.bounds.height, 110);
  await r.invoke("attention-window:set-expanded", bubble.webContents.id, "bubble", false);
  assert.equal((await height(400)).ok, false);
  assert.equal(bubble.bounds.height, 72);
});

test("the idle strip sends to its selected bot using a one-use capability that cannot be spent by another window", async t => {
  const { r } = await panelRig(t, { previews: false });
  // Make both strip bots idle and keep the panel fixture's separate bubble out of this case.
  r.prefs.surfaces.bubble = false;
  r.prefs.dockBots = ["b1", "b2"];
  r.attention.open = [];
  await r.surfaces.sync();
  const ids = r.surfaces.floatWindows.status().windows.filter(win => win.kind === "dock").map(win => win.windowId);
  const [id, otherId] = ids;
  const items = await r.invoke("attention-window:items", id, "dock");
  const second = items.bots[1];
  assert.equal(second.name, "");
  assert.equal(second.item, null);
  const send = (windowId, token, text = "  hello  ") => r.handlers.get("attention-window:send-to-float-bot")?.(
    { sender: { id: windowId }, senderFrame: { url: URL_FOR.dock, parent: null } }, token, text, "0f8fad5b-d9cb-469f-a165-70867728950e");
  await r.invoke("attention-window:set-expanded", id, "dock", true);
  await send(otherId, second.messageToken);
  assert.deepEqual(r.sent, []);
  await send(id, second.messageToken);
  assert.deepEqual(r.sent, [[{ botId: "b2" }, "hello"]]);
  await send(id, second.messageToken);
  await send(id, "b1");
  assert.deepEqual(r.sent, [[{ botId: "b2" }, "hello"]]);
  const pending = await r.invoke("attention-window:items", id, "dock");
  await r.invoke("attention-window:set-expanded", id, "dock", false);
  await send(id, pending.bots[0].messageToken);
  assert.equal(r.sent.length, 1);
});

const escapePanel = win => win.webContents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "Escape" });

test("Escape folds the tray through the native input event", async t => {
  const { r, tray, byKind } = await panelRig(t);
  await tray();
  escapePanel(byKind("popover"));
  assert.equal(r.surfaces.trayPanel.isOpen(), false);
});

test("Escape folds the pill through the native input event", async t => {
  const { pill, expandPill, pillItems } = await panelRig(t);
  assert.equal((await expandPill()).ok, true);
  escapePanel(pill);
  assert.equal((await pillItems()).pill.state, "collapsed");
});

test("single panel: tray opening folds a pill", async t => {
  const { expandPill, pillItems, tray } = await panelRig(t);
  assert.equal((await expandPill()).ok, true);
  await tray();
  assert.equal((await pillItems()).pill.state, "collapsed");
});

test("single panel: pill opening folds a dock", async t => {
  const { r, dock, expand, expandPill } = await panelRig(t);
  assert.equal((await expand("dock", dock)).ok, true);
  assert.equal((await expandPill()).ok, true);
  assert.equal(r.surfaces.floatWindows.readState({ kind: "dock", windowId: dock.webContents.id }).expanded, false);
});

test("a pressed pill or dock is not the owner in Murage, and switching to Murage gives the keyboard to its window", async t => {
  const { r, pill, dock, expand } = await panelRig(t);
  const Window = pill.constructor;
  let focused = null, at = { x: 0, y: 0 }, mainFocus = 0;
  Window.getFocusedWindow = () => focused;
  r.screen.getCursorScreenPoint = () => at;
  for (const w of [pill, dock]) {
    w.getBounds = () => w.bounds; focused = w; at = { x: w.bounds.x + 1, y: w.bounds.y + 1 };
    assert.equal(r.surfaces.restingFocus(), w); r.surfaces.focusChanged(); assert.equal(mainFocus, 0); assert.equal(w.visible, true);
  }
  const main = new Window(); Object.assign(main, { isVisible: () => true, isMinimized: () => false, focus() { mainFocus++; focused = main; } });
  for (const w of [pill, dock]) w.isVisible = () => true;
  at = { x: 500, y: 700 }; r.surfaces.focusChanged(); assert.equal(mainFocus, 1); assert.equal(r.surfaces.restingFocus(), null);
  await expand("dock", dock); focused = dock; assert.equal(r.surfaces.restingFocus(), null, "an open card is in use");
});

test("single panel: float opening closes a tray", async t => {
  const { r, bubble, expand, tray } = await panelRig(t);
  await tray();
  assert.equal((await expand("bubble", bubble)).ok, true);
  assert.equal(r.surfaces.trayPanel.isOpen(), false);
});

for (const kind of ["bubble", "dock"]) test(`float roster: ${kind} sends per-bot count, problem and gated artwork`, async () => {
  let previews = true;
  const photos = [];
  const photo = "data:image/png;base64,cGl4ZWxz";
  const response = () => new Response("pixels", { headers: { "content-type": "image/png", "content-length": "6" } });
  const r = voiceRig("linux", { previews: () => previews, readLocalAttachment: async path => { photos.push(path); return response(); } });
  try {
    r.prefs.surfaces[kind] = true;
    r.prefs.pinnedBotId = "b1";
    r.prefs.dockBots = ["b1", "b2"];
    Object.assign(r.tray.bots[0], { needsYouCount: 4, problem: "sign-in", avatar: {
      color: "blue", mascotBody: "star", mascotProp: "glasses", avatarUrl: "/api/attachments/portrait.png", avatarCrop: "square",
    } });
    Object.assign(r.tray.bots[1], { needsYouCount: 0, problem: null });
    await r.surfaces.sync();
    const read = () => r.invoke("attention-window:items", windowOf(r, kind), kind);
    const visible = (await read()).bots[0];
    assert.deepEqual([visible.state, visible.problem, visible.needsYouCount, visible.avatar?.color, visible.avatar?.mascotBody, visible.avatar?.mascotProp, visible.avatar?.photo], ["problem", "sign-in", 4, "blue", "star", "glasses", photo]);
    assert.deepEqual(photos, ["/api/attachments/portrait.png?w=320"]);
    assert.equal(visible.avatar.avatarUrl, undefined);
    if (kind === "dock") assert.equal((await read()).bots[1].state, "working");
    previews = false;
    r.surfaces.invalidateAll();
    const fetchesBefore = photos.length;
    const hidden = (await read()).bots[0];
    assert.deepEqual([hidden.name, hidden.avatar, hidden.problem, hidden.needsYouCount, hidden.item.display], ["", undefined, undefined, 4, null]);
    assert.equal(photos.length, fetchesBefore);
    previews = true;
    r.tray.bots[0].problem = null;
    r.tray.bots[0].needsYouCount = 2;
    await r.surfaces.sync();
    const repaired = (await read()).bots[0];
    assert.deepEqual([repaired.state, repaired.needsYouCount], ["needs-you", 2]);
  } finally { r.surfaces.dispose(); }
});

test("float roster: a photo read overtaken by previews-off cannot commit", async () => {
  let previews = true, release;
  const pending = new Promise(resolve => { release = resolve; });
  const r = voiceRig("linux", { previews: () => previews, readLocalAttachment: () => pending });
  try {
    r.prefs.surfaces.bubble = true;
    r.prefs.pinnedBotId = "b1";
    r.tray.bots[0].avatar = { color: "blue", avatarUrl: "/api/attachments/portrait.png", avatarCrop: "circle" };
    await r.surfaces.sync();
    const read = () => r.invoke("attention-window:items", windowOf(r, "bubble"), "bubble");
    const old = read();
    await new Promise(resolve => setImmediate(resolve));
    previews = false;
    r.surfaces.invalidateAll();
    release(new Response("pixels", { headers: { "content-type": "image/png", "content-length": "6" } }));
    assert.deepEqual(await old, { ok: false, reason: "discarded" });
    assert.equal((await read()).bots[0].avatar, undefined);
  } finally { r.surfaces.dispose(); }
});

test("float roster: a watcher event carries a working, problem and recovered bot through the gated items read", async () => {
  const r = voiceRig("linux");
  try {
    r.prefs.surfaces.bubble = true;
    r.prefs.pinnedBotId = "b2";
    await r.surfaces.sync();
    const state = async () => (await r.invoke("attention-window:items", windowOf(r, "bubble"), "bubble")).bots[0].state;
    const update = async () => {
      r.surfaces.botFrame({ kind: "bot", botId: "b2" });
      await new Promise(resolve => setTimeout(resolve, 600));
    };
    assert.equal(await state(), "working");
    r.tray.bots[1].problem = "no-signal";
    await update();
    assert.equal(await state(), "problem");
    r.tray.bots[1].problem = null;
    r.tray.working = [];
    await update();
    assert.equal(await state(), "idle");
  } finally { r.surfaces.dispose(); }
});
