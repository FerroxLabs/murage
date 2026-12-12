// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// N01/N05/N06 (MAIN-RULING 12-09, "the pill ... never shows up, even when selected and on"): an attention offer goes through the real
// router (createAttentionMain) into the real surfaces (createAttentionSurfaces), joined by the hooks main passes. Only Electron is faked.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import * as surfacesModule from "./attention-surfaces.mjs";
import { createAttentionMain } from "./attention-main.mjs";
import { createNotifySurfaces, NOTIFY_SURFACES_FILE } from "./notify-surfaces.mjs";
import { bannerActionsOn } from "./native-banner-approvals.mjs";
import { notifySurfaceDefaults, NOTIFY_SURFACES_VERSION } from "../shared/notify-surfaces.mjs";

// The hooks main.mjs gives createAttentionMain. Before N01 they were inline in main.mjs:545-576 (base 86ed1c00b7), replicated here
// literally so the same witness runs on that sha: pillAvailable:()=>false, a bubble-only showSurface and a counts push that only repaints.
const routerDeps = getSurfaces => surfacesModule.attentionRouterDeps ? surfacesModule.attentionRouterDeps(getSurfaces) : {
  showSurface: async (rung, entry) => { const s = getSurfaces(); if (rung !== "bubble" || !s) return null; const id = await s.floatSurface.show(entry); return id ? [id] : null; },
  closeSurface: () => getSurfaces()?.floatSurface.close(),
  onCounts: () => { getSurfaces()?.changed(); }, pillAvailable: () => false,
};

// The owner's file from the ruling: an upgrader with the pill, receipts, tray and badge on (floats are N02/N03, not driven here).
const ownerPrefs = () => {
  const state = notifySurfaceDefaults("upgrade", "darwin");
  Object.assign(state.surfaces, { notify: true, receipt: true, tray: true, pill: true, badge: true });
  state.notifyActions = false;
  return state;
};

function macRig(prefs = ownerPrefs(), { openCards = true, home = "local", quietNow = {}, pillPresence = null, appFocused = false, chief = true } = {}) {
  const windows = [], banners = [];
  let nextId = 40;
  class Window extends EventEmitter {
    constructor() {
      super(); windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: ++nextId, send() {}, setWindowOpenHandler() {} });
    }
    static getAllWindows() { return windows; }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setBounds() {} setFocusable() {}
    isDestroyed() { return false; }
    loadURL(url) { this.url = url; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.emit("closed"); }
  }
  const builtIn = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [builtIn]; screen.getPrimaryDisplay = () => builtIn;
  const quiet = { locked: false, sharing: false, fullscreen: false, focus: false, ...quietNow };
  // The local server: the offered approval is the one open card.
  const card = { threadId: "t1", messageId: "m1", requestId: "r1", botId: "b1", display: { botName: "Ada", title: "Run a command", willRun: "ls" }, outsideOk: { pill: true }, digest: "d".repeat(64) };
  const attention = { epoch: "E1", open: openCards ? [card] : [] };
  const tray = { needsYou: openCards ? 1 : 0, items: [], working: [], bots: [{ id: "b1", name: "Ada", chief }] };
  const openCard = () => { attention.open = [card]; tray.needsYou = 1; };
  // Holds the local reads (the Needs you refresh) until the returned release is called.
  let held = null;
  const holdReads = () => { let release; held = new Promise(resolve => { release = resolve; }); return () => { held = null; release(); }; };
  const transport = { current: () => "port|pid", readCard: async () => ({ open: true }), post: async () => ({ ok: true }) };
  let surfaces = null;
  const main = createAttentionMain({
    prefs: () => prefs, prefsTrusted: () => true, isAppFocused: () => appFocused, homeExpected: () => true,
    presence: { rev: 0, async refresh() { return { ...quiet, rev: 0 }; }, markConservative() {} },
    sendToSession: (home, session, message) => { if (message.type === "show") banners.push(message.ref); return true; },
    createNotice: options => ({ options, show() { banners.push(options.title); }, close() {}, on() {}, removeAllListeners() {} }),
    transportFor: () => transport, readPreviews: async () => true,
    ...routerDeps(() => surfaces),
    pinnedBotId: () => null, now: () => 1_000_000, setTimer: () => ({}), clearTimer() {}, log: () => {},
  });
  surfaces = surfacesModule.createAttentionSurfaces({
    electron: { BrowserWindow: Window, screen, powerMonitor: new EventEmitter() }, ipcMain: { handle() {} }, platform: "darwin",
    tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: () => "t".repeat(32), invalidateSurface() {}, act: async () => ({ ok: true }) },
    prefs: () => prefs, capabilities: () => ({ surfaces: {} }), presence: () => pillPresence ?? quiet, presenceWatch: () => () => {},
    transportFor: () => transport, readLocal: async route => { await held; return structuredClone(route === "/api/desktop/attention" ? attention : tray); },
    readPreviews: async () => true, openApp: async () => {}, openTarget() {}, openNeedsYou() {}, sendToBot: async () => ({ ok: true }),
    pauseAutomations: async () => ({ ok: true }),
    loadUrlFor: kind => `file:///app/ui/${kind}.html`, log: () => {} });
  void surfaces.sync(); // main.mjs starts the surfaces with one sync
  const session = { home, session: "session0".padEnd(25, "x"), webContentsId: 1, alive: true, ledger: new Set() };
  const offer = payload => main.offer(session, { ...payload, session: session.session });
  const pill = () => windows.find(w => w.url === "file:///app/ui/pill.html");
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  return { main, surfaces, offer, pill, banners, settle, prefs, windows, openCard, holdReads };
}

test("N01: with the pill chosen and on, a needs-you approval goes to the pill rung and the pill window shows, with no banner", async () => {
  // The startup sync finds nothing open, so only the offer's counts push can put the pill on screen (ASTRA c475d8a7a8 precheck).
  const r = macRig(ownerPrefs(), { openCards: false, chief: false }); // N12: a chief keeps the idle home pill up; without one only the card can
  await r.settle();
  assert.notEqual(r.pill()?.visible, true, "nothing needs the owner yet: no pill");
  r.openCard();
  const result = await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" });
  assert.equal(result.decision, "pill", "the router offers the pill rung the owner chose");
  await r.settle();
  assert.equal(r.pill()?.visible, true, "the pill window is shown");
  assert.deepEqual(r.banners, [], "one surface per event: the pill, not also a banner");
  r.surfaces.dispose();
});

test("N01: the pill switched off falls back to the banner rung and shows no pill", async () => {
  const prefs = ownerPrefs(); prefs.surfaces.pill = false;
  const r = macRig(prefs);
  const result = await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" });
  assert.equal(result.decision, "notify");
  await r.settle();
  assert.equal(r.pill(), undefined);
  r.surfaces.dispose();
});

test("N06: a finished job with receipts and the pill on shows a pill receipt", async () => {
  // Nothing needs the owner: only the receipt can put the pill on screen.
  const r = macRig(ownerPrefs(), { openCards: false });
  await r.settle();
  const result = await r.offer({ kind: "done", botId: "b1", threadId: "t1", deliveryId: "d1", durationMs: 600_000, ref: "refd" });
  assert.equal(result.decision, "receipt-pill");
  await r.settle();
  assert.equal(r.pill()?.visible, true, "the pill is on screen");
  const drawn = await r.surfaces.host.items({ kind: "pill", windowId: r.pill().webContents.id });
  assert.deepEqual([drawn.pill.state, drawn.receipts.length], ["finished", 1], "the receipt is drawn on the pill, not only the chief's home (ASTRA r22 precheck)");
  r.surfaces.dispose();
});

// ASTRA High on bfbf8f6dcc: the pill renders receipts only when it holds receipts alone (Pill.tsx shows them when "finished" or
// expanded), so with a card open on the collapsed pill a pill receipt would expire unseen. The finished job goes to the banner.
test("ASTRA N06: a finished job while a card is open on the pill is a banner receipt, not a hidden pill receipt", async () => {
  const r = macRig();
  assert.equal((await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" })).decision, "pill");
  await r.settle();
  assert.equal(r.pill()?.visible, true, "the card is on the collapsed pill");
  const result = await r.offer({ kind: "done", botId: "b1", threadId: "t2", deliveryId: "d1", durationMs: 600_000, ref: "refd" });
  assert.equal(result.decision, "receipt-notify", "the receipt goes where it can be seen");
  await r.settle();
  assert.deepEqual(r.banners, ["refd"], "the banner receipt is handed off");
  r.surfaces.dispose();
});

// ASTRA precheck High on bf171f19b9: the owner has the pill expanded over a card while Murage has focus. The expanded pill draws
// receipts (Pill.tsx), and a focused app gets no banner, so sending the finished job to the banner left it in the counts only.
test("ASTRA N06: a finished job while the owner has the pill expanded in a focused app is a receipt on the pill", async () => {
  const r = macRig(ownerPrefs(), { appFocused: true });
  assert.equal((await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" })).decision, "pill");
  await r.settle();
  const info = { kind: "pill", windowId: r.pill().webContents.id };
  const shown = await r.surfaces.host.items(info);
  assert.equal((await r.surfaces.host.open(info, shown.pill.toggleToken)).ok, true, "the owner expands the pill (Pill.tsx toggle)");
  assert.equal((await r.surfaces.host.items(info)).pill.state, "expanded");
  const result = await r.offer({ kind: "done", botId: "b1", threadId: "t2", deliveryId: "d1", durationMs: 600_000, ref: "refd" });
  assert.equal(result.decision, "receipt-pill", "the expanded pill draws the receipt; a focused app shows no banner");
  await r.settle();
  const drawn = await r.surfaces.host.items(info);
  assert.equal(drawn.receipts.length, 1, "the receipt is on the expanded pill");
  assert.equal(drawn.pill.state, "stacked", "card + receipt, drawn expanded (Pill.tsx)"); assert.deepEqual(r.banners, []);
  r.surfaces.dispose();
});

// ASTRA High on b8f116aeae: the approval is open on the server, but the Needs you read that puts it on the pill is still in flight when
// the job finishes, so the empty pill takes the receipt and the card lands behind it. What the pill renderer reads must still draw it.
test("ASTRA N06: a card that lands on the pill after its receipt does not hide the receipt", async () => {
  const r = macRig(ownerPrefs(), { openCards: false });
  await r.settle(); // the startup sync found nothing waiting
  r.openCard(); const release = r.holdReads();
  assert.equal((await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" })).decision, "pill");
  assert.equal((await r.offer({ kind: "done", botId: "b1", threadId: "t2", deliveryId: "d1", durationMs: 600_000, ref: "refd" })).decision, "receipt-pill");
  release(); await r.settle();
  const drawn = await r.surfaces.host.items({ kind: "pill", windowId: r.pill().webContents.id });
  assert.equal(drawn.receipts.length, 1, "the receipt is on the pill");
  assert.equal(drawn.pill.count, 1, "the card is on the pill");
  assert.equal(drawn.pill.state, "finished", "Pill.tsx draws the receipt (it shows receipts only when finished or expanded)");
  r.surfaces.dispose();
});

// FABLE H1 / ASTRA High on 48d796f121: a card decided "pill" is retired with no banner, so the pill rung is offered only when the pill
// can show now and only for the local home (the pill reads the local Needs you count). Each row enters through main.offer.
const pillRefusedRows = [
  // H1: full screen with "hide in full screen" off (the upgrade default): the router does not hold, the pill window refuses.
  { name: "full screen", options: { quietNow: { fullscreen: true } } },
  // H1: presence not known yet: the pill window refuses until locked/sharing/fullscreen are all known false.
  { name: "presence unknown", options: { pillPresence: {} } },
  // H2: a Cloud home's approval: the pill would show only the local count, so it never carries this card.
  { name: "Cloud home", options: { home: "home-cloud-1" } },
];
for (const row of pillRefusedRows) {
  test(`FABLE H1/H2: pill chosen but it cannot carry the card (${row.name}): the approval goes to the banner`, async () => {
    const r = macRig(ownerPrefs(), row.options);
    const result = await r.offer({ kind: "approval", botId: "b1", threadId: "t1", messageId: "m1", requestId: "r1", ref: "ref1" });
    assert.equal(result.decision, "notify", "the card falls to the banner rung");
    await r.settle();
    assert.deepEqual(r.banners, ["ref1"], "the banner is handed off");
    r.surfaces.dispose();
  });
}

test("FABLE H2: a Cloud home's finished job is a banner receipt, not a text-less pill receipt", async () => {
  const r = macRig(ownerPrefs(), { openCards: false, home: "home-cloud-1" });
  const result = await r.offer({ kind: "done", botId: "b1", threadId: "t1", deliveryId: "d1", durationMs: 600_000, ref: "refd" });
  assert.equal(result.decision, "receipt-notify");
  await r.settle();
  // The pill window may exist for other reasons (the N12 idle home pill); what matters is that it carries no receipt.
  const pill = r.pill();
  assert.equal(pill ? (await r.surfaces.host.items({ kind: "pill", windowId: pill.webContents.id })).receipts.length : 0, 0, "no pill receipt");
  r.surfaces.dispose();
});

test("N05: an upgrader's file from before D1 gets Allow / Deny / Reply on once; a later choice to turn them off is kept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-d1-"));
  try {
    const file = path.join(dir, NOTIFY_SURFACES_FILE);
    fs.writeFileSync(file, JSON.stringify({ ...ownerPrefs(), v: NOTIFY_SURFACES_VERSION }));
    const first = createNotifySurfaces({ profileDir: dir, platform: "darwin" });
    assert.equal(first.get().notifyActions, true, "D1: on for upgraders");
    assert.equal(bannerActionsOn(first.get()), true, "the banner offers Allow / Deny / Reply");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).notifyActions, true, "written to the file");
    first.set("notifyActions", false);
    const second = createNotifySurfaces({ profileDir: dir, platform: "darwin" });
    assert.equal(second.get().notifyActions, false, "the owner's later choice stays");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("N05: a fresh upgrade default has banner actions on", () => {
  assert.equal(notifySurfaceDefaults("upgrade", "darwin").notifyActions, true);
});

test("N05: a D1 flip whose save fails is retried on the next launch, not skipped for good", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-d1-fail-"));
  try {
    const file = path.join(dir, NOTIFY_SURFACES_FILE);
    fs.writeFileSync(file, JSON.stringify({ ...ownerPrefs(), v: NOTIFY_SURFACES_VERSION }));
    // The first save of the preference file fails (a full disk, a crash before the rename).
    let failNext = true;
    const failingFs = { ...fs, renameSync(from, to) { if (failNext && to === file) { failNext = false; throw new Error("no space left"); } return fs.renameSync(from, to); } };
    createNotifySurfaces({ profileDir: dir, platform: "darwin", fs: failingFs, onError: () => {} });
    const next = createNotifySurfaces({ profileDir: dir, platform: "darwin" });
    assert.equal(next.get().notifyActions, true, "D1 applied on the next launch");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
