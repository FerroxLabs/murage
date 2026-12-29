// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The device file `notify-surfaces.json` (NOTIFY-EVERYWHERE-1019, section 6.2): which outside-the-app surfaces this
// computer uses. Plain JS with no zod so Electron main imports it like the other shared/*.mjs; the .d.ts gives the
// renderer its types. Never throws: a bad value falls back to the origin-correct default for that field.

export const NOTIFY_SURFACES_VERSION = 1;
export const SURFACE_IDS = Object.freeze(["notify", "receipt", "tray", "pill", "badge", "bubble", "dock", "shortcut"]);
export const ORIGINS = Object.freeze(["new", "upgrade"]);
export const CHOOSER_STATES = Object.freeze(["unseen", "done", "kept-inside"]);
export const MAX_FILE_BYTES = 8192;
/** N11: the owner picks the bots in the edge dock, up to this many; none picked = the chief of staff and the pinned bot. */
export const MAX_DOCK_BOTS = 6;

/** Keep the owner's order. Only fall back when none of the saved picks are still visible. */
export function dockBotIds({ dockBots, pinnedBotId }, visibleIds, chiefId) {
  const visible = ids => [...new Set(ids)].filter(id => visibleIds.includes(id));
  const picked = visible(Array.isArray(dockBots) ? dockBots : []);
  return (picked.length ? picked : visible([chiefId, pinnedBotId])).slice(0, MAX_DOCK_BOTS);
}

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const ALERT_DEFAULTS = Object.freeze({
  notifyActions: true, quietSummary: true, receiptMinMinutes: 2, nudgeMinutes: 5, hideFullscreen: true, respectFocus: true,
});
export const ALERT_KEYS = Object.freeze(Object.keys(ALERT_DEFAULTS));

/** Defaults for one origin on one platform (spec section 2 table and 6.3). Every install counts Needs you (MAIN r196); the
 * idle pill (the Chief at the notch) is its own switch, off unless a file from before it had the pill on. */
export function notifySurfaceDefaults(origin, platform) {
  if (origin === "upgrade") {
    return {
      v: NOTIFY_SURFACES_VERSION, origin: "upgrade",
      surfaces: { notify: true, receipt: true, tray: false, pill: false, badge: true, bubble: false, dock: false, shortcut: false },
      ...ALERT_DEFAULTS, badgeCount: "needs-you", chiefHome: false,
      pinnedBotId: null, dockBots: [], shortcut: null, chooser: "done", asks: { backgroundApproval: true, longJob: true },
    };
  }
  return {
    v: NOTIFY_SURFACES_VERSION, origin: "new",
    surfaces: { notify: true, receipt: true, tray: platform !== "darwin", pill: platform === "darwin", badge: true, bubble: false, dock: false, shortcut: false },
    ...ALERT_DEFAULTS, badgeCount: "needs-you", chiefHome: false,
    pinnedBotId: null, dockBots: [], shortcut: null, chooser: "unseen", asks: { backgroundApproval: false, longJob: false },
  };
}

const MODIFIERS = new Set(["command", "cmd", "control", "ctrl", "commandorcontrol", "cmdorctrl", "alt", "option", "altgr", "shift", "super", "meta"]);
const NAMED_KEYS = new Set(["space", "tab", "capslock", "numlock", "scrolllock", "backspace", "delete", "insert", "return", "enter", "up", "down", "left", "right", "home", "end", "pageup", "pagedown", "escape", "esc", "plus", "minus"]);
/** An Electron accelerator that is safe to hand to globalShortcut: at least one modifier, exactly one key. */
export function validAccelerator(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 || value.trim() !== value) return false;
  const parts = value.split("+");
  if (parts.some(part => part.length === 0)) return false;
  const key = parts[parts.length - 1], mods = parts.slice(0, -1);
  if (mods.length === 0 || new Set(mods.map(part => part.toLowerCase())).size !== mods.length) return false;
  if (!mods.every(part => MODIFIERS.has(part.toLowerCase()))) return false;
  const lower = key.toLowerCase();
  if (MODIFIERS.has(lower)) return false;
  return /^[A-Za-z0-9]$/.test(key) || /^f([1-9]|1\d|2[0-4])$/.test(lower) || NAMED_KEYS.has(lower);
}

/** MAIN-RULING r195 (1) + r196 DESIGN item 1: the key Settings offers before one is recorded, Control+Option+Space (Control+Alt+Space
 * off the Mac). Only offered, never registered by itself; the taken-key check still runs on save and keeps the old key. */
export function suggestedShortcut(platform) {
  return platform === "darwin" ? "Control+Option+Space" : "Control+Alt+Space";
}

const BOOLEAN_KEYS = ["notifyActions", "quietSummary", "hideFullscreen", "respectFocus", "chiefHome"];
const BOT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const CHOICES = { badgeCount: ["needs-you", "unread"], receiptMinMinutes: [0, 2, 5], nudgeMinutes: [0, 5, 15], chooser: CHOOSER_STATES };

/** Check ONE key. Keys: a top-level key, `surfaces.<id>` or `asks.<name>`. Returns {ok:true,value} or {ok:false}. */
export function checkNotifySurfaceKey(key, value) {
  if (typeof key !== "string") return { ok: false };
  if (key.startsWith("surfaces.")) return SURFACE_IDS.includes(key.slice(9)) && typeof value === "boolean" ? { ok: true, value } : { ok: false };
  if (key.startsWith("asks.")) return ["backgroundApproval", "longJob"].includes(key.slice(5)) && typeof value === "boolean" ? { ok: true, value } : { ok: false };
  if (BOOLEAN_KEYS.includes(key)) return typeof value === "boolean" ? { ok: true, value } : { ok: false };
  if (Object.hasOwn(CHOICES, key)) return CHOICES[key].includes(value) ? { ok: true, value } : { ok: false };
  if (key === "pinnedBotId") return value === null || (typeof value === "string" && BOT_ID.test(value)) ? { ok: true, value } : { ok: false };
  if (key === "dockBots") return Array.isArray(value) && value.length <= MAX_DOCK_BOTS && value.every(id => typeof id === "string" && BOT_ID.test(id)) &&
    new Set(value).size === value.length ? { ok: true, value: [...value] } : { ok: false };
  if (key === "shortcut") return value === null || validAccelerator(value) ? { ok: true, value } : { ok: false };
  return { ok: false };
}

/** Normalise any parsed JSON into a full valid state. Returns null when it is not a version-1 object at all. */
export function normalizeNotifySurfaces(value, platform, fallbackOrigin = "new") {
  if (!isPlainObject(value) || value.v !== NOTIFY_SURFACES_VERSION) return null;
  const origin = ORIGINS.includes(value.origin) ? value.origin : fallbackOrigin;
  const out = notifySurfaceDefaults(origin, platform);
  if (Array.isArray(value.chosenAlerts)) out.chosenAlerts = ALERT_KEYS.filter(key => value.chosenAlerts.includes(key));
  if (isPlainObject(value.surfaces)) for (const id of SURFACE_IDS) { const r = checkNotifySurfaceKey(`surfaces.${id}`, value.surfaces[id]); if (r.ok) out.surfaces[id] = r.value; }
  if (isPlainObject(value.asks)) for (const name of ["backgroundApproval", "longJob"]) { const r = checkNotifySurfaceKey(`asks.${name}`, value.asks[name]); if (r.ok) out.asks[name] = r.value; }
  for (const key of [...BOOLEAN_KEYS, ...Object.keys(CHOICES), "pinnedBotId", "dockBots", "shortcut"]) { const r = checkNotifySurfaceKey(key, value[key]); if (r.ok) out[key] = r.value; }
  // A file from before 1.0.26 has no chiefHome: the Chief stays at the notch where the pill is on today, and the count
  // becomes Needs you like every other surface (Unread conversations stays a choice from here on).
  if (!Object.hasOwn(value, "chiefHome")) { out.chiefHome = out.surfaces.pill; out.badgeCount = "needs-you"; }
  // The pill exists on a Mac only; whatever a file says, no other OS runs it.
  if (platform !== "darwin") { out.surfaces.pill = false; out.chiefHome = false; }
  return out;
}
