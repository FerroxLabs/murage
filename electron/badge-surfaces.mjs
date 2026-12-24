// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { badgeSurfaceText } from "./badge-surface-copy.mjs";

const TASKS = Object.freeze([
  ["new-chief", "badgeSurfaces.newChief"],
  ["needs-you", "badgeSurfaces.openNeedsYou"],
  ["pause", "badgeSurfaces.pauseAutomations"],
  ["resume", "badgeSurfaces.resumeAutomations"],
]);
const knownTask = task => TASKS.some(([id]) => id === task);
const taskKey = id => TASKS.find(([task]) => task === id)[1];

/** The lines the Dock menu and the jump list show (design item 5): what waits first, then Open Needs you, New task for
 * Chief and Pause automations; while automations are paused the header says so and the line flips to Resume. An unknown
 * pause state keeps today's Pause line. */
export function badgeMenuLines({ needsYou, paused } = {}) {
  const count = badgeCountFor({ mode: "needs-you", needsYou });
  if (paused === true) return { header: ["badgeSurfaces.paused"], tasks: ["resume", "new-chief"] };
  return { header: count > 0 ? [count === 1 ? "badgeSurfaces.needsYouOne" : "badgeSurfaces.needsYouMany", { count }] : null,
    tasks: ["needs-you", "new-chief", "pause"] };
}

// 3x5 digits and "+" for the Windows overlay number, one row per string, "#" = ink.
const GLYPHS = {
  0: ["###", "#.#", "#.#", "#.#", "###"], 1: [".#.", "##.", ".#.", ".#.", "###"], 2: ["###", "..#", "###", "#..", "###"],
  3: ["###", "..#", "###", "..#", "###"], 4: ["#.#", "#.#", "###", "..#", "..#"], 5: ["###", "#..", "###", "..#", "###"],
  6: ["###", "#..", "###", "#.#", "###"], 7: ["###", "..#", ".#.", ".#.", ".#."], 8: ["###", "#.#", "###", "#.#", "###"],
  9: ["###", "#.#", "###", "..#", "###"], "+": ["...", ".#.", "###", ".#.", "..."],
};
/** The overlay's words: 1 to 99, then 99+ (the design's count chip). */
export const overlayLabel = count => count > 99 ? "99+" : String(count);

/** Windows overlay: a red disc carrying the Needs you number in white (the taskbar draws no number of its own). */
export function createUnreadBadgeIcon(nativeImage, count = 0) {
  const text = count > 0 ? overlayLabel(count) : "";
  const icon = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const width = 16 * scaleFactor;
    const center = (width - 1) / 2;
    const radius = 7.5 * scaleFactor;
    const buffer = Buffer.alloc(width * width * 4);
    for (let y = 0; y < width; y++) {
      for (let x = 0; x < width; x++) {
        if ((x - center) ** 2 + (y - center) ** 2 <= radius ** 2) {
          buffer.writeUInt32LE(0xffdc3232, (y * width + x) * 4);
        }
      }
    }
    const textWidth = (text.length * 4 - 1) * scaleFactor;
    const left = Math.floor((width - textWidth) / 2), top = Math.floor((width - 5 * scaleFactor) / 2);
    [...text].forEach((char, index) => GLYPHS[char].forEach((row, gy) => [...row].forEach((cell, gx) => {
      if (cell !== "#") return;
      for (let dy = 0; dy < scaleFactor; dy++) for (let dx = 0; dx < scaleFactor; dx++) {
        const x = left + (index * 4 + gx) * scaleFactor + dx, y = top + gy * scaleFactor + dy;
        buffer.writeUInt32LE(0xffffffff, (y * width + x) * 4);
      }
    })));
    icon.addRepresentation({ buffer, width, height: width, scaleFactor });
  }
  return icon;
}

export function badgeCountFor({ mode, unread, needsYou } = {}) {
  const value = mode === "needs-you" ? needsYou : mode === "unread" ? unread : 0;
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Native objects and the Windows overlay images (one per number) arrive from main. No timers or windows are created here. */
export function createBadgeSurfaces({ app, Menu, platform, prefs, onTask, t, window, overlayIcon }) {
  const words = (key, values) => {
    try {
      const translated = t?.(key, values);
      if (typeof translated === "string" && translated.trim() && translated !== key) return translated;
    } catch { /* use the catalogue's English wording */ }
    return badgeSurfaceText("en", key, values);
  };
  let shownMenu = null;
  return {
    apply({ unread, needsYou }, win = window?.()) {
      const preference = prefs();
      const mode = preference?.badgeCount;
      let count = preference?.surfaces?.badge === true ? badgeCountFor({ mode, unread, needsYou }) : 0;
      // Today's unread path caps the combined local and Cloud count at 999.
      if (mode === "unread") count = Math.min(count, 999);
      if (platform === "win32") {
        if (!win || win.isDestroyed()) return;
        const icon = count > 0 ? overlayIcon(count) : null;
        win.setOverlayIcon(icon && !icon.isEmpty() ? icon : null,
          mode === "needs-you" ? words("badgeSurfaces.needsYouCount", { count })
            : count > 0 ? `${count} unread conversation${count === 1 ? "" : "s"}` : "No unread conversations");
      } else if (platform === "darwin" || platform === "linux") app.setBadgeCount(count);
    },
    /** state = {needsYou, paused} from the tray summary; rebuilt only when the lines change. */
    refreshMenu(state = {}) {
      const enabled = prefs()?.surfaces?.badge === true;
      const lines = enabled ? badgeMenuLines(state) : null;
      const header = lines?.header ? words(...lines.header) : null;
      const tasks = (lines?.tasks ?? []).map(id => [id, words(taskKey(id))]);
      const key = JSON.stringify([header, tasks]);
      if (key === shownMenu) return;
      if (platform === "win32") {
        // A jump list has no disabled header: it carries the same task lines.
        app.setUserTasks(tasks.map(([id, title]) => ({
          program: process.execPath, arguments: `--murage-task=${id}`,
          iconPath: process.execPath, iconIndex: 0, title, description: title,
        })));
      } else if (platform === "darwin") {
        app.dock?.setMenu(Menu.buildFromTemplate([
          ...(header ? [{ label: header, enabled: false }] : []),
          ...tasks.map(([id, label]) => ({ label, click: () => onTask(id) })),
        ]));
      } else return;
      shownMenu = key;
    },
  };
}

/** The first task argument decides, including when it is malformed. Never inspect later task arguments. */
export function parseMurageTask(argv) {
  try {
    if (!Array.isArray(argv)) return null;
    for (const arg of argv) {
      if (typeof arg !== "string") continue;
      if (arg === "--murage-task") return null;
      if (!arg.startsWith("--murage-task=")) continue;
      if (arg.length > 32) return null;
      const task = arg.slice("--murage-task=".length);
      return knownTask(task) ? task : null;
    }
  } catch { /* argv is untrusted input */ }
  return null;
}

export function routeMurageTask({ task, badgeMenuOn, open, openNeedsYou, newChiefTask, pauseAutomations, resumeAutomations }) {
  if (!knownTask(task)) return;
  if (badgeMenuOn !== true) return open();
  if (task === "new-chief") return newChiefTask();
  if (task === "needs-you") return openNeedsYou();
  if (task === "resume") return resumeAutomations();
  return pauseAutomations();
}
