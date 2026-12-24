// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// N10/N11 (MAIN-RULING 12-09, "the dock reserves a strip and draws nothing"; "the edge dock shows only the bots the owner picks"):
// main's surfaces composition (createAttentionSurfaces) reads the local tray roster and syncs the real float windows. Only Electron is
// faked. An owner with 30 bots gets a dock of the chief and the pinned bot, or exactly the bots they picked, sized to those bots.
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createAttentionSurfaces } from "./attention-surfaces.mjs";

function rig(prefs, { chief = true } = {}) {
  const windows = [];
  let nextId = 70;
  class Window extends EventEmitter {
    constructor() {
      super(); windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { id: ++nextId, send() {}, setWindowOpenHandler() {} });
    }
    static getAllWindows() { return windows; }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setFocusable() {}
    setBounds(bounds) { this.bounds = bounds; }
    isDestroyed() { return false; }
    loadURL(url) { this.url = url; }
    showInactive() { this.visible = true; }
    destroy() { this.emit("closed"); }
  }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [display]; screen.getPrimaryDisplay = () => display;
  // 30 bots: b1 is the chief of staff. The server's tray read lists the first 15 and every bot named in ?include= (server/tray-summary.ts).
  const all = Array.from({ length: 30 }, (_, i) => ({ id: `b${i + 1}`, name: `Bot ${i + 1}`, ...(i === 0 && chief ? { chief: true } : {}) }));
  const trayFor = route => {
    const include = new URL(route, "http://local").searchParams.get("include")?.split(",") ?? [];
    return { needsYou: 0, items: [], working: [], bots: [...all.slice(0, 15), ...all.slice(15).filter(bot => include.includes(bot.id))] };
  };
  const quiet = { locked: false, sharing: false, fullscreen: false };
  const surfaces = createAttentionSurfaces({
    electron: { BrowserWindow: Window, screen, powerMonitor: new EventEmitter() }, ipcMain: { handle() {} }, platform: "win32",
    tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: () => "t".repeat(32), invalidateSurface() {}, act: async () => ({ ok: true }) },
    prefs: () => prefs, capabilities: () => ({ surfaces: {} }), presence: () => quiet, presenceWatch: () => () => {},
    transportFor: () => null, readLocal: async route => structuredClone(route.startsWith("/api/desktop/tray") ? trayFor(route) : { open: [] }),
    readPreviews: async () => true, openApp: async () => {}, openTarget() {}, openNeedsYou() {}, sendToBot: async () => ({ ok: true }),
    pauseAutomations: async () => ({ ok: true }), loadUrlFor: kind => `file:///app/ui/${kind}.html`, log: () => {} });
  const dock = () => windows.find(w => w.url === "file:///app/ui/dock.html" && w.visible);
  const dockBots = () => {
    const win = dock();
    return win ? surfaces.floatWindows.readState({ kind: "dock", windowId: win.webContents.id })?.bots.map(row => row.botId) : null;
  };
  const bubble = () => windows.find(w => w.url === "file:///app/ui/bubble.html" && w.visible);
  const bubbleBots = () => {
    const win = bubble();
    return win ? surfaces.floatWindows.readState({ kind: "bubble", windowId: win.webContents.id })?.bots.map(row => row.botId) : null;
  };
  return { surfaces, dock, dockBots, bubble, bubbleBots, display };
}

const prefsWith = extra => ({ surfaces: { dock: true, bubble: false, pill: false }, pinnedBotId: "b7", ...extra });

const ROWS = [
  // [name, prefs, expected dock bots]
  ["nothing picked: the chief and the pinned bot", prefsWith({ dockBots: [] }), ["b1", "b7"]],
  ["picking 3 of 30 shows those 3, in the owner's order", prefsWith({ dockBots: ["b12", "b5", "b9"] }), ["b12", "b5", "b9"]],
  ["a pick of a removed bot is skipped", prefsWith({ dockBots: ["b3", "gone"] }), ["b3"]],
  ["when every pick is gone the dock falls back to the chief and the pinned bot", prefsWith({ dockBots: ["gone"] }), ["b1", "b7"]],
  // 30+ bots: the tray menu lists 15; a pick or the pinned bot past them is still asked for and shown.
  ["picks past the tray menu's first 15 bots still show", prefsWith({ pinnedBotId: "b30", dockBots: ["b25", "b3"] }), ["b25", "b3"]],
  ["the pinned bot past the first 15 is in the default dock", prefsWith({ pinnedBotId: "b30", dockBots: [] }), ["b1", "b30"]],
];

for (const [name, prefs, expected] of ROWS) {
  test(`N11 edge dock: ${name}`, async () => {
    const { surfaces, dock, dockBots, display } = rig(prefs);
    await surfaces.sync();
    assert.ok(dock(), "the dock window shows");
    assert.deepEqual(dockBots(), expected);
    // N10: the dock floats at the size of its bots; it never takes a full-height strip of the screen.
    assert.equal(dock().bounds.height, expected.length * 44 + (expected.length - 1) * 14 + 20);
    assert.ok(dock().bounds.height < display.workArea.height);
    surfaces.dispose();
  });
}

test("N10 edge dock: no bot to show means no dock window at all (no empty strip)", async () => {
  const { surfaces, dock } = rig(prefsWith({ pinnedBotId: null, dockBots: ["gone"] }), { chief: false });
  await surfaces.sync();
  assert.equal(dock(), undefined);
  surfaces.dispose();
});

test("N03 pinned bubble: a pinned bot past the tray menu's first 15 bots still gets its bubble", async () => {
  const { surfaces, bubble, bubbleBots } = rig({ surfaces: { dock: false, bubble: true, pill: false }, pinnedBotId: "b30", dockBots: [] });
  await surfaces.sync();
  assert.ok(bubble(), "the bubble window shows");
  assert.deepEqual(bubbleBots(), ["b30"]);
  surfaces.dispose();
});

test("N10 edge dock: with 30 bots and nothing picked the dock is never a strip down the screen: at most 6 bots tall", async () => {
  const { surfaces, dock } = rig(prefsWith({ dockBots: [] }));
  await surfaces.sync();
  assert.ok(dock()?.bounds.height <= 6 * 44 + 5 * 14 + 20, `dock height ${dock()?.bounds.height}`);
  surfaces.dispose();
});
