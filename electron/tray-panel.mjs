// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { fileURLToPath } from "node:url";

const PRELOAD = fileURLToPath(new URL("./attention-window-preload.cjs", import.meta.url));
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const WIDTH = 380, MAX_HEIGHT = 560, MIN_HEIGHT = 120;

/** User-invoked surface only. No presence callback ever opens this window.
 * loadUrlFor must be the SAME function supplied to createAttentionIpc.
 * attentionIpc.unregister should also invalidate the host's window tokens.
 * fit(windowId, height): the page's content height (Notify v2 item 4). The window
 * fits it, at least 120 and at most 560 (then the page scrolls) and never past the
 * work area, keeping the edge it is anchored to. Until the page reports, 560.
 */
export function createTrayPanel({ BrowserWindow, tray, screen, platform, attentionIpc, loadUrlFor, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, presence = () => ({}), onPanelOpen = () => {} }) {
  const kind = platform === "darwin" ? "popover" : platform === "win32" ? "flyout" : "popup";
  let win = null, loaded = null, wanted = false, visible = false, destroyTimer = null, hideGeneration = 0, fitted = null, anchored;
  const cancelDestroy = () => { hideGeneration++; if (destroyTimer !== null) clearTimer(destroyTimer); destroyTimer = null; };
  const destroy = () => {
    cancelDestroy(); wanted = false; visible = false;
    const old = win; win = null; loaded = null; fitted = null;
    if (old && !old.isDestroyed()) old.destroy();
  };
  const hide = () => {
    if (!wanted && !visible && destroyTimer !== null) return;
    wanted = false; visible = false;
    if (!win || win.isDestroyed()) return;
    win.hide(); cancelDestroy();
    const deadline = now() + 120000, ticket = hideGeneration;
    destroyTimer = setTimer(() => {
      if (ticket !== hideGeneration || wanted) return;
      destroy();
    }, Math.max(0, deadline - now()));
    destroyTimer?.unref?.();
  };
  const position = bounds => {
    anchored = bounds;
    const anchor = platform === "linux" ? null : bounds ?? tray.getBounds();
    const area = anchor ? screen.getDisplayNearestPoint({ x: Math.round(anchor.x + anchor.width / 2), y: Math.round(anchor.y + anchor.height / 2) }).workArea : screen.getPrimaryDisplay().workArea;
    const width = Math.min(WIDTH, area.width), height = Math.min(fitted ?? MAX_HEIGHT, area.height);
    const x = anchor ? anchor.x + anchor.width / 2 - width / 2 : area.x + area.width - width;
    const below = anchor ? anchor.y + anchor.height : area.y;
    const y = anchor && below + height > area.y + area.height ? anchor.y - height : below;
    win.setBounds({ x: Math.round(clamp(x, area.x, area.x + area.width - width)), y: Math.round(clamp(y, area.y, area.y + area.height - height)), width, height });
  };
  const show = async bounds => {
    onPanelOpen();
    cancelDestroy(); wanted = true;
    const cached = win && !win.isDestroyed();
    if (!win || win.isDestroyed()) {
      const created = new BrowserWindow({ width: WIDTH, height: MAX_HEIGHT, frame: platform === "linux", skipTaskbar: true, show: false, resizable: false,
        ...(platform === "darwin" ? { type: "panel" } : {}),
        webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } });
      win = created;
      // Failure to protect does not prevent an explicit open. Never auto-show.
      if (platform === "darwin" || platform === "win32") try { created.setContentProtection(true); } catch {}
      try { presence(); } catch {}
      const id = created.webContents.id;
      attentionIpc.register(id, kind);
      created.on("closed", () => {
        attentionIpc.unregister(id);
        if (win === created) { cancelDestroy(); win = null; loaded = null; wanted = false; visible = false; fitted = null; }
      });
      if (platform !== "linux") created.on("blur", hide);
      created.webContents.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown" || input.key !== "Escape") return;
        event.preventDefault();
        hide();
      });
      for (const event of ["will-navigate", "will-frame-navigate", "will-attach-webview"]) created.webContents.on(event, event => event.preventDefault());
      created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      loaded = Promise.resolve().then(() => { if (!created.isDestroyed()) return created.loadURL(loadUrlFor(kind)); });
    }
    const current = win;
    try { position(bounds); await loaded; } catch { if (win === current) destroy(); return; }
    if (win !== current || current.isDestroyed() || !wanted || visible) return;
    if (cached) current.webContents.send("attention-window:changed");
    current.webContents.send("attention-window:panel", true);
    visible = true; current.show(); current.focus();
  };
  const fit = (windowId, height) => {
    if (!win || win.isDestroyed() || win.webContents.id !== windowId || !Number.isFinite(height) || height <= 0) return false;
    const next = clamp(Math.ceil(height), MIN_HEIGHT, MAX_HEIGHT);
    if (next !== fitted) { fitted = next; position(anchored); }
    return true;
  };
  return { show, hide, destroy, fit, isOpen: () => visible, toggle: bounds => wanted ? hide() : show(bounds) };
}
