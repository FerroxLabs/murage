// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Electron has no global mouse-move event. Sample once for all floating windows,
// only while at least one is visible and free to follow.
export function createCursorDisplay({ screen, powerMonitor, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const surfaces = new Map(), paused = new Set(), subscriptions = [];
  let timer = null, lastPoint = null;
  const cursorDisplay = () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const queue = () => { timer = setTimer(tick, 150); timer?.unref?.(); };
  const tick = () => {
    queue();
    const point = screen.getCursorScreenPoint();
    if (point.x === lastPoint?.x && point.y === lastPoint?.y) return;
    lastPoint = point;
    const display = screen.getDisplayNearestPoint(point);
    for (const move of surfaces.keys()) move(display);
  };
  const schedule = () => {
    const active = !paused.size && surfaces.size && ![...surfaces.values()].some(Boolean)
      && screen.getCursorScreenPoint && screen.getDisplayNearestPoint && screen.getAllDisplays().length > 1;
    if (!active) { cancel(); return; }
    if (timer !== null) return;
    lastPoint = null;
    queue();
  };
  for (const [source, start, end] of [[powerMonitor, "suspend", "resume"],
    [powerMonitor, "lock-screen", "unlock-screen"], [screen, "display-sleep", "display-wake"]]) {
    if (!source?.on) continue;
    const pause = () => { paused.add(start); cancel(); };
    const resume = () => { paused.delete(start); schedule(); };
    source.on(start, pause); source.on(end, resume);
    subscriptions.push(() => { source.removeListener(start, pause); source.removeListener(end, resume); });
  }
  return {
    select(displays) {
      return displays.length > 1 && !paused.size && screen.getCursorScreenPoint && screen.getDisplayNearestPoint
        ? cursorDisplay() : displays[0] ?? screen.getPrimaryDisplay();
    },
    update(move, visible, holding) {
      if (visible) surfaces.set(move, holding); else surfaces.delete(move);
      lastPoint = null;
      schedule();
    },
    destroy() { cancel(); surfaces.clear(); for (const stop of subscriptions) stop(); },
  };
}
