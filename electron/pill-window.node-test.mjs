// MAIN RULING: S2 registered decisions (c33d9c254458) require the canonical
// approvalId/requestRef/actionHash on offers, card reads and answer bodies.
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPillWindow, createPillSurface } from "./pill-window.mjs";
import { createAttentionWindowHost } from "./attention-window-host.mjs";
import { createAttentionActions } from "./attention-actions.mjs";
import { createAttentionIpc } from "./attention-ipc.mjs";
import { createAttentionRouter } from "./attention-router.mjs";

const quiet = { locked: false, sharing: false, fullscreen: false };
const item = (itemId, extra = {}) => ({ approvalId: "approval-1", requestRef: "request-ref-1", actionHash: "a".repeat(64), itemId, kind: "approval", previews: true, createdAt: 10,
  home: "local", epoch: "epoch", threadId: `thread-${itemId}`, messageId: `message-${itemId}`, requestId: `request-${itemId}`,
  digest: "a".repeat(64), outsideOk: { pill: true },
  display: { botName: "Chief", title: "Read notes", willRun: "cat notes.txt\ncat details.txt" }, ...extra });
function fixture(options = {}) {
  const windows = [], timers = new Map(), registered = [], unregistered = [], invalidated = [], posts = [], opened = [];
  let time = 0, nextTimer = 0, currentPresence = { ...quiet }, releaseLoad;
  const load = options.pending ? new Promise(resolve => { releaseLoad = resolve; }) : Promise.resolve();
  class Window extends EventEmitter {
    constructor(config) {
      super(); this.config = config; this.boundsCalls = []; this.focusCalls = 0; this.inactiveCalls = 0; this.focusable = false;
      this.webContents = new EventEmitter(); this.webContents.id = windows.length + 1;
      this.webContents.send = (...args) => { this.lastMessage = args; };
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      windows.push(this);
    }
    setBounds(bounds) { this.boundsCalls.push(bounds); this.bounds = bounds; }
    getBounds() { return { ...this.bounds }; }
    setContentProtection(value) { if (options.protection === false) throw Error("unavailable"); this.protected = value; }
    setAlwaysOnTop(...args) { this.top = args; }
    setVisibleOnAllWorkspaces(...args) { this.workspaces = args; }
    setFocusable(value) { this.focusable = value; }
    showInactive() { this.inactiveCalls++; this.visible = true; }
    focus() { this.focusCalls++; }
    show() { throw Error("must use showInactive"); }
    hide() { this.visible = false; }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    loadURL(url) { this.url = url; return load; }
  }
  const internal = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1600, height: 1000 }, workArea: { x: 0, y: 24, width: 1600, height: 976 },
    auxiliaryTopLeftArea: { x: 0, y: 0, width: 700, height: 32 }, auxiliaryTopRightArea: { x: 820, y: 0, width: 780, height: 32 } };
  const external = { id: 2, internal: false, bounds: { x: -1200, y: -300, width: 1200, height: 900 }, workArea: { x: -1200, y: -276, width: 1200, height: 876 } };
  const screen = new EventEmitter(), powerMonitor = new EventEmitter(); let display = internal, cursorReads = 0;
  screen.getAllDisplays = () => [internal, external];
  screen.getPrimaryDisplay = () => display;
  if (options.follow) {
    screen.getCursorScreenPoint = () => { cursorReads++; return { x: display.workArea.x, y: display.workArea.y }; };
    screen.getDisplayNearestPoint = () => display;
  }
  const urlFor = kind => `file:///fixture/${kind}.html`;
  const ipc = createAttentionIpc({ urlFor });
  const pill = createPillWindow({ BrowserWindow: Window, screen, powerMonitor, platform: options.platform ?? "darwin", loadUrlFor: urlFor,
    attentionIpc: { register(id, kind) { registered.push([id, kind]); ipc.register(id, kind); }, unregister(id) { unregistered.push(id); ipc.unregister(id); } },
    now: () => time, setTimer: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, at: time + delay, delay }); return id; },
    clearTimer: id => timers.delete(id), presence: () => currentPresence, getSafeAreaTop: id => id === 1 ? 32 : 0, placements: options.placements,
    replyTyping: options.replyTyping ?? false });
  const actions = createAttentionActions({ lock: { locked: () => currentPresence?.locked !== false } });
  const host = createAttentionWindowHost({ actions, readItems: () => pill.readItems(), surfaceFor: () => "pill",
    replyTyping: options.replyTyping ?? false, pillFocus: pill.pillFocus, pillExpand: pill.pillExpand, pillFit: pill.pillFit,
    transportFor: row => ({ current: () => "identity", readCard: async () => ({ ...row, open: true }), post: async body => { posts.push(body); return { ok: true }; } }),
    openTarget: target => opened.push(target) });
  if (!options.isolated) pill.onChange((id, { discard }) => { invalidated.push(id); host.invalidateWindow(id, discard ? undefined : { retainCards: true }); });
  const tick = ms => {
    const end = time + ms;
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      time = due[1].at; timers.delete(due[0]); due[1].callback();
    }
    time = end;
  };
  return { pill, host, actions, ipc, info: { kind: "pill", windowId: 1 }, windows, timers, registered, unregistered, invalidated, posts, opened,
    internal, external, screen, powerMonitor, tick, releaseLoad: () => releaseLoad(), setPresence: value => { currentPresence = value; },
    pointTo: value => { display = value; }, cursorReads: () => cursorReads };
}

test("five states, oldest-first order including Chief questions, and duplicate items", async () => {
  const f = fixture(); assert.equal(f.windows.length, 0); assert.equal(f.pill.readItems().pill.state, "hidden"); assert.equal(f.timers.size, 0);
  assert.deepEqual(await f.pill.show(item("new", { createdAt: 30 })), { shown: true });
  assert.equal(f.pill.readItems().pill.state, "collapsed");
  assert.equal(f.pill.pillExpand(1, true), true); assert.equal(f.pill.readItems().pill.state, "expanded");
  await f.pill.show(item("old", { kind: "question", createdAt: 5 }));
  await f.pill.show(item("new", { createdAt: 99 }));
  assert.equal(f.pill.count(), 2); assert.equal(f.windows.length, 1);
  assert.equal(f.pill.readItems().pill.state, "stacked");
  const data = await f.host.items(f.info);
  assert.equal(data.items[0].actionToken, undefined); assert.ok(data.items[1].actionToken);
  assert.deepEqual(f.pill.readItems().items.map(row => row.itemId), ["old", "new"]);
  await f.host.open(f.info, data.items[0].openToken); assert.equal(f.opened[0].threadId, "thread-old"); assert.equal(f.posts.length, 0);
  f.pill.settle("old"); f.pill.settle("new"); assert.equal(f.pill.count(), 0); assert.equal(f.windows[0].visible, false);
  await f.pill.receipt({ itemId: "done", previews: true, receiptText: "Chief finished" });
  assert.equal(f.pill.readItems().pill.state, "finished"); assert.equal(f.pill.readItems().receipts[0].text, "Chief finished");
  f.tick(5999); assert.equal(f.pill.count(), 1); f.tick(1); assert.equal(f.pill.count(), 0);
  assert.equal(f.pill.readItems().pill.state, "hidden"); f.pill.destroy();
});
test("idle teardown is exactly two minutes, re-show cancels it, and stale callbacks cannot destroy the panel", async () => {
  const f = fixture(); await f.pill.show(item("a")); f.pill.settle("a");
  const stale = [...f.timers.values()][0]; assert.equal(stale.delay, 120000);
  f.tick(119999); assert.equal(f.windows[0].isDestroyed(), false);
  await f.pill.show(item("b")); stale.callback(); assert.equal(f.windows[0].isDestroyed(), false); assert.equal(f.timers.size, 0);
  f.pill.hideAll(); f.tick(120000); assert.equal(f.windows[0].isDestroyed(), true); assert.deepEqual(f.unregistered, [1]);
  assert.equal(f.ipc.size(), 0); await f.pill.show(item("c")); assert.equal(f.windows.length, 2);
  f.pill.destroy(); assert.equal(f.timers.size, 0); assert.equal(f.screen.listenerCount("display-added"), 0);
});
for (const key of ["fullscreen", "sharing", "locked"]) test(`${key} refuses show and receipts without creating a window`, async () => {
  const f = fixture(); f.setPresence({ ...quiet, [key]: true });
  assert.deepEqual(await f.pill.show(item("a")), { shown: false, reason: key });
  assert.deepEqual(await f.pill.receipt({ itemId: "done" }), { shown: false, reason: key });
  assert.equal(f.windows.length, 0); assert.equal(f.pill.count(), 0); assert.equal(f.timers.size, 0); f.pill.destroy();
});
test("unknown presence, non-Mac and protection failure show nothing", async () => {
  for (const p of [null, {}, { ...quiet, sharing: "unknown" }]) {
    const f = fixture(); f.setPresence(p); assert.equal((await f.pill.show(item("a"))).shown, false); assert.equal(f.windows.length, 0); f.pill.destroy();
  }
  const linux = fixture({ platform: "linux" }); assert.equal((await linux.pill.show(item("a"))).reason, "platform"); assert.equal(linux.windows.length, 0); linux.pill.destroy();
  const f = fixture({ protection: false }); assert.equal((await f.pill.show(item("a"))).shown, false);
  assert.equal(f.windows[0].inactiveCalls, 0); assert.equal(f.windows[0].isDestroyed(), true); assert.equal(f.pill.count(), 0); f.pill.destroy();
});
test("show, Allow and Deny never focus; panel privacy, workspace, IPC and navigation settings hold", async () => {
  const f = fixture(); await f.pill.show(item("a")); const w = f.windows[0];
  assert.equal(w.config.type, "panel"); assert.equal(w.config.frame, false); assert.equal(w.config.transparent, true);
  assert.equal(w.config.focusable, true); assert.equal(w.protected, true); assert.deepEqual(w.top, [true, "status"]);
  assert.deepEqual(w.workspaces, [true, { visibleOnFullScreen: false }]); assert.equal(w.url, "file:///fixture/pill.html");
  assert.deepEqual(f.registered, [[1, "pill"]]);
  assert.deepEqual({ ...w.config.webPreferences, preload: "preload" }, { preload: "preload", contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false });
  assert.match(w.config.webPreferences.preload, /attention-window-preload.cjs$/);
  let prevented = 0;
  for (const event of ["will-navigate", "will-frame-navigate", "will-attach-webview"]) w.webContents.emit(event, { preventDefault() { prevented++; } });
  assert.equal(prevented, 3); assert.deepEqual(w.openHandler(), { action: "deny" });
  for (const action of ["allow", "deny"]) {
    const data = await f.host.items(f.info); assert.equal((await f.host.act(f.info, data.items[0].actionToken, action)).ok, true);
    assert.equal(w.focusCalls, 0);
  }
  assert.equal(f.posts.length, 2); assert.equal(w.inactiveCalls, 1); f.pill.destroy();
});
test("notch geometry uses auxiliary areas and clamps to each display's work area (v2: 36 px capsule, 6 px under a notchless menu bar)", async () => {
  const f = fixture(); assert.deepEqual(f.pill.geometryFor(f.internal), { x: 620, y: 32, width: 280, height: 36 });
  assert.deepEqual(f.pill.geometryFor({ ...f.internal, id: 3 }), { x: 660, y: 30, width: 280, height: 36 });
  assert.deepEqual(f.pill.geometryFor({ ...f.internal, workArea: f.internal.bounds }), { x: 620, y: 32, width: 280, height: 36 });
  assert.deepEqual(f.pill.geometryFor(f.external), { x: -740, y: -270, width: 280, height: 36 });
  await f.pill.show(item("a")); f.pointTo(f.external); await f.pill.show(item("b"));
  assert.deepEqual(f.windows[0].bounds, f.pill.geometryFor(f.internal)); assert.equal(f.windows.length, 1);
  f.pill.pillExpand(1, true); assert.equal(f.windows[0].bounds.width, 380); assert.equal(f.windows[0].bounds.height, 560); f.pill.destroy();
});
test("display bursts and wake coalesce once, never create idle windows or revive hidden content", async () => {
  const f = fixture(); f.screen.emit("display-added"); f.powerMonitor.emit("resume"); assert.equal(f.timers.size, 0);
  await f.pill.show(item("a")); const before = f.windows[0].boundsCalls.length; f.pointTo(f.external);
  for (const event of ["display-metrics-changed", "display-added", "display-removed", "display-sleep", "display-wake"]) f.screen.emit(event);
  f.powerMonitor.emit("resume"); assert.equal(f.timers.size, 1); f.tick(0);
  assert.equal(f.windows[0].boundsCalls.length, before + 1); assert.equal(f.windows.length, 1);
  f.powerMonitor.emit("suspend"); assert.equal(f.pill.count(), 0); assert.equal(f.windows[0].visible, false);
  f.powerMonitor.emit("resume"); f.tick(0); assert.equal(f.windows[0].visible, false); f.pill.destroy();
});
test("the pill moves from the notch to the mouse's screen only after blur, retaining Reply identity", async t => {
  const f = fixture({ follow: true });
  t.after(() => f.pill.destroy());
  f.pointTo(f.external);
  await f.pill.show(item("a"));
  const [win] = f.windows;
  assert.deepEqual(win.bounds, f.pill.geometryFor(f.external));
  f.pointTo(f.internal); f.tick(150);
  assert.deepEqual(win.bounds, f.pill.geometryFor(f.internal));
  assert.equal(f.pill.pillExpand(1, true), true);
  assert.equal(win.focusable, true); assert.equal(win.focusCalls, 1);
  const card = (await f.host.items(f.info)).items[0];
  f.pointTo(f.external);
  const reads = f.cursorReads();
  f.tick(1000); assert.equal(f.cursorReads(), reads);
  assert.deepEqual(win.bounds, f.pill.geometryFor(f.internal));
  win.emit("blur");
  assert.equal(f.pill.readItems().pill.state, "collapsed"); assert.equal(f.pill.isResting(1), true);
  assert.equal((await f.host.items(f.info)).items[0].cardId, card.cardId);
  assert.equal((await f.host.act(f.info, card.actionToken, "allow")).ok, false);
  f.tick(150);
  assert.deepEqual(win.bounds, f.pill.geometryFor(f.external)); assert.equal(f.windows.length, 1);
  f.powerMonitor.emit("lock-screen");
  const locked = f.cursorReads();
  f.tick(2000); assert.equal(f.cursorReads(), locked); assert.equal(win.visible, false);
});
test("late loads cannot show after withdrawal, destruction or changed presence", async () => {
  for (const withdrawal of [f => f.pill.hideAll(), f => f.pill.destroy(), f => f.setPresence({ ...quiet, locked: true })]) {
    const f = fixture({ pending: true }); const pending = f.pill.show(item("a")); withdrawal(f); f.releaseLoad();
    assert.equal((await pending).shown, false); assert.equal(f.windows[0].inactiveCalls, 0); assert.equal(f.pill.count(), 0); f.pill.destroy();
  }
});
test("receipt expiry cannot remove a replacement; hiding cancels receipt timers and immediately invalidates tokens", async () => {
  const f = fixture(); await f.pill.receipt(item("a")); const stale = [...f.timers.values()][0];
  await f.pill.show(item("a")); stale.callback(); assert.equal(f.pill.count(), 1);
  const data = await f.host.items(f.info); f.pill.hideAll();
  assert.equal((await f.host.act(f.info, data.items[0].actionToken, "allow")).ok, false); assert.equal(f.posts.length, 0);
  assert.equal((await f.host.open(f.info, data.items[0].openToken)).ok, false); assert.equal(f.opened.length, 0); f.pill.destroy();
});
test("previews and unknown kinds cannot carry answer authority or private display", async () => {
  const f = fixture(); await f.pill.show(item("private", { previews: false })); await f.pill.show(item("unknown", { kind: "other" }));
  const data = await f.host.items(f.info); assert.equal(data.items[0].display, null); assert.equal(data.items[0].actionToken, undefined);
  assert.equal(data.items[1].actionToken, undefined); assert.doesNotMatch(JSON.stringify(data), /thread-|message-|request-|digest/); f.pill.destroy();
});
test("Reply focus defaults off; opt-in focus and expansion use bound one-use Open tokens, no new IPC channel", async () => {
  const off = fixture(); await off.pill.show(item("a")); assert.equal((await off.host.items(off.info)).items[0].replyFocusToken, undefined);
  assert.equal(off.pill.pillFocus(1), false); off.pill.destroy();
  const f = fixture({ replyTyping: true }); await f.pill.show(item("a"));
  let data = await f.host.items(f.info);
  assert.equal((await f.host.open(f.info, data.pill.toggleToken)).ok, true); assert.equal(f.pill.readItems().pill.state, "expanded");
  assert.equal((await f.host.open(f.info, data.pill.toggleToken)).ok, false);
  data = await f.host.items(f.info);
  assert.equal((await f.host.open({ ...f.info, windowId: 2 }, data.items[0].replyFocusToken)).ok, false); assert.equal(f.windows[0].focusable, true);
  data = await f.host.items(f.info);
  assert.equal((await f.host.open(f.info, data.items[0].replyFocusToken)).ok, true); assert.equal(f.windows[0].focusable, true);
  assert.equal((await f.host.open(f.info, data.items[0].replyFocusToken)).ok, false); assert.equal(f.posts.length, 0); assert.equal(f.opened.length, 0);
  assert.equal((await f.host.act(f.info, data.items[0].actionToken, "reply", "Please wait")).ok, true);
  assert.equal(f.windows[0].focusable, true); assert.equal(f.posts[0].message, "Please wait");
  const event = { sender: { id: 1 }, senderFrame: { url: "file:///fixture/pill.html", parent: null } };
  assert.equal(f.ipc.authorize(event, "attention-window:focus-reply").ok, false); assert.equal(f.windows[0].focusCalls, 1); f.pill.destroy();
});
test("router seam maps captured entry, returns ids or null, closes only its own ids and supports receipts", async () => {
  const f = fixture(), calls = [];
  const surface = createPillSurface({ pillWindow: f.pill, host: f.host, mapItem: async entry => { calls.push(entry); return item("mapped"); } });
  const entry = { key: "local|epoch|thread|request", home: "local", epoch: "epoch", frame: { kind: "question", threadId: "thread", messageId: "message" } };
  assert.equal(await surface.show("notify", entry), null); assert.equal(calls.length, 0);
  const ids = await surface.show("pill", entry); assert.equal(calls[0], entry); assert.equal(ids.length, 1); assert.match(ids[0], /^pill:/);
  assert.equal((await f.host.items(f.info)).items[0].actionToken, undefined);
  surface.close(ids, { ...entry }); assert.equal(f.pill.count(), 1); surface.close(["other", ...ids], entry); assert.equal(f.pill.count(), 0);
  const receiptIds = await surface.show("receipt-pill", entry); assert.equal(receiptIds.length, 1); f.tick(6000); assert.equal(f.pill.count(), 0);
  f.setPresence({ ...quiet, sharing: true }); assert.equal(await surface.show("pill", entry), null);
  surface.dispose(); f.pill.destroy();
});
test("the last approval settling folds an expanded stack to a compact receipt", async () => {
  const f = fixture(); await f.pill.show(item("a")); await f.pill.receipt({ itemId: "done" });
  f.pill.pillExpand(1, true); assert.equal(f.windows[0].bounds.height, 560);
  f.pill.settle("a"); assert.equal(f.pill.readItems().pill.state, "finished"); assert.equal(f.windows[0].bounds.height, 36);
  f.tick(6000); assert.equal(f.pill.count(), 0); f.pill.destroy();
});
test("pending mapping is refused after router settlement, preview changes or surface disposal", async () => {
  for (const change of ["settled", "previews", "disposed"]) {
    const f = fixture(); let release;
    const entry = { frame: { kind: "approval" }, generation: 1 };
    const surface = createPillSurface({ pillWindow: f.pill, host: f.host, mapItem: () => new Promise(resolve => { release = resolve; }) });
    const pending = surface.show("pill", entry);
    if (change === "disposed") surface.dispose();
    else if (change === "settled") entry.dead = true;
    else { entry.generation++; f.pill.hideAll(); }
    release(item("a")); assert.equal(await pending, null); assert.equal(f.windows.length, 0);
    surface.dispose(); f.pill.destroy();
  }
});
test("router preview changes prevent presentation during mapping and window loading for cards and receipts", async () => {
  for (const phase of ["mapping", "loading"]) for (const kind of ["approval", "done"]) {
    const f = fixture({ pending: phase === "loading" });
    let releaseMap;
    const mapped = item("a", { receiptText: "Finished reading" });
    const surface = createPillSurface({ pillWindow: f.pill, host: f.host,
      mapItem: () => phase === "mapping" ? new Promise(resolve => { releaseMap = resolve; }) : mapped });
    const router = createAttentionRouter({ now: () => 0, setTimer: () => { throw Error("unexpected router timer"); }, clearTimer: () => {},
      prefs: () => ({ pill: true, receipt: true }), available: () => ({ pill: true }), quiet: () => quiet,
      surfaces: { show: surface.show, close: surface.close, counts: () => {} }, readCard: async () => ({ open: true }) });
    const pending = router.offer({ kind, botId: "b", threadId: "t", messageId: "m", requestId: "r", deliveryId: "d" });
    await new Promise(resolve => setImmediate(resolve));
    router.previewsChanged();
    // Mapping must not recreate a hidden panel; loading must honor the router's
    // cancellation even when no surface id has yet been returned to close.
    if (phase === "mapping") { f.pill.hideAll(); releaseMap(mapped); }
    else f.releaseLoad();
    await pending;
    assert.equal(f.windows.length, phase === "mapping" ? 0 : 1);
    assert.ok(f.windows.every(win => win.inactiveCalls === 0));
    assert.equal(f.pill.count(), 0);
    const data = await f.host.items(f.info);
    assert.deepEqual(data.items, []); assert.deepEqual(data.receipts, []);
    assert.equal([...f.timers.values()].some(timer => timer.delay === 6000), false);
    surface.dispose(); f.pill.destroy();
  }
});
test("host retains four pill receipts until each six-second expiry", async () => {
  const f = fixture();
  const receipts = Array.from({ length: 4 }, (_, i) => ({ text: `Finished ${i + 1}` }));
  for (let i = 0; i < receipts.length; i++) {
    if (i) f.tick(1000);
    await f.pill.receipt({ itemId: `done-${i}`, previews: true, receiptText: receipts[i].text });
  }
  const check = async expected => {
    const data = await f.host.items(f.info);
    assert.deepEqual(data.receipts, expected);
    assert.equal(data.pill.count, expected.length);
    assert.equal(f.pill.count(), expected.length);
  };
  await check(receipts);
  f.tick(2999); await check(receipts);
  for (let i = 0; i < receipts.length; i++) {
    f.tick(1); await check(receipts.slice(i + 1));
    if (i < receipts.length - 1) { f.tick(999); await check(receipts.slice(i + 1)); }
  }
  assert.equal(f.windows[0].visible, false); f.pill.destroy();
});

test("PW1 the real pill surface retains cards on a stack change and discards on hideAll, closed and dispose", async () => {
  const mk = async () => {
    const f = fixture({ isolated: true }), calls = [], spy = { invalidateWindow: (...args) => { calls.push(args); } };
    const surface = createPillSurface({ pillWindow: f.pill, host: spy, mapItem: async () => item("mapped") });
    await f.pill.show(item("a")); await f.pill.show(item("b")); calls.length = 0;
    return { f, calls, surface };
  };
  { const { f, calls } = await mk(); f.pill.settle("b");
    assert.ok(calls.length > 0); for (const call of calls) assert.deepEqual(call, [1, { retainCards: true }], "stack change retains"); f.pill.destroy(); }
  { const { f, calls } = await mk(); f.pill.hideAll();
    assert.ok(calls.length > 0); for (const call of calls) assert.deepEqual(call, [1], "hideAll discards"); f.pill.destroy(); }
  { const { f, calls } = await mk(); f.windows[0].destroy();
    assert.ok(calls.length > 0); for (const call of calls) assert.deepEqual(call, [1], "closed discards"); f.pill.destroy(); }
  { const { f, calls, surface } = await mk(); surface.dispose();
    assert.ok(calls.length > 0); for (const call of calls) assert.deepEqual(call, [1], "dispose discards"); f.pill.destroy(); }
});

test("the pill opens on the screen the pointer is on and falls back when that screen goes", async () => {
  const f = fixture();
  f.screen.getAllDisplays = () => [f.external, f.internal];
  f.screen.getPrimaryDisplay = () => f.external;
  f.pointTo(f.external);
  await f.pill.show(item("waiting"));
  assert.deepEqual(f.windows[0].bounds, { x: -740, y: -270, width: 280, height: 36 });
  f.screen.getAllDisplays = () => [f.internal];
  f.pointTo(f.internal);
  f.screen.emit("display-removed");
  f.tick(0);
  assert.deepEqual(f.windows[0].bounds, { x: 620, y: 32, width: 280, height: 36 });
  f.pill.destroy();
});

// Notify me v2 items 6+7 (MAIN r197): the collapsed pill is the 36 px capsule; with no notch (or on an external screen) it floats
// 6 px under the menu bar. Until the real-Mac canary, a notched screen keeps it right under the notch (the join is 1.0.27).
test("v2 pill geometry: 36 px capsule under the notch, floating 6 px under a notchless menu bar, 380 wide when open", async () => {
  const f = fixture();
  const notchless = { ...f.internal, id: 3, auxiliaryTopLeftArea: undefined, auxiliaryTopRightArea: undefined };
  assert.deepEqual(f.pill.geometryFor(notchless), { x: 660, y: 30, width: 280, height: 36 });
  assert.deepEqual(f.pill.geometryFor(f.internal), { x: 620, y: 32, width: 280, height: 36 });
  assert.deepEqual(f.pill.geometryFor(f.external), { x: -740, y: -270, width: 280, height: 36 });
  await f.pill.show(item("a")); assert.equal(f.windows[0].config.height, 36); assert.deepEqual(f.windows[0].bounds, { x: 620, y: 32, width: 280, height: 36 });
  f.pill.pillExpand(1, true); assert.deepEqual([f.windows[0].bounds.width, f.windows[0].bounds.y], [380, 32]);
  f.pill.destroy();
});
// v2 item 6 (DESIGN "Click: opens to 380 wide, fits content"): the expanded page reports its content height over the gated
// fit-height channel; the window fits it (36..560, then the page scrolls). A collapsed pill or another window never resizes it.
test("v2 expanded pill fits its content height through the gated channel; collapse forgets it", async () => {
  const f = fixture(), handlers = new Map();
  f.ipc.install({ handle: (channel, fn) => handlers.set(channel, fn) }, f.host);
  await f.pill.show(item("a")); const w = f.windows[0];
  const event = { sender: { id: w.webContents.id }, senderFrame: { url: "file:///fixture/pill.html", parent: null } };
  const fitTo = height => handlers.get("attention-window:fit-height")?.(event, height) ?? { ok: false, reason: "no channel" };
  f.pill.pillExpand(1, true); assert.equal(w.bounds.height, 560);
  assert.deepEqual(await fitTo(212.4), { ok: true });
  assert.deepEqual(w.bounds, { x: 570, y: 32, width: 380, height: 213 }, "same centre as the capsule");
  await fitTo(9000); assert.equal(w.bounds.height, 560);
  await fitTo(10); assert.equal(w.bounds.height, 36);
  assert.deepEqual(await fitTo(Number.NaN), { ok: false, reason: "refused" });
  assert.equal(f.pill.pillFit(99, 200), false); assert.equal(w.bounds.height, 36);
  // Collapse forgets the fitted height: the capsule is 36 again, a late report from the page is refused, and the next open
  // starts at 560 until the page reports.
  await fitTo(300); f.pill.pillExpand(1, false); assert.equal(w.bounds.height, 36);
  assert.deepEqual(await fitTo(300), { ok: false, reason: "window" }); assert.equal(w.bounds.height, 36);
  f.pill.pillExpand(1, true); assert.equal(w.bounds.height, 560);
  f.pill.destroy();
});
// v2 item 6: the finished line names the bot and its job only when previews are on; previews off sends no name.
test("v2 named receipt reaches the pill page only with previews on", async () => {
  const f = fixture();
  await f.pill.receipt({ itemId: "done", previews: true, receiptBot: "Max", receiptJob: "Weekly report" });
  assert.equal(f.pill.readItems().pill.state, "finished");
  assert.deepEqual((await f.host.items(f.info)).receipts, [{ text: "", bot: "Max", job: "Weekly report" }]);
  f.pill.settle("done");
  await f.pill.receipt({ itemId: "private", previews: false, receiptBot: "Max", receiptJob: "Weekly report" });
  assert.deepEqual((await f.host.items(f.info)).receipts, [{ text: "" }]);
  f.pill.destroy();
});

test("the owner drags the pill away and it stays there, per screen, until then the top centre", async () => {
  const saved = new Map(), placements = { get: (kind, id) => saved.get(`${kind}:${id}`) ?? null, set: (kind, id, row) => saved.set(`${kind}:${id}`, row) };
  const f = fixture({ placements, follow: true }); await f.pill.show(item("a")); const w = f.windows[0], home = { ...w.bounds };
  w.emit("move"); f.tick(300); assert.equal(saved.size, 0); assert.deepEqual(w.bounds, home); // our own setBounds is not a drag
  w.emit("will-move"); f.tick(300); assert.equal(saved.size, 0); // a press on the grip without a move
  w.emit("will-move"); w.bounds = { ...home, x: 40, y: 500 }; w.emit("move");
  f.pointTo(f.external); f.tick(200); assert.equal(w.bounds.x, 40); // held: the other screen's pointer does not pull it away
  f.tick(100); assert.equal(saved.size, 1); assert.ok(saved.has("pill:2") !== saved.has("pill:1"));
  f.pill.destroy();
  saved.clear(); const g = fixture({ placements }); await g.pill.show(item("a")); const v = g.windows[0];
  v.emit("will-move"); v.bounds = { ...v.bounds, x: 40, y: 940 }; v.emit("move"); g.tick(250);
  assert.deepEqual(v.bounds, { x: 40, y: 940, width: 280, height: 36 });
  g.pill.pillExpand(1, true); assert.deepEqual(v.bounds, { x: 0, y: 440, width: 380, height: 560 }); // open it stays on the screen
  g.pill.pillExpand(1, false); assert.deepEqual(v.bounds, { x: 40, y: 940, width: 280, height: 36 });
  g.pill.settle("a"); await g.pill.show(item("b")); assert.deepEqual(v.bounds, { x: 40, y: 940, width: 280, height: 36 });
  const again = fixture({ placements }); await again.pill.show(item("a")); assert.deepEqual(again.windows[0].bounds, v.bounds);
  assert.deepEqual(again.pill.geometryFor(again.external), { x: -740, y: -270, width: 280, height: 36 }); // the other screen keeps the centre
  v.emit("will-move"); g.pill.hideAll(); g.tick(300); assert.equal(saved.size, 1); again.pill.destroy(); g.pill.destroy();
});

test("an open pill that closes by itself hands the keyboard back", async () => {
  const f = fixture(); await f.pill.syncNeedsYou({ count: 1, items: [], previews: true, home: { name: "Ada" } });
  await f.pill.syncNeedsYou({ count: 1, items: [], previews: true, home: { name: "Ada" } });
  const w = f.windows[0]; let focused = true, blurs = 0;
  f.pill.pillExpand(1, true); w.isFocused = () => focused; w.blur = () => { focused = false; blurs++; };
  await f.pill.syncNeedsYou({ count: 0, items: [], previews: true, home: { name: "Ada" } });
  assert.equal(f.pill.readItems().pill.state, "home"); assert.equal(blurs, 1); assert.equal(f.pill.isResting(1), true);
  focused = true; await f.pill.syncNeedsYou({ count: 1, items: [], previews: true, home: { name: "Ada" } }); assert.equal(blurs, 1); // pressed or dragged: an update leaves it alone
  f.pill.destroy();
});
