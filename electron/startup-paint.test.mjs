import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import vm from 'node:vm';
import { test, vi } from 'vitest';
import path from 'node:path';
import * as chrome from './window-chrome.mjs';

const source = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8');
const preload = readFileSync(new URL('./preload.cjs', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('function createWindow('), source.indexOf('// Local-control screen preview'));
function startupFixture({ quiet = false, platform = 'linux', ready = false, keepRunning = false } = {}) {
  const timers = [];
  const chromeChanges = [];
  const requests = [];
  const replies = new EventEmitter();
  const origin = 'http://127.0.0.1:8799';
  let splash = true, finishLoad;
  class Window extends EventEmitter {
    visible = false;
    fullscreen = false;
    closed = false;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, getURL: () => '', isLoadingMainFrame: () => false,
      mainFrame: { origin: ready ? origin : null, postMessage: (channel, payload, ports) => requests.push({ channel, payload, port: ports[0] }) },
      send: (channel, mode) => { if (channel === 'desktop:window-chrome') chromeChanges.push(mode); },
    });
    isDestroyed() { return false; }
    isFullScreen() { return this.fullscreen; }
    close() {
      let held = false;
      this.emit('close', { preventDefault: () => { held = true; } });
      if (!held) this.closed = true;
    }
    show() { this.visible = true; }
    loadURL() { return new Promise(resolve => { finishLoad = resolve; }); }
  }
  const noop = () => {};
  const ctx = vm.createContext({ BrowserWindow: Window, app: { isPackaged: true }, desktopRecoveryMode: false,
    screen: { getPrimaryDisplay: () => ({ id: 1, workArea: {} }), getAllDisplays: () => [] },
    resolveWindowState: () => ({ bounds: {} }), readWindowState: noop, readPersistedSkin: noop,
    nativeTheme: {}, skinChrome: () => ({}), windowChromeOptions: () => ({}), APP_ICON: '',
    guardSettingsWindowClose: chrome.guardSettingsWindowClose, MessageChannelMain: class {
      constructor() {
        const { port1, port2 } = new MessageChannel();
        port1.on('message', data => replies.emit('received', data));
        this.port1 = {
          once: (name, listener) => port1.once(name, data => listener({ data })),
          on: (name, listener) => port1.on(name, data => listener({ data })),
          start: () => port1.start(), close: () => port1.close(),
        };
        this.port2 = port2;
      }
    },
    desktopShutdownStarted: false, quitRequested: false,
    backgroundLifecycle: {
      keepAliveWithoutWindows: () => keepRunning,
      handleClose(event) { if (keepRunning) { event.preventDefault(); ctx.mainWindow.visible = false; } },
    },
    path, __dirname: '/fixture', process: { platform, env: {} },
    rendererOriginArguments: () => [], trustedRendererOrigin: () => origin, cloudHome: null, cloudLive: {},
    slog: noop, desktopMark: noop, startupSplash: { stage: noop }, closeStartupSplash: () => { splash = false; },
    pendingRevealWindows: new Set(), setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    WINDOW_REVEAL_FALLBACK_MS: 15000, attachUpdaterWindow: noop, installWindowStatePersistence: noop,
    applyUnreadBadge: noop, appReadiness: { track: noop, ready: () => ready }, rendererSessions: { track: noop }, createMainWindowOpenHandler: noop, createMainNavigationGuard: () => ({ willNavigate: noop, willRedirect: noop }),
    createRendererRecovery: () => ({}), attachLoadFailureRecovery: () => ({}), loadFailureRecoveries: new WeakMap(), serverReady: true, SERVER_PORT: 8799, noteVersionStarted: noop,
  });
  vm.runInContext(body, ctx);
  const win = ctx.createWindow({ quiet });
  return { win, timers, finishLoad, chromeChanges, requests, replies, splash: () => splash };
}

for (const quiet of [false, true]) test(`BF-B1: slow load keeps splash until first paint (quiet=${quiet})`, async () => {
  const { win, timers, finishLoad, splash } = startupFixture({ quiet });
  for (const timer of timers.filter(t => t.ms <= 16000)) timer.fn();
  assert.equal(splash(), true, '15 seconds without content must retain splash');
  assert.equal(win.visible, false, 'pending load must never reveal a blank window');
  finishLoad(); await Promise.resolve();
  assert.equal(splash(), true, 'load completion alone is not a first paint');
  win.emit('ready-to-show');
  assert.equal(splash(), false);
  assert.equal(win.visible, !quiet);
});

test('r1997 native Mac fullscreen publishes both window transitions', () => {
  const { win, chromeChanges } = startupFixture({ platform: 'darwin' });
  win.fullscreen = true;
  win.emit('enter-full-screen');
  win.fullscreen = false;
  win.emit('leave-full-screen');
  assert.deepEqual(chromeChanges, ['native', 'mac-inset']);
});

test('r1997 a startup window without a trusted renderer still closes directly', () => {
  const { win, requests } = startupFixture();
  win.close();
  assert.equal(win.closed, true);
  assert.equal(requests.length, 0);
});

test('r2012 a deaf renderer holds native close for at most three seconds', () => {
  vi.useFakeTimers();
  const { win, requests } = startupFixture({ ready: true });
  try {
    win.close();
    assert.equal(requests.length, 1);
    vi.advanceTimersByTime(2999);
    assert.equal(win.closed, false);
    vi.advanceTimersByTime(1);
    assert.equal(win.closed, true);
  } finally {
    requests[0]?.port.close();
    vi.useRealTimers();
  }
});

test('r2012 native close proceeds when the renderer cannot receive the request', () => {
  const { win } = startupFixture({ ready: true });
  win.webContents.mainFrame.postMessage = () => { throw new Error('renderer unavailable'); };
  win.close();
  assert.equal(win.closed, true);
});

test('r2012 a renderer that answered stay wins past the deadline and can later confirm', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { win, requests, replies } = startupFixture({ ready: true });
  try {
    win.close();
    const [{ port }] = requests;
    const delivered = once(replies, 'received');
    port.postMessage('stay');
    await delivered;
    vi.advanceTimersByTime(3000);
    assert.equal(win.closed, false);
    const resumed = once(win, 'close');
    port.postMessage(null);
    await resumed;
    assert.equal(win.closed, true);
  } finally {
    requests[0]?.port.close();
    vi.useRealTimers();
  }
});

test('r1997 a new document retires a pending window close', async () => {
  const { win, requests } = startupFixture({ ready: true });
  win.close();
  const [{ port }] = requests;
  const outcome = Promise.race([
    once(port, 'close').then(() => 'retired'),
    once(win, 'close').then(() => 'window closed'),
  ]);
  try {
    win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    port.postMessage(null);
    assert.equal(await outcome, 'retired');
    assert.equal(win.closed, false);
  } finally {
    port.close();
  }
});

for (const keepRunning of [false, true]) test(`r1997 native close waits for the current renderer reply (keep running: ${keepRunning})`, async () => {
  const { win, requests } = startupFixture({ ready: true, keepRunning });
  win.show();
  win.close();
  assert.equal(win.closed, false);
  assert.equal(win.visible, true);
  win.close();
  assert.deepEqual(requests.map(request => request.channel), ['desktop:settings-close', 'desktop:settings-close']);
  const [earlier, current] = requests.map(request => request.port);
  const ipcRenderer = Object.assign(new EventEmitter(), { sendSync: () => '' });
  const origin = 'http://127.0.0.1:8799';
  let bridge, confirm, keepSettings;
  vm.runInNewContext(preload, {
    require: () => ({ contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } }, ipcRenderer }),
    process: { argv: ['--murage-renderer-origin=' + origin] }, location: { origin }, URL, queueMicrotask,
  });
  const unsubscribe = bridge.onWindowCloseRequested((accept, keep) => { confirm = accept; keepSettings = keep; });
  try {
    earlier.postMessage(null);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(win.closed, false);
    assert.equal(win.visible, true);
    const resumed = new Promise(resolve => win.once('close', resolve));
    ipcRenderer.emit(requests[1].channel, { ports: [current] }, requests[1].payload);
    win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.equal(win.closed, false);
    assert.equal(keepSettings, keepRunning);
    confirm();
    await resumed;
    assert.equal(win.closed, !keepRunning);
    assert.equal(win.visible, !keepRunning);
    assert.equal(requests.length, 2);
  } finally {
    unsubscribe();
    earlier.close();
    current.close();
  }
});

const replaceBody = source.slice(source.indexOf('function replaceMainWindow('), source.indexOf('app.on("before-quit"'));
for (const initiallyVisible of [true, false]) test(`replacement waits for first paint past 15 seconds (visible=${initiallyVisible})`, () => {
  const timers = [];
  class Window extends EventEmitter {
    visible = false;
    destroyed = false;
    focused = false;
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    isMaximized() { return false; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    focus() { this.focused = true; }
    destroy() { this.destroyed = true; }
  }
  const old = new Window();
  old.visible = initiallyVisible;
  old.focused = initiallyVisible;
  const fresh = new Window();
  const ctx = vm.createContext({
    mainWindow: old, pendingSwap: null, replacingMainWindow: false,
    desktopShutdownStarted: false, quitRequested: false, lastWindowReplaceAt: 0,
    pendingRevealWindows: new Set(initiallyVisible ? [] : [old]), maximizeOnShow: new Set(),
    slog() {}, createWindow: ({ quiet }) => {
      assert.equal(quiet, true);
      return fresh;
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    WINDOW_REVEAL_FALLBACK_MS: 15000,
  });
  vm.runInContext(replaceBody, ctx);
  assert.equal(ctx.replaceMainWindow('gpu-lost'), true);
  for (const timer of timers.filter(t => t.ms <= 16000)) timer.fn();
  assert.equal(fresh.visible, false, '15 seconds without paint must not reveal a blank replacement');
  assert.equal(old.destroyed, false, 'retain the old window until its replacement paints');
  assert.equal(old.visible, initiallyVisible);
  fresh.emit('ready-to-show');
  assert.equal(fresh.visible, true);
  assert.equal(fresh.focused, true);
  assert.equal(old.destroyed, true);
  assert.equal(ctx.pendingSwap, null);
});

for (const state of ['visible', 'hidden', 'hung up']) test(`window swap explains the ended call when shown (${state})`, async () => {
  const hidden = state === 'hidden';
  const { startCall, endCall } = await import('../src/lib/call');
  const { vi } = await import('vitest');
  const ipcMain = new EventEmitter();
  const old = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => !hidden, isFocused: () => false, isMaximized: () => false,
    webContents: {}, destroy: vi.fn(),
  });
  const fresh = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, showInactive() { this.emit('show'); },
  });
  const dialog = { showMessageBox: vi.fn(async () => ({})) };
  const ctx = vm.createContext({
    mainWindow: old, pendingSwap: null, replacingMainWindow: false, desktopShutdownStarted: false,
    quitRequested: false, pendingRevealWindows: new Set(), maximizeOnShow: new Set(), slog() {},
    createWindow: () => fresh, dialog, ipcMain,
  });
  vm.runInContext(source.slice(source.indexOf('ipcMain.on("desktop:open-chat"'), source.indexOf('ipcMain.on("desktop:unread-count"')) + replaceBody, ctx);
  const origin = 'http://127.0.0.1:8799';
  const page = {};
  vm.runInNewContext(readFileSync(new URL('./preload.cjs', import.meta.url), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (key, value) => { page[key] = value; } },
      ipcRenderer: { on() {}, sendSync: () => '', invoke: async () => {}, send: (name, value) => ipcMain.emit(name, { sender: old.webContents }, value) },
    }),
    process: { argv: ['--murage-renderer-origin=' + origin] }, location: { origin }, URL, queueMicrotask,
  });
  vi.stubGlobal('window', page);
  try {
    startCall('room');
    if (state === 'hung up') endCall();
    assert.equal(ctx.replaceMainWindow('gpu-lost'), true);
    fresh.emit('ready-to-show');
    assert.equal(old.destroy.mock.calls.length, 1);
    if (state === 'hung up') {
      assert.equal(dialog.showMessageBox.mock.calls.length, 0);
      return;
    }
    if (hidden) {
      assert.equal(dialog.showMessageBox.mock.calls.length, 0);
      fresh.emit('show');
    }
    assert.equal(dialog.showMessageBox.mock.calls.length, 1);
    const [parent, options] = dialog.showMessageBox.mock.calls[0];
    assert.equal(parent, fresh);
    assert.match(options.message, /call ended/i);
    assert.match(options.message, /window/i);
    fresh.emit('show');
    assert.equal(dialog.showMessageBox.mock.calls.length, 1);
  } finally {
    endCall();
    vi.unstubAllGlobals();
  }
});

test('r2012 closing to the tray during a window replacement keeps Settings mounted for the hide', async () => {
  const { win: old, requests } = startupFixture({ ready: true, keepRunning: true });
  old.show();
  Object.assign(old, { isVisible: () => old.visible, isFocused: () => true, isMaximized: () => false, hide: () => { old.visible = false; } });
  const fresh = new EventEmitter();
  const ctx = vm.createContext({
    mainWindow: old, pendingSwap: null, replacingMainWindow: false, desktopShutdownStarted: false, quitRequested: false,
    pendingRevealWindows: new Set(), maximizeOnShow: new Set(), slog() {}, createWindow: () => fresh,
    backgroundLifecycle: { keepAliveWithoutWindows: () => true, notifyClosing: window => assert.equal(window, old) },
  });
  vm.runInContext(replaceBody, ctx);
  assert.equal(ctx.replaceMainWindow('gpu-lost'), true);
  old.close();
  const [{ port, payload }] = requests;
  try {
    assert.equal(payload, true);
    assert.equal(old.visible, true);
    const resumed = once(old, 'close');
    port.postMessage(null);
    await resumed;
    assert.equal(old.closed, false);
    assert.equal(old.visible, false);
    assert.equal(ctx.pendingSwap.wantVisible, false);
  } finally {
    old.emit('closed');
    port.close();
  }
});
