import { z } from "zod";

import { BOT_CHATS_SECTION_ID } from "./sidebar-layout";

/** The View menu's three layouts (1.0.28), under the names already stored so nobody's saved choice moves: "compact" (the
 *  default) and the older, wider "comfortable" are Names and last message, "icons" is Pictures only. "names" is new. */
export type SidebarDensity = "comfortable" | "compact" | "names" | "icons";

export const SIDEBAR_DENSITY_KEY = "murage.sidebarDensity";
export const SIDEBAR_COLLAPSED_SECTIONS_KEY = "murage.sidebarCollapsedSections.v1";
/** The projects whose chats are shown in the list (1.0.29), on this device. */
export const SIDEBAR_OPEN_PROJECTS_KEY = "murage.sidebarOpenProjects.v1";
export const SIDEBAR_SECTION_ORDER_KEY = "murage.sidebarSectionOrder.v1";
/** Set once the wide "comfortable" list was somebody's own, so that Names and last message is that list for them. */
export const SIDEBAR_WIDE_KEY = "murage.sidebarWide";
/** "off" keeps the chosen density on a narrow window; anything else folds. */
export const SIDEBAR_AUTO_RAIL_KEY = "murage.sidebarAutoRail";

/** The new install's density (0.1.62): Standard, 280px. */
export const DEFAULT_SIDEBAR_DENSITY: SidebarDensity = "compact";
/** What an install that ran before 0.1.62 was showing without a saved choice. */
const EARLIER_DEFAULT_DENSITY: SidebarDensity = "comfortable";

/** Keys only an install that has already run leaves behind. Read once, at
 *  the first render of a 0.1.62 build (installKind below), before this run
 *  can write any of them itself: the point is that an existing person
 *  without a saved density keeps the sidebar they know, and only a first run
 *  gets the new defaults. */
const EARLIER_RUN_KEYS = [
  SIDEBAR_COLLAPSED_SECTIONS_KEY,
  SIDEBAR_SECTION_ORDER_KEY,
  "murage-email-gate",
  "murage-flux-invite-dismissed",
];

export function hasEarlierRun(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return Boolean(target && EARLIER_RUN_KEYS.some((key) => target.getItem(key) !== null));
  } catch {
    return false;
  }
}

/** "fresh" for an install whose first run is a 0.1.62 build, "upgraded" for
 *  one that ran before. Decided once and remembered: the first run itself
 *  writes some of the keys hasEarlierRun reads (the email gate, the language),
 *  so asking again on the second launch would call a new install old. */
export const NAV_INSTALL_KEY = "murage.navInstall";
export type InstallKind = "fresh" | "upgraded";

export function installKind(storage?: (Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>) | null): InstallKind {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const saved = target?.getItem(NAV_INSTALL_KEY);
    if (saved === "fresh" || saved === "upgraded") return saved;
    const kind: InstallKind = hasEarlierRun(target) ? "upgraded" : "fresh";
    target?.setItem?.(NAV_INSTALL_KEY, kind);
    return kind;
  } catch {
    return "fresh";
  }
}

export function parseSidebarDensity(value: string | null, fallback: SidebarDensity = DEFAULT_SIDEBAR_DENSITY): SidebarDensity {
  switch (value) {
    case "comfortable":
    case "compact":
    case "names":
    case "icons":
      return value;
    default:
      return fallback;
  }
}

export function loadSidebarDensity(storage?: (Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>) | null): SidebarDensity {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const fallback = installKind(target) === "upgraded" ? EARLIER_DEFAULT_DENSITY : DEFAULT_SIDEBAR_DENSITY;
    return parseSidebarDensity(target?.getItem(SIDEBAR_DENSITY_KEY) ?? null, fallback);
  } catch {
    return DEFAULT_SIDEBAR_DENSITY;
  }
}

export function saveSidebarDensity(
  density: SidebarDensity,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(SIDEBAR_DENSITY_KEY, density);
  } catch {
    // Private browsing and locked-down webviews may reject localStorage.
    // The in-memory React state still makes the control useful this session.
  }
}

/** B92 (upstream #2067): the sidebar edge drags between these widths on a
 * desktop window. The chat always keeps at least SIDEBAR_CHAT_ROOM px. */
export const SIDEBAR_WIDTH_KEY = "murage.sidebarWidth";
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_CHAT_ROOM = 320;
export const SIDEBAR_WIDTH_STEP = 16;

/** The width the sidebar may take in a window this wide. */
export function clampSidebarWidth(width: number, viewportWidth: number): number {
  const most = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - SIDEBAR_CHAT_ROOM));
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(most, Math.round(Number.isFinite(width) ? width : SIDEBAR_MIN_WIDTH)));
}

/** The width the owner dragged to, or null for the density's own width. */
export function loadSidebarWidth(storage?: Pick<Storage, "getItem"> | null): number | null {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const raw = target?.getItem(SIDEBAR_WIDTH_KEY);
    if (raw === null || raw === undefined || !/^\d+$/.test(raw)) return null;
    const width = Number(raw);
    return width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH ? width : null;
  } catch {
    return null;
  }
}

/** null forgets the width, so the density's own width applies again. */
export function saveSidebarWidth(width: number | null, storage?: Pick<Storage, "setItem" | "removeItem"> | null): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    if (width === null) target?.removeItem(SIDEBAR_WIDTH_KEY);
    else target?.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // a blocked store still resizes this session
  }
}

export function loadAutoRail(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return target?.getItem(SIDEBAR_AUTO_RAIL_KEY) !== "off";
  } catch {
    return true;
  }
}

export function saveAutoRail(on: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(SIDEBAR_AUTO_RAIL_KEY, on ? "on" : "off");
  } catch {
    // as above: the session still honours the choice
  }
}

/** The window widths where the sidebar folds to the rail by itself: wider
 *  than a phone's drawer, too narrow to give the chat and a right-hand panel
 *  room beside a full sidebar. */
export const AUTO_RAIL_QUERY = "(min-width: 768px) and (max-width: 1099.98px)";

/** The density on screen: the chosen one, or the rail on a narrow window
 *  until the person picks a density themselves this session. */
export function effectiveSidebarDensity(chosen: SidebarDensity, { narrowWindow, autoRail, pinned }: { narrowWindow: boolean; autoRail: boolean; pinned: boolean }): SidebarDensity {
  return narrowWindow && autoRail && !pinned ? "icons" : chosen;
}

/** Sidebar density lives in the Sidebar, but Settings > General > Appearance
 *  picks it too, so the two share this small store. `pinned` is this
 *  session's "I chose": it stops the narrow-window rail. */
type DensityState = { density: SidebarDensity; autoRail: boolean; pinned: boolean };
let densityState: DensityState | null = null;
const densityListeners = new Set<() => void>();

export function sidebarDensityState(): DensityState {
  densityState ??= { density: loadSidebarDensity(), autoRail: loadAutoRail(), pinned: false };
  return densityState;
}

export function subscribeSidebarDensity(listener: () => void): () => void {
  densityListeners.add(listener);
  return () => densityListeners.delete(listener);
}

function publishDensity(next: DensityState): void {
  densityState = next;
  for (const listener of densityListeners) listener();
}

/** The layout that Names and last message stands for: the wide list for whoever had it, else the default. */
export function namesAndMessageDensity(): "comfortable" | "compact" {
  if (sidebarDensityState().density === "comfortable") return "comfortable";
  try { return globalThis.localStorage?.getItem(SIDEBAR_WIDE_KEY) === "on" ? "comfortable" : "compact"; } catch { return "compact"; }
}

/** A person's own choice: saved, and pinned for the session. */
export function chooseSidebarDensity(density: SidebarDensity): void {
  if (sidebarDensityState().density === "comfortable") {
    try { globalThis.localStorage?.setItem(SIDEBAR_WIDE_KEY, "on"); } catch { /* the choice itself still holds this session */ }
  }
  saveSidebarDensity(density);
  publishDensity({ ...sidebarDensityState(), density, pinned: true });
}

export function chooseAutoRail(on: boolean): void {
  saveAutoRail(on);
  publishDensity({ ...sidebarDensityState(), autoRail: on });
}

/** For tests: forget the session and read storage again. */
export function resetSidebarDensityState(): void {
  densityState = null;
}

const stringListSchema = z.array(z.string().min(1).max(240));

function parseStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = stringListSchema.safeParse(parsed);
    return result.success ? [...new Set(result.data)].slice(0, 100) : [];
  } catch {
    return [];
  }
}

function loadStringList(
  key: string,
  storage?: Pick<Storage, "getItem"> | null,
): string[] {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseStringList(target?.getItem(key) ?? null);
  } catch {
    return [];
  }
}

function saveStringList(
  key: string,
  values: string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const safe = [
      ...new Set(values.filter((value) => value.length > 0 && value.length <= 240)),
    ].slice(0, 100);
    target?.setItem(key, JSON.stringify(safe));
  } catch {
    // Private browsing and locked-down webviews may reject localStorage.
    // In-memory React state still keeps the interaction useful this session.
  }
}

/** Bot Chats fills itself, so a first run starts with it folded. An
 *  install that has run before keeps whatever it had. */
export function loadCollapsedSections(storage?: (Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>) | null): string[] {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    if (target && target.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) === null && installKind(target) === "fresh") return [BOT_CHATS_SECTION_ID];
  } catch {
    return [];
  }
  return loadStringList(SIDEBAR_COLLAPSED_SECTIONS_KEY, storage);
}

export function saveCollapsedSections(
  ids: string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveStringList(SIDEBAR_COLLAPSED_SECTIONS_KEY, ids, storage);
}

export function toggleCollapsedSection(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((candidate) => candidate !== id) : [...ids, id];
}

export function loadOpenProjects(storage?: Pick<Storage, "getItem"> | null): string[] {
  return loadStringList(SIDEBAR_OPEN_PROJECTS_KEY, storage);
}

export function saveOpenProjects(ids: string[], storage?: Pick<Storage, "setItem"> | null): void {
  saveStringList(SIDEBAR_OPEN_PROJECTS_KEY, ids, storage);
}

export function loadSectionOrder(storage?: Pick<Storage, "getItem"> | null): string[] {
  return loadStringList(SIDEBAR_SECTION_ORDER_KEY, storage);
}

export function saveSectionOrder(
  ids: string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveStringList(SIDEBAR_SECTION_ORDER_KEY, ids, storage);
}
