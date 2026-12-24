// MAIN RULING: S2 registered decisions (c33d9c254458) require the canonical
// approvalId/requestRef/actionHash on offers, card reads and answer bodies.
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFloatWindows, createFloatSurface, WAYLAND_REASON } from "./float-windows.mjs";
import { createAttentionWindowHost } from "./attention-window-host.mjs";
import { createNotifySurfaces } from "./notify-surfaces.mjs";
import { createAttentionActions } from "./attention-actions.mjs";

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function fixture({ platform = "linux", session = "x11", on = true, protect = true, loading, prefs, placementsFile, dual = false, away } = {}) {
  const windows = [], registrations = new Map(), unregistered = [], timers = new Map();
  let time = 0, timerId = 0, displaysRead = 0, cursorReads = 0, cursorX = -600;
  let p = { surfaces: { bubble: on, dock: on }, pinnedBotId: "alpha", dockBots: ["beta", "gamma"] };
  let quiet = { fullscreen: false, sharing: false, locked: false };
  let rows = ["alpha", "beta", "gamma"].map(botId => ({ botId, name: botId, state: "idle" }));
  let displays = (dual ? [1, 2] : [1]).map(id => ({ id, workArea: { x: (id - 2) * 800, y: 20, width: 800, height: 600 } }));
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.messages = []; this.visible = false; this.boundsCalls = 0;
      this.webContents = new EventEmitter(); this.webContents.id = windows.length + 1;
      this.webContents.send = (...args) => this.messages.push({ time, args });
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      windows.push(this);
    }
    setContentProtection(value) { this.protected = value; if (!protect) throw Error("protection"); }
    setAlwaysOnTop(...args) { this.top = args; }
    setVisibleOnAllWorkspaces(...args) { this.spaces = args; }
    setBounds(bounds) { this.bounds = bounds; this.boundsCalls++; }
    getBounds() { return { ...this.bounds }; }
    setFocusable(value) { this.focusable = value; }
    setSkipTaskbar(value) { this.skipTaskbar = value; }
    focus() { this.focused = true; }
    blur() { this.focused = false; this.emit("blur"); }
    isFocused() { return this.focused === true; }
    loadURL(url) { this.url = url; return loading ?? Promise.resolve(); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
  }
  const screen = new EventEmitter(), powerMonitor = new EventEmitter();
  screen.getPrimaryDisplay = () => displays[0];
  screen.getAllDisplays = () => { displaysRead++; return displays; };
  screen.getCursorScreenPoint = () => { cursorReads++; return { x: cursorX, y: 200 }; };
  screen.getDisplayNearestPoint = ({ x }) => displays.find(({ workArea }) => x >= workArea.x && x < workArea.x + workArea.width) ?? displays[0];
  const manager = createFloatWindows({ BrowserWindow: Window, screen, powerMonitor, platform,
    capabilities: () => ({ session }), prefs: prefs ?? (() => p), presence: () => quiet, botStates: () => rows,
    attentionIpc: { register: (id, kind) => registrations.set(id, kind), unregister: id => { registrations.delete(id); unregistered.push(id); } },
    loadUrlFor: kind => `file:///fixture/${kind}.html`, now: () => time, ...(placementsFile ? { placementsFile } : {}), ...(away ? { away } : {}),
    setTimer: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, at: time + delay }); return id; },
    clearTimer: id => timers.delete(id) });
  const advance = async ms => {
    const end = time + ms;
    while (true) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      time = next[1].at; timers.delete(next[0]); next[1].callback(); await settle();
    }
    time = end; await settle();
  };
  return { manager, windows, registrations, timers, unregistered, screen, powerMonitor, advance,
    active: kind => windows.filter(w => !w.destroyed && (!kind || registrations.get(w.webContents.id) === kind)),
    prefs: patch => { p = { ...p, ...patch }; }, quiet: value => { quiet = value; },
    displays: value => { displays = value; }, rows: value => { rows = value; }, reads: () => displaysRead,
    pointTo: x => { cursorX = x; }, cursorReads: () => cursorReads };
}

test("off constructs nothing, registers nothing, and leaves no timers even on state or display events", async () => {
  const f = fixture({ on: false }); await f.manager.sync(); f.manager.setBotState("alpha", "working");
  f.screen.emit("display-added"); await f.advance(5000);
  assert.equal(f.windows.length, 0); assert.equal(f.registrations.size, 0); assert.equal(f.timers.size, 0);
  f.manager.destroy();
});
for (const platform of ["linux", "darwin", "win32"]) test(`${platform}: one bubble and one dock, protected nonactivating exact-file windows`, async () => {
  const f = fixture({ platform }); await f.manager.sync(); await f.manager.sync();
  assert.equal(f.windows.length, 2); assert.equal(f.active("bubble").length, 1); assert.equal(f.active("dock").length, 1);
  assert.equal(f.timers.size, 0); assert.equal(f.cursorReads(), 0);
  for (const w of f.windows) {
    assert.equal(w.options.focusable, platform === "darwin"); assert.equal(w.options.frame, false); assert.equal(w.options.transparent, true);
    assert.equal(w.options.alwaysOnTop, true); assert.equal(w.options.skipTaskbar, true); assert.equal(w.options.show, false);
    assert.equal(w.protected, true); assert.equal(w.visible, true); assert.equal(w.focused, undefined);
    assert.deepEqual(w.top, [true, "status"]); assert.equal(w.boundsCalls, 1);
    assert.equal(w.options.webPreferences.contextIsolation, true); assert.equal(w.options.webPreferences.sandbox, true);
    assert.equal(w.options.webPreferences.nodeIntegration, false); assert.equal(w.options.webPreferences.webviewTag, false);
    assert.match(w.options.webPreferences.preload, /attention-window-preload\.cjs$/);
    assert.match(w.url, /^file:\/\/\/fixture\/(bubble|dock)\.html$/);
    if (platform === "darwin") assert.deepEqual(w.spaces, [true, { visibleOnFullScreen: false }]);
    let denied = 0; for (const event of ["will-navigate", "will-frame-navigate", "will-attach-webview"]) w.webContents.emit(event, { preventDefault: () => denied++ });
    assert.equal(denied, 3); assert.deepEqual(w.openHandler(), { action: "deny" });
  }
  f.prefs({ surfaces: { bubble: false, dock: false } }); await f.manager.sync();
  assert.equal(f.active().length, 0); assert.equal(f.registrations.size, 0); assert.equal(f.unregistered.length, 2);
  f.manager.destroy();
});
test("Wayland reports the exact reason and unknown Linux sessions create nothing", async () => {
  for (const session of ["wayland", null, "unknown"]) {
    const f = fixture({ session }); await f.manager.sync();
    assert.equal(f.windows.length, 0); assert.equal(f.manager.status().available.bubble, false);
    if (session === "wayland") assert.equal(f.manager.status().reason, "Needs an X11 session: Wayland cannot keep it on top.");
    f.manager.destroy();
  }
  assert.equal(WAYLAND_REASON.includes("X11"), true);
});
for (const platform of ["linux", "darwin", "win32"]) test(`${platform}: bubble and dock bounds stay separate with one bot per surface and expanded cards`, async () => {
  const f = fixture({ platform });
  f.rows([{ botId: "alpha", name: "alpha", state: "idle" }, { botId: "beta", name: "beta", state: "idle" }]);
  await f.manager.sync();
  const bubble = f.active("bubble")[0], dock = f.active("dock")[0];
  const info = (kind, win) => ({ kind, windowId: win.webContents.id });
  const check = area => {
    const a = bubble.bounds, b = dock.bounds;
    assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
      "bubble and dock must not intersect");
    for (const bounds of [a, b]) {
      assert.ok(bounds.width > 0 && bounds.height > 0);
      assert.ok(bounds.x >= area.x && bounds.x + bounds.width <= area.x + area.width);
      assert.ok(bounds.y >= area.y && bounds.y + bounds.height <= area.y + area.height);
    }
  };
  for (const area of [{ x: -800, y: 20, width: 800, height: 600 }, { x: -640, y: -480, width: 640, height: 480 }]) {
    f.displays([{ id: 1, workArea: area }]); await f.manager.sync();
    for (const [bubbleExpanded, dockExpanded] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
      f.manager.setExpanded(info("bubble", bubble), bubbleExpanded);
      f.manager.setExpanded(info("dock", dock), dockExpanded);
      check(area);
    }
  }
  f.manager.destroy();
});
test("only transitions push; identical states send nothing; bursts coalesce to 500ms trailing pushes per window", async () => {
  const f = fixture(); await f.manager.sync();
  const bubble = f.active("bubble")[0], docks = f.active("dock");
  assert.equal(f.manager.setBotState("alpha", "idle"), false);
  assert.equal(f.manager.setBotState("unknown", "working"), false);
  assert.equal(f.manager.setBotState("alpha", "unknown"), false);
  assert.equal(f.timers.size, 0); assert.equal(bubble.messages.length, 0);
  f.manager.setBotState("alpha", "working");
  assert.equal(bubble.messages.length, 1);
  f.manager.setBotState("beta", "working");
  f.manager.setBotState("alpha", "working"); assert.equal(f.timers.size, 0);
  await f.advance(100); f.manager.setBotState("alpha", "needs-you");
  await f.advance(100); f.manager.setBotState("alpha", "idle"); f.manager.setBotState("beta", "idle");
  assert.equal(f.timers.size, 2); await f.advance(299); assert.equal(bubble.messages.length, 1);
  await f.advance(1); assert.equal(f.timers.size, 0);
  for (const w of [bubble, ...docks]) assert.deepEqual(w.messages, [0, 500].map(time => ({ time, args: ["attention-window:changed"] })));
  assert.equal(f.manager.readState({ kind: "bubble", windowId: bubble.webContents.id }).bots[0].state, "idle");
  await f.advance(500); f.manager.setBotState("beta", "needs-you");
  assert.equal(bubble.messages.length, 2); assert.equal(docks[0].messages.length, 3);
  await f.advance(5000); assert.equal(f.timers.size, 0); f.manager.destroy();
});
for (const flag of ["fullscreen", "sharing", "locked"]) test(`${flag}: no initial window; existing windows and queued paints disappear; sync restores`, async () => {
  const f = fixture(), quiet = { fullscreen: false, sharing: false, locked: false, [flag]: true };
  f.quiet(quiet); await f.manager.sync(); assert.equal(f.windows.length, 0);
  f.quiet({ fullscreen: false, sharing: false, locked: false }); await f.manager.sync();
  for (const botId of ["alpha", "beta"]) {
    f.manager.setBotState(botId, "working"); f.manager.setBotState(botId, "needs-you");
  }
  f.quiet(quiet); await f.manager.sync();
  assert.equal(f.active().length, 0); assert.equal(f.registrations.size, 0); assert.equal(f.timers.size, 0);
  await f.advance(500); assert.ok(f.windows.every(w => w.messages.length === 1));
  f.quiet({ fullscreen: false, sharing: false, locked: false }); await f.manager.sync(); assert.equal(f.active().length, 2);
  f.manager.destroy();
});
test("unknown presence and failed content protection never show outside", async () => {
  const f = fixture(); f.quiet({}); await f.manager.sync(); assert.equal(f.windows.length, 0); f.manager.destroy();
  const g = fixture({ protect: false }); await g.manager.sync(); assert.equal(g.active().length, 0); assert.equal(g.registrations.size, 0); g.manager.destroy();
});
test("hide for an hour affects only its kind, uses one timer, restores once, and preferences cancel the hold", async () => {
  const f = fixture(); await f.manager.sync();
  f.manager.hideForAnHour("dock"); assert.equal(f.active("dock").length, 0); assert.equal(f.active("bubble").length, 1); assert.equal(f.timers.size, 1);
  f.manager.hideForAnHour("dock"); assert.equal(f.timers.size, 1);
  await f.advance(3599999); assert.equal(f.active("dock").length, 0);
  await f.advance(1); assert.equal(f.active("dock").length, 1); assert.equal(f.timers.size, 0);
  f.manager.hideForAnHour("bubble"); const stale = [...f.timers.values()][0];
  f.prefs({ pinnedBotId: "beta", dockBots: ["gamma"] }); await f.manager.sync(); assert.equal(f.timers.size, 0); assert.equal(f.active("bubble").length, 1);
  stale.callback(); await settle(); assert.equal(f.active("bubble").length, 1);
  f.manager.hideForAnHour("dock"); f.prefs({ surfaces: { bubble: false, dock: false } }); await f.manager.sync();
  assert.equal(f.timers.size, 0); await f.advance(3600000); assert.equal(f.active().length, 0); f.manager.destroy();
});
test("display bursts reconcile once and retreat to the surviving screen without replacing a window", async () => {
  const f = fixture({ dual: true }); await f.manager.sync(); const before = f.reads();
  assert.equal(f.active("dock").length, 1);
  const dock = f.active("dock")[0];
  const area = { x: 0, y: 0, width: 640, height: 480 };
  f.displays([{ id: 2, workArea: area }]);
  for (const event of ["display-added", "display-removed", "display-metrics-changed"]) f.screen.emit(event);
  await f.advance(0);
  assert.equal(f.timers.size, 0); assert.equal(f.reads(), before + 2);
  assert.equal(f.active("dock")[0], dock);
  assert.equal(dock.bounds.x + dock.bounds.width, area.width);
  assert.equal(f.windows.length, 2); f.screen.emit("display-added"); f.manager.destroy();
  assert.equal(f.screen.listenerCount("display-added"), 0); assert.equal(f.timers.size, 0);
});
for (const platform of ["linux", "darwin", "win32"]) test(`${platform}: floats follow the mouse when collapsed, pause for open cards, drags and system sleep`, async () => {
  const f = fixture({ platform, dual: true });
  f.pointTo(400); await f.manager.sync();
  const [dock] = f.active("dock"), [bubble] = f.active("bubble");
  const ids = () => f.manager.status().windows.map(row => row.displayId);
  assert.equal(f.windows.length, 2); assert.deepEqual(ids(), [2, 2]); assert.equal(f.timers.size, 1);
  f.pointTo(-400); await f.advance(150);
  assert.deepEqual(ids(), [1, 1]); assert.equal(f.active("dock")[0], dock); assert.equal(f.active("bubble")[0], bubble);
  const info = { kind: "dock", windowId: dock.webContents.id };
  f.manager.setExpanded(info, true); f.pointTo(400);
  const reads = f.cursorReads();
  await f.advance(500);
  assert.equal(f.cursorReads(), reads); assert.deepEqual(ids(), [1, 1]);
  dock.emit("blur"); assert.equal(f.manager.readState(info).expanded, false);
  assert.equal(dock.focusable, platform === "darwin"); assert.deepEqual(dock.messages.at(-1).args, ["attention-window:panel", false]);
  dock.setBounds({ ...dock.bounds, x: -790 }); dock.emit("move");
  await f.advance(149); assert.equal(f.cursorReads(), reads); assert.deepEqual(ids(), [1, 1]);
  await f.advance(251); assert.deepEqual(ids(), [2, 2]);
  f.powerMonitor.emit("suspend"); f.pointTo(-400);
  const asleep = f.cursorReads(); await f.advance(500);
  assert.equal(f.cursorReads(), asleep); assert.equal(f.timers.size, 0);
  f.powerMonitor.emit("lock-screen"); f.powerMonitor.emit("resume"); await f.advance(500);
  assert.equal(f.cursorReads(), asleep);
  f.powerMonitor.emit("unlock-screen"); await f.advance(150);
  assert.deepEqual(ids(), [1, 1]); f.manager.destroy();
});
test("pending loads cannot show after privacy, off, hour hide or destroy", async () => {
  for (const stop of [f => f.quiet({ locked: true }), f => f.prefs({ surfaces: { bubble: false, dock: false } }), f => f.manager.hideForAnHour("bubble"), f => f.manager.destroy()]) {
    let release; const loading = new Promise(resolve => { release = resolve; });
    const f = fixture({ loading }); const pending = f.manager.sync(); await settle(); stop(f); release(); await pending;
    assert.equal(f.active("bubble").length, 0); assert.ok(f.windows.filter(w => w.url?.endsWith("bubble.html")).every(w => !w.visible));
    f.manager.destroy();
  }
});
test("only a current registered kind can expand, and hidden bots or an absent pin are not exposed", async () => {
  const f = fixture(); await f.manager.sync(); const w = f.active("bubble")[0], info = { kind: "bubble", windowId: w.webContents.id };
  assert.deepEqual(f.manager.setExpanded(info, true), { ok: true }); assert.equal(w.focusable, true); assert.equal(w.bounds.width, 400);
  f.manager.setExpanded(info, false); assert.equal(w.focusable, false); assert.equal(w.bounds.width, 72);
  assert.equal(f.manager.setExpanded({ ...info, kind: "dock" }, true).ok, false);
  f.rows([{ botId: "alpha", state: "idle", hidden: true }, { botId: "beta", state: "idle", visible: false }]); await f.manager.sync();
  assert.equal(f.active("bubble").length, 0); assert.equal(f.manager.readState(info), null);
  assert.equal(f.manager.setExpanded(info, true).ok, false); f.manager.destroy();
});
test("router adapter refuses mismatched pins and unavailable windows; close invalidates without creating windows", async () => {
  const f = fixture(); const invalidated = [], surface = createFloatSurface({ floatWindows: f.manager, host: { invalidateWindow: id => invalidated.push(id) } });
  assert.equal(await surface.show({ frame: { botId: "beta" } }), null);
  const id = await surface.show({ frame: { botId: "alpha" } }); assert.match(id, /^float:bubble:\d+$/);
  surface.close(); assert.equal(invalidated.length, 1);
  f.manager.hideForAnHour("bubble"); assert.equal(await surface.show({ frame: { botId: "alpha" } }), null);
  f.manager.destroy();
});
test("external retirement refreshes the next pending bubble card even while the bot still needs attention", async () => {
  const f = fixture(), posts = [], opened = [];
  f.rows([{ botId: "alpha", name: "Alpha", state: "needs-you" }, { botId: "beta", name: "Beta", state: "idle" }]);
  const card = requestId => ({ approvalId: "approval-1", requestRef: "request-ref-1", actionHash: "a".repeat(64), botId: "alpha", home: "local", epoch: "e", threadId: "t", messageId: requestId, requestId,
    digest: "a".repeat(64), outsideOk: { bubble: true }, display: { botName: "Alpha", title: requestId, willRun: "cat notes.txt" } });
  let pending = [card("A"), card("B")];
  const actions = createAttentionActions({ lock: { locked: () => false } });
  const host = createAttentionWindowHost({ actions, floatWindows: f.manager, surfaceFor: kind => kind,
    readItems: async () => ({ previews: true, items: pending }), openTarget: target => opened.push(target),
    transportFor: () => ({ current: () => "identity", readCard: async entry => ({ ...pending.find(row => row.requestId === entry.requestId), open: true }),
      post: async body => { posts.push(body); return { ok: true }; } }) });
  const surface = createFloatSurface({ floatWindows: f.manager, host });
  await surface.show({ frame: { botId: "alpha" } });
  const bubble = f.active("bubble")[0], info = { kind: "bubble", windowId: bubble.webContents.id };
  f.manager.setExpanded(info, true);
  let view = await host.items(info), refreshes = 0;
  const old = view.bots[0].item, botKey = view.bots[0].key;
  assert.equal(old.display.title, "A");
  const send = bubble.webContents.send;
  bubble.webContents.send = (...args) => {
    send(...args);
    assert.deepEqual(args, ["attention-window:changed"]);
    refreshes++;
    void host.items(info).then(value => { view = value; });
  };
  pending = pending.slice(1); // Request A settles outside this window.
  surface.close();
  assert.equal(f.manager.setBotState("alpha", "needs-you"), false);
  await f.advance(500);
  assert.equal(refreshes, 1);
  assert.equal(view.bots[0].key, botKey);
  assert.equal(view.bots[0].state, "needs-you");
  assert.equal(view.bots[0].item.display.title, "B");
  assert.equal((await host.act(info, old.actionToken, "allow")).ok, false);
  assert.equal((await host.open(info, old.openToken)).ok, false);
  assert.equal(posts.length, 0); assert.equal(opened.length, 0);
  assert.equal((await host.open(info, view.bots[0].item.openToken)).ok, true);
  assert.equal(opened[0].messageId, "B");
  assert.equal((await host.act(info, view.bots[0].item.actionToken, "allow")).ok, true);
  assert.equal(posts.length, 1); assert.equal(posts[0].requestId, "B");
  assert.equal(f.windows.length, 2);
  f.manager.hideForAnHour("bubble"); surface.close(); await f.advance(500);
  assert.equal(refreshes, 1); assert.equal(f.windows.length, 2);
  f.manager.destroy();
});
test("roster changes remove hidden bots, retain display windows and publish once without repainting unchanged syncs", async () => {
  const f = fixture(); await f.manager.sync(); const docks = f.active("dock"), bubble = f.active("bubble")[0];
  f.rows([{ botId: "alpha", name: "alpha", state: "idle" }, { botId: "beta", name: "beta", state: "idle", hidden: true },
    { botId: "gamma", name: "gamma", state: "idle" }]);
  await f.manager.sync(); await f.manager.sync();
  assert.equal(f.windows.length, 2); assert.equal(bubble.messages.length, 0);
  for (const dock of docks) {
    assert.equal(dock.messages.length, 1);
    assert.equal(f.manager.readState({ kind: "dock", windowId: dock.webContents.id }).bots.length, 1);
  }
  assert.equal(f.timers.size, 0); f.manager.destroy();
});

test("saving a bot for an already-enabled bubble opens just that bot", async () => {
  const profile = createNotifySurfaces({ profileDir: null, platform: "darwin" });
  const f = fixture({ platform: "darwin", prefs: profile.get });
  profile.set("surfaces.bubble", true);
  await f.manager.sync();
  assert.equal(f.active("bubble").length, 0);
  profile.set("pinnedBotId", "beta");
  await f.manager.sync();
  const [bubble] = f.active("bubble");
  assert.ok(bubble?.visible);
  assert.deepEqual(f.manager.readState({ kind: "bubble", windowId: bubble.webContents.id }).bots.map(bot => bot.botId), ["beta"]);
  f.manager.destroy();
});

// N14 (ledger 1026, MAIN-RULING :19593 (5)): the owner drags the bubble or the dock (the OS emits "move");
// it snaps to the nearest edge of its display, and the place is remembered per display in a file that a restart reads back.
test("N14: a dragged bubble snaps to the nearest edge and comes back there after a restart; each display's dock keeps its own place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  try {
    const file = join(dir, "float-placements.json");
    const f = fixture({ placementsFile: file, dual: true }); await f.manager.sync();
    const bubble = f.active("bubble")[0];
    const area = { x: -800, y: 20, width: 800, height: 600 }; // display 1, the primary
    assert.deepEqual(bubble.bounds, { x: -148, y: 284, width: 72, height: 72 }, "default: right edge beside the dock, centred");
    bubble.bounds = { x: -700, y: 200, width: 72, height: 72 }; // mid-drag: the OS sends "move" all through a drag
    bubble.emit("move");
    await f.advance(100);
    bubble.bounds = { x: -760, y: 120, width: 72, height: 72 }; // dropped near the left edge
    bubble.emit("move");
    await f.advance(100);
    assert.deepEqual(bubble.bounds, { x: -760, y: 120, width: 72, height: 72 }, "nothing snaps while the owner is still dragging");
    await f.advance(300);
    assert.equal(bubble.bounds.x, area.x, "snapped to the left edge");
    assert.equal(bubble.bounds.y, 120, "kept where it was dropped along that edge");
    const [dock] = f.active("dock");
    f.pointTo(400);
    dock.bounds = { ...dock.bounds, x: 40, y: 400 }; // display 2's dock dropped near its left edge
    dock.emit("move"); await f.advance(400);
    assert.equal(dock.bounds.x, 0, "display 2's dock snapped to its left edge");
    f.pointTo(-400); await f.advance(150);
    assert.equal(dock.bounds.x, -64, "display 1's saved position was unaffected");
    f.manager.destroy();
    const again = fixture({ placementsFile: file, dual: true }); await again.manager.sync();
    assert.deepEqual(again.active("bubble")[0].bounds, { x: -800, y: 120, width: 72, height: 72 }, "same place after a restart");
    const [restored] = again.active("dock");
    assert.equal(restored.bounds.x, -64, "display 1's dock is still on the right");
    again.pointTo(400); await again.advance(150);
    assert.equal(restored.bounds.x, 0, "display 2's dock is back on its left edge");
    again.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("N14: the dock snaps to the nearest edge too, the top included; an unreadable placements file falls back to the default place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  try {
    const file = join(dir, "float-placements.json");
    writeFileSync(file, "{not json");
    const f = fixture({ placementsFile: file }); await f.manager.sync();
    const dock = f.active("dock").find(w => w.bounds.x < 0);
    assert.equal(dock.bounds.x, -64, "a broken file is ignored");
    dock.bounds = { ...dock.bounds, x: -500, y: 30 }; // dropped nearer the top than any other edge
    dock.emit("move"); await f.advance(400);
    assert.deepEqual([dock.bounds.x, dock.bounds.y], [-500, 20], "snapped to the top edge, where it was dropped along it");
    f.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("N14: a restart puts the bubble back where the placements file says", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  try {
    const file = join(dir, "float-placements.json");
    // An earlier run left the bubble on display 1's left edge.
    writeFileSync(file, JSON.stringify({ "bubble:1": { edge: "left", ratio: 0.5 } }));
    const f = fixture({ placementsFile: file }); await f.manager.sync();
    assert.deepEqual(f.active("bubble")[0].bounds, { x: -800, y: 284, width: 72, height: 72 }, "the bubble is back on display 1's left edge");
    f.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("N14: each display's dock comes back to its own place: display 2's saved place never moves display 1's dock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  try {
    const file = join(dir, "float-placements.json");
    writeFileSync(file, JSON.stringify({ "dock:2": { edge: "bottom", ratio: 0 } })); // only display 2's dock was ever moved
    const f = fixture({ placementsFile: file, dual: true }); await f.manager.sync();
    const [dock] = f.active("dock");
    assert.deepEqual([dock.bounds.x, dock.bounds.y], [-64, 259], "display 1's dock keeps the default place: places are per display");
    f.pointTo(400); await f.advance(150);
    assert.deepEqual([dock.bounds.x, dock.bounds.y], [0, 556], "display 2's dock is back on its bottom edge");
    f.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ASTRA e1f4090e80 High: a saved place skipped the default columns, so the bubble could sit on the dock and hide its controls.
test("N14: a bubble dragged onto the dock's column stays clear of the dock, after a restart and when the dock is dragged onto it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  const apart = (a, b) => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
  try {
    const file = join(dir, "float-placements.json");
    const f = fixture({ placementsFile: file }); await f.manager.sync();
    const bubble = f.active("bubble")[0], dock = f.active("dock").find(w => w.bounds.x < 0);
    bubble.bounds = { x: -60, y: 290, width: 72, height: 72 }; // dropped on the right edge, in the dock's column
    bubble.emit("move"); await f.advance(400);
    assert.equal(bubble.bounds.x + bubble.bounds.width, 0, "snapped to the right edge");
    assert.ok(apart(bubble.bounds, dock.bounds), `the bubble ${JSON.stringify(bubble.bounds)} is clear of the dock ${JSON.stringify(dock.bounds)}`);
    f.manager.destroy();
    const again = fixture({ placementsFile: file }); await again.manager.sync();
    const bubble2 = again.active("bubble")[0], dock2 = again.active("dock").find(w => w.bounds.x < 0);
    assert.ok(apart(bubble2.bounds, dock2.bounds), `after a restart the bubble ${JSON.stringify(bubble2.bounds)} is clear of the dock ${JSON.stringify(dock2.bounds)}`);
    dock2.bounds = { ...dock2.bounds, x: -790, y: bubble2.bounds.y - 20 }; // now the dock is dragged to the left edge ...
    dock2.emit("move"); await again.advance(400);
    bubble2.bounds = { ...bubble2.bounds, x: -795, y: dock2.bounds.y + 10 }; // ... and the bubble dropped right on it
    bubble2.emit("move"); await again.advance(400);
    assert.equal(dock2.bounds.x, -800, "the dock snapped to the left edge");
    assert.ok(apart(bubble2.bounds, dock2.bounds), `the bubble ${JSON.stringify(bubble2.bounds)} moved clear of the dock ${JSON.stringify(dock2.bounds)} on the left edge`);
    dock2.bounds = { ...dock2.bounds, x: -800, y: bubble2.bounds.y }; // the dock dropped on the bubble: the bubble makes room
    dock2.emit("move"); await again.advance(400);
    assert.equal(dock2.bounds.x, -800, "the dock is back on the left edge");
    assert.ok(apart(bubble2.bounds, dock2.bounds), `the bubble ${JSON.stringify(bubble2.bounds)} made room for the dock ${JSON.stringify(dock2.bounds)}`);
    again.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ASTRA 89bc9b1f2a precheck High: on a small screen an expanded dock left the bubble no free spot along its edge, and the bubble stayed on it.
test("N14: on a small screen an expanded dock or bubble never covers the other, whatever places were saved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  const apart = (a, b) => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
  try {
    const file = join(dir, "float-placements.json");
    writeFileSync(file, JSON.stringify({ "bubble:1": { edge: "right", ratio: 0.5 }, "dock:1": { edge: "right", ratio: 0.5 } }));
    const f = fixture({ placementsFile: file });
    f.displays([{ id: 1, workArea: { x: 0, y: 0, width: 440, height: 500 } }]);
    await f.manager.sync();
    const bubble = f.active("bubble")[0], dock = f.active("dock")[0];
    assert.ok(apart(bubble.bounds, dock.bounds), `collapsed: the bubble ${JSON.stringify(bubble.bounds)} is clear of the dock ${JSON.stringify(dock.bounds)}`);
    assert.deepEqual(f.manager.setExpanded({ kind: "dock", windowId: dock.webContents.id }, true), { ok: true });
    assert.ok(apart(bubble.bounds, dock.bounds), `dock expanded: the bubble ${JSON.stringify(bubble.bounds)} is clear of the dock ${JSON.stringify(dock.bounds)}`);
    f.manager.setExpanded({ kind: "bubble", windowId: bubble.webContents.id }, true);
    assert.ok(apart(bubble.bounds, dock.bounds), `bubble expanded: the bubble ${JSON.stringify(bubble.bounds)} is clear of the dock ${JSON.stringify(dock.bounds)}`);
    for (const w of [bubble, dock]) assert.ok(w.bounds.x >= 0 && w.bounds.x + w.bounds.width <= 440, `on screen: ${JSON.stringify(w.bounds)}`);
    f.manager.destroy();
    // No free spot at all: the dock saved mid-top, expanded to the full height, and the bubble expanded beside it.
    writeFileSync(file, JSON.stringify({ "bubble:1": { edge: "right", ratio: 0.5 }, "dock:1": { edge: "top", ratio: 0.5 } }));
    const g = fixture({ placementsFile: file });
    g.displays([{ id: 1, workArea: { x: 0, y: 0, width: 440, height: 500 } }]);
    await g.manager.sync();
    const b2 = g.active("bubble")[0], d2 = g.active("dock")[0];
    g.manager.setExpanded({ kind: "dock", windowId: d2.webContents.id }, true);
    g.manager.setExpanded({ kind: "bubble", windowId: b2.webContents.id }, true);
    assert.ok(apart(b2.bounds, d2.bounds), `no room: the bubble ${JSON.stringify(b2.bounds)} is clear of the dock ${JSON.stringify(d2.bounds)}`);
    g.manager.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [edge, x, y] of [["top", -400, 20], ["bottom", -130, 620]]) {
  test(`N14: a bubble dropped on the ${edge} dock slides along that edge and stays there after restart`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "float-place-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const placementsFile = join(dir, "float-placements.json");
    const f = fixture({ platform: "darwin", placementsFile }); await f.manager.sync();
    const [dock] = f.active("dock"), [bubble] = f.active("bubble");
    for (const win of [dock, bubble]) {
      win.bounds = { ...win.bounds, x, y: edge === "top" ? y + 3 : y - win.bounds.height - 3 };
      win.emit("move"); await f.advance(400);
    }
    const check = () => {
      const a = bubble.bounds, b = dock.bounds;
      assert.equal(edge === "top" ? a.y : a.y + a.height, y, "the bubble stays on the selected edge");
      assert.ok(a.x >= -800 && a.x + a.width <= 0 && (a.x + a.width <= b.x || b.x + b.width <= a.x));
    };
    check();
    const snapped = bubble.bounds;
    assert.deepEqual(f.manager.setExpanded({ kind: "dock", windowId: dock.webContents.id }, true), { ok: true });
    check();
    f.manager.destroy();
    const again = fixture({ platform: "darwin", placementsFile }); await again.manager.sync();
    assert.deepEqual(again.active("bubble")[0].bounds, snapped);
    again.manager.destroy();
  });
}

test("the pinned bubble yields to a visible strip and returns during a strip hide", async t => {
  const f = fixture({ prefs: () => ({ surfaces: { bubble: true, dock: true }, pinnedBotId: "alpha", dockBots: ["alpha"] }) });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  assert.equal(f.active("bubble").length, 0);
  assert.equal(f.active("dock").length, 1);
  f.manager.hideForAnHour("dock"); await settle();
  assert.equal(f.active("bubble").length, 1);
  await f.advance(3600000);
  assert.equal(f.active("bubble").length, 0);
});

for (const edge of ["top", "bottom"]) test(`the strip lies flat on the ${edge} edge`, async t => {
  const dir = mkdtempSync(join(tmpdir(), "float-place-"));
  const placementsFile = join(dir, "places.json");
  writeFileSync(placementsFile, JSON.stringify({ "dock:1": { edge, ratio: 0.5 } }));
  const f = fixture({ placementsFile });
  t.after(() => { f.manager.destroy(); rmSync(dir, { recursive: true, force: true }); });
  await f.manager.sync();
  const [dock] = f.active("dock");
  assert.ok(dock.bounds.width > dock.bounds.height);
  assert.equal(edge === "top" ? dock.bounds.y : dock.bounds.y + dock.bounds.height, edge === "top" ? 20 : 620);
});

test("expanding a float leaves enough width beside its rail and starts with a compact native window", async t => {
  const f = fixture({ prefs: () => ({ surfaces: { bubble: true }, pinnedBotId: "alpha" }) });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  const [bubble] = f.active("bubble");
  const info = { kind: "bubble", windowId: bubble.webContents.id };
  assert.equal(f.manager.setExpanded(info, true).ok, true);
  assert.ok(bubble.bounds.height < 520);
  assert.equal(bubble.bounds.width, 72 + 8 + 320);
});

test("while the owner works in Murage the same windows are hidden, never closed, and return on the pointer's screen", async t => {
  let working = false;
  const f = fixture({ dual: true, away: () => working });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  const [dock] = f.active("dock"), [bubble] = f.active("bubble");
  const info = { kind: "dock", windowId: dock.webContents.id };
  assert.equal(f.manager.setExpanded(info, true).ok, true);
  working = true; await f.manager.sync();
  assert.deepEqual([dock.visible, bubble.visible, dock.destroyed, bubble.destroyed], [false, false, undefined, undefined], "an unsent draft lives in the page");
  const reads = f.cursorReads(); await f.advance(2000);
  assert.equal(f.cursorReads(), reads, "nothing follows the pointer while hidden");
  f.pointTo(200); working = false; await f.manager.sync();
  assert.deepEqual([dock.visible, bubble.visible], [true, true]);
  assert.ok(dock.bounds.x >= 0, "on the pointer's screen");
  assert.equal(f.windows.length, 2, "no window was built again");
});

test("a share, lock or full-screen app hides the windows at once, before any read, and nothing follows the pointer", async t => {
  const f = fixture({ dual: true });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  const [dock] = f.active("dock"), before = { ...dock.bounds };
  f.quiet({ fullscreen: false, sharing: true, locked: false }); f.manager.present();
  assert.equal(dock.visible, false);
  f.pointTo(200); await f.advance(2000);
  assert.deepEqual(dock.bounds, before);
});

test("on Windows a click outside never takes the focus from the clicked window", async t => {
  const f = fixture({ platform: "win32" });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  const [dock] = f.active("dock"), info = { kind: "dock", windowId: dock.webContents.id };
  f.manager.setExpanded(info, true);
  dock.blur();
  assert.deepEqual([dock.focusable, dock.skipTaskbar, f.manager.status().windows.some(row => row.expanded)], [true, true, false]);
  f.manager.setExpanded(info, true); f.manager.setExpanded(info, false);
  assert.equal(dock.focusable, false, "closed by its own button");
});

test("closing a card on a Mac hands the keyboard back to the owner's app", async t => {
  const f = fixture({ platform: "darwin" });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  const [dock] = f.active("dock"), info = { kind: "dock", windowId: dock.webContents.id };
  f.manager.setExpanded(info, true); assert.equal(dock.focused, true);
  f.manager.setExpanded(info, false); assert.equal(dock.focused, false);
});

test("a dock alone keeps its layout without a bubble", async t => {
  const f = fixture({ prefs: () => ({ surfaces: { bubble: false, dock: true }, pinnedBotId: "alpha", dockBots: ["alpha"] }) });
  t.after(() => f.manager.destroy());
  await f.manager.sync(); await f.manager.sync();
  assert.deepEqual([f.active("dock").length, f.active("bubble").length], [1, 0]);
});

test("the pinned bubble returns when the last visible strip closes", async t => {
  const f = fixture({ prefs: () => ({ surfaces: { bubble: true, dock: true }, pinnedBotId: "alpha", dockBots: ["alpha"] }) });
  t.after(() => f.manager.destroy());
  await f.manager.sync();
  assert.equal(f.active("bubble").length, 0);
  const [dock] = f.active("dock");
  dock.destroy(); await settle();
  assert.equal(f.active("bubble").length, 1, "the bot is no longer in any strip");
});
