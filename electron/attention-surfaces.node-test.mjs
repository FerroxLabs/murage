// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createAttentionSurfaces, surfaceForKind } from "./attention-surfaces.mjs";
import { notifySurfaceDefaults } from "../shared/notify-surfaces.mjs";

const URL_FOR = { popover: "file:///app/ui/src/tray-panel/index.html", flyout: "file:///app/ui/src/tray-panel/index.html", popup: "file:///app/ui/src/tray-panel/index.html",
  pill: "file:///app/ui/src/pill/index.html", bubble: "file:///app/ui/src/float/bubble.html", dock: "file:///app/ui/src/float/dock.html" };

function rig({ previews = true, hold = null, platform = "linux", electron, presence = () => ({}), openNeedsYou } = {}) {
  const handlers = new Map(), minted = [], invalidated = [], opened = [], sent = [], targets = [], watches = [], created = [];
  const transport = { current: () => "port|pid", readCard: async () => ({ open: true }), post: async () => ({ ok: true }) };
  const attention = { epoch: "E1", open: [{ threadId: "t1", messageId: "m1", requestId: "r1", botId: "b1", display: { botName: "Ada", title: "Run a command", willRun: "ls" }, outsideOk: { flyout: true }, digest: "d".repeat(64) }] };
  const tray = { needsYou: 1, items: [], working: [{ botId: "b2", botName: "Bo", doing: "x" }], bots: [{ id: "b1", name: "Ada", chief: true }, { id: "b2", name: "Bo", chief: false }] };
  const prefs = notifySurfaceDefaults("new", "linux");
  const surfaces = createAttentionSurfaces({
    electron: electron ?? { BrowserWindow: class { constructor() { created.push(1); throw new Error("no window expected"); } static getAllWindows() { return []; } }, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 800, height: 600 } }), on() {}, removeListener() {} } },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, platform, tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: entry => { minted.push(entry); return "t".repeat(32); }, invalidateSurface: id => invalidated.push(id), act: async () => ({ ok: true }) },
    prefs: () => prefs, capabilities: () => ({ session: "x11", surfaces: {} }), presence, presenceWatch: () => { watches.push(1); return () => watches.push(-1); },
    transportFor: home => (home === "local" ? transport : null),
    readLocal: async route => { if (hold) await hold.promise; return JSON.parse(JSON.stringify(route === "/api/desktop/attention" ? attention : tray)); },
    readPreviews: async () => previews, openApp: async () => { opened.push("app"); }, openTarget: target => targets.push(target),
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
  assert.deepEqual(await r.invoke("attention-window:send-to-chief", 7, "popover", "hello"), { ok: true });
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
    assert.deepEqual(w.bounds, { x: 616, y: 38, width: 280, height: 72 });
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
  const screen = new EventEmitter(); screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  const r = rig({ electron: { BrowserWindow: Window, screen } });
  try {
    Object.assign(r.prefs, { pinnedBotId: "b1", dockBots: ["b1"] }); r.prefs.surfaces.bubble = true; r.prefs.surfaces.dock = true;
    const approval = r.attention.open;
    const dots = () => ["bubble", "dock"].map(kind => {
      const window = r.surfaces.floatWindows.status().windows.find(row => row.kind === kind);
      return [kind, r.surfaces.floatWindows.readState({ kind, windowId: window?.windowId })?.bots.find(row => row.botId === "b1")?.state];
    });
    r.attention.open = []; r.tray.needsYou = 0;
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "idle"], ["dock", "idle"]], "the pinned bot starts idle");
    r.surfaces.botFrame({ botId: "b1", state: "needs-you" });
    screen.emit("display-metrics-changed"); await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(dots(), [["bubble", "needs-you"], ["dock", "needs-you"]], "a display change syncs on the same read: the frame's dot stays (ASTRA dde1a88fb5 High)");
    r.surfaces.botFrame({ botId: "b1", state: "working" }); // the bot runs its command, then stops to ask
    r.attention.open = approval; r.tray.needsYou = 1;
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "needs-you"], ["dock", "needs-you"]], "the pinned bot asks for approval: the next roster read shows the dot");
    r.attention.open = []; r.tray.needsYou = 0;
    await r.surfaces.sync();
    assert.deepEqual(dots(), [["bubble", "idle"], ["dock", "idle"]], "the approval is answered: the dot clears");
  } finally { r.surfaces.dispose(); }
});

// N12/N13 (ledger 1026, MAIN-RULING :19584 (3) + :19593 (4)): Dictate and Call reach main by the gated Open channel only, as one-use
// capabilities for a bot main itself put in that window; main opens that bot's chat with the voice it asked for.
function voiceRig(platform) {
  let nextId = 100;
  class Window extends EventEmitter {
    constructor() {
      super();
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
    loadURL(url) { this.url = url; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.emit("closed"); }
  }
  const display = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [display];
  screen.getPrimaryDisplay = () => display;
  const presence = { locked: false, sharing: false, fullscreen: false };
  const r = rig({ platform, electron: { BrowserWindow: Window, screen }, presence: () => presence });
  r.presence = presence;
  return r;
}
const windowOf = (r, kind) => r.surfaces.floatWindows.status().windows.find(row => row.kind === kind)?.windowId;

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

const idleHome = async platform => {
  const r = voiceRig(platform);
  r.prefs.surfaces.pill = true;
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
