// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The star ask (q1025-starask, SPEC approved 2026-12-01): one shared state for the three ways Murage asks for a GitHub star.
//   A) Desktop: a centered modal over the dimmed app.
//   C) Desktop: a hero card (a note from the founder) on the Today page.
//   D) Cloud homes only, instead of A and C: a modal.
//
// Show rules, all in starAskShows / starHeroShows so a screen cannot forget one:
//   - only after the 3rd successful task AND day 3+ (Cloud: the 5th task);
//   - only when idle: never during a turn, setup, error or approval card;
//   - the modals (A, D) at most once a week and 4 times in total; C stays on Today until starred or closed;
//   - all gone for good after "Star Murage on GitHub" is clicked or "Don't ask again" (the Settings switch is the same flag);
//   - Cloud: not in the first week (counted from the first day this home was seen here), never near billing (Settings open).
//
// The counts sit in this window's own storage under the one key the old "Like Murage so far?" toast used, so its star click
// and its Settings switch carry over. The only outbound steps are the owner's own click, which opens the project page in the
// system browser, and the public star count (lib/star-count.ts), fetched without a token at most once a day.
import { isCloudHome, isCloudOrigin } from "./cloud-workspace";
import { inNativeShell } from "./native-shell";
import { openedInBrowser } from "./open-external";

export const STAR_URL = "https://github.com/FerroxLabs/murage";
export const STAR_STORE_NAME = "murage.starPrompt.v1";
/** Successful tasks needed before any ask: 3 on the desktop, 5 on a Cloud home. */
export const STAR_TASKS_DESKTOP = 3;
export const STAR_TASKS_CLOUD = 5;
/** "Day 3+": the third calendar day counted from the first day Murage was used here. */
export const STAR_FIRST_DAY = 3;
/** The modals: at most once a week, at most 4 times in total. */
export const STAR_ASK_GAP_DAYS = 7;
export const STAR_ASK_MAX = 4;
/** Cloud: not in the first week of the subscription. */
export const STAR_CLOUD_QUIET_DAYS = 7;
/** The most days kept: far more than the rules need, so the record stays small. */
const MAX_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface StarState {
  /** Local calendar days (YYYY-MM-DD) with a finished turn, oldest first, the newest MAX_DAYS. */
  days: string[];
  /** The first time (epoch ms) a finished turn was seen in this window. 0 = never. */
  firstSeen: number;
  /** The newest finished turn went well. A failed one is the "error" case: nothing asks until a turn goes well again. */
  lastTurnOk: boolean;
  /** Turns that finished well, capped. */
  okTasks: number;
  /** How many times a modal (A or D) has been shown. */
  asks: number;
  /** When a modal was last shown (epoch ms). 0 = never. */
  lastAsk: number;
  /** "Star Murage on GitHub" was clicked and the page opened. */
  starred: boolean;
  /** "Don't ask again", the close x on the Today card, or the Settings switch turned the ask off. */
  off: boolean;
}

export interface StarContext {
  now: number;
  /** A Cloud home window (or a page a Cloud home served): D only, never A or C. */
  cloud: boolean;
  /** Whether the harness confirmed this renderer is on the owner's computer. */
  desktop: boolean | undefined;
  storeBuild: boolean;
  allowInStores: boolean;
  turnRunning: boolean;
  approvalOpen: boolean;
  /** First-run setup is up, or its state is not known yet. */
  setupOpen: boolean;
  /** Settings (where billing lives) or another full-screen panel is open. */
  panelOpen: boolean;
  /** The Today card (C) is on screen: the modal waits, so the owner is never asked twice at once. */
  heroOnScreen?: boolean;
}

export type StarAskKind = "desktop" | "cloud";

type Store = Pick<Storage, "getItem" | "setItem">;

export const freshStarState = (): StarState => ({ days: [], firstSeen: 0, lastTurnOk: false, okTasks: 0, asks: 0, lastAsk: 0, starred: false, off: false });

/** The owner's local calendar day, so "day 3" means days on their clock. */
export function dayKey(now: number): string {
  const date = new Date(now);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Local midnight of the day `now` falls on, so day counts follow the calendar, not 24-hour blocks. */
function startOfDay(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Which day of use `now` is: the first day is 1. 0 before anything was used. */
export function dayOfUse(state: StarState, now: number): number {
  if (state.firstSeen <= 0) return 0;
  return Math.round((startOfDay(now) - startOfDay(state.firstSeen)) / DAY_MS) + 1;
}

/** A finished turn: count the day once, count a good one, and remember whether it went well. */
export function noteTurnFinished(state: StarState, ok: boolean, now: number): StarState {
  const key = dayKey(now);
  const days = state.days.includes(key) ? state.days : [...state.days, key].slice(-MAX_DAYS);
  return {
    ...state,
    days,
    firstSeen: state.firstSeen > 0 ? state.firstSeen : now,
    lastTurnOk: ok,
    okTasks: ok ? Math.min(state.okTasks + 1, 999) : state.okTasks,
  };
}

/** A modal (A or D) went up: it counts toward the weekly and the total cap at once, whatever button follows. */
export const noteAskShown = (state: StarState, now: number): StarState => ({ ...state, asks: state.asks + 1, lastAsk: now });
export const clickStar = (state: StarState): StarState => ({ ...state, starred: true });
export const clickDontAsk = (state: StarState): StarState => ({ ...state, off: true });

export const setStarPromptOn = (state: StarState, on: boolean): StarState => ({ ...state, off: !on });
export const starPromptSetting = (state: StarState): boolean => !state.off;

/** Everything A, C and D share: forever-off, the surface, the store build, idle, the task count and the day. */
function eligible(state: StarState, context: StarContext): boolean {
  if (state.off || state.starred) return false;
  if (!context.cloud && context.desktop !== true) return false;
  if (context.storeBuild && !context.allowInStores) return false;
  if (context.turnRunning || context.approvalOpen || context.setupOpen) return false;
  if (!state.lastTurnOk) return false;
  if (state.okTasks < (context.cloud ? STAR_TASKS_CLOUD : STAR_TASKS_DESKTOP)) return false;
  if (dayOfUse(state, context.now) < STAR_FIRST_DAY) return false;
  if (context.cloud && context.now < state.firstSeen + STAR_CLOUD_QUIET_DAYS * DAY_MS) return false;
  return true;
}

/** Whether the modal may go up now, and which one: "desktop" (A), "cloud" (D) or null. */
export function starAskShows(state: StarState, context: StarContext): StarAskKind | null {
  if (!eligible(state, context)) return null;
  if (context.panelOpen || context.heroOnScreen) return null;
  if (state.asks >= STAR_ASK_MAX) return null;
  if (state.lastAsk > 0 && context.now < state.lastAsk + STAR_ASK_GAP_DAYS * DAY_MS) return null;
  return context.cloud ? "cloud" : "desktop";
}

/** Whether the Today card (C) may show. Desktop only; no weekly cap: it stays until starred or closed. */
export function starHeroShows(state: StarState, context: StarContext): boolean {
  return !context.cloud && eligible(state, context);
}

/** Storage is untrusted: a damaged or hand-edited value reads as a fresh start, never as a crash or an ask. */
export function parseStarState(raw: string | null | undefined): StarState {
  const fresh = freshStarState();
  if (!raw) return fresh;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return fresh; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return fresh;
  const record = value as Record<string, unknown>;
  const count = (input: unknown) => (typeof input === "number" && Number.isInteger(input) && input > 0 && input < 1_000 ? input : 0);
  const time = (input: unknown) => (typeof input === "number" && Number.isFinite(input) && input > 0 ? input : 0);
  const days = Array.isArray(record.days)
    ? [...new Set(record.days.filter((day): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)))].slice(-MAX_DAYS)
    : [];
  // The old toast kept no first-seen time: its oldest counted day stands in, so an owner who already used Murage keeps their days.
  const legacyFirst = days.length > 0 ? new Date(`${days[0]}T12:00:00`).getTime() : 0;
  return {
    days,
    firstSeen: time(record.firstSeen) || (Number.isFinite(legacyFirst) ? legacyFirst : 0),
    lastTurnOk: record.lastTurnOk === true,
    okTasks: count(record.okTasks),
    asks: Math.min(count(record.asks), STAR_ASK_MAX),
    lastAsk: time(record.lastAsk),
    starred: record.starred === true,
    // The old toast ended for good after a second "Not now": that owner already said no twice, so it stays off.
    off: record.off === true || count(record.notNow) >= 2,
  };
}

function ownStorage(): Store | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function readStarState(storage: Store | undefined = ownStorage()): StarState {
  try { return parseStarState(storage?.getItem(STAR_STORE_NAME)); } catch { return freshStarState(); }
}

export function writeStarState(state: StarState, storage: Store | undefined = ownStorage()): void {
  try { storage?.setItem(STAR_STORE_NAME, JSON.stringify(state)); } catch { /* no storage: nothing is remembered, so nothing asks twice in one launch either */ }
}

// One state per window, shared by the store's turn frames, the modal, the Today card and the Settings row.
const listeners = new Set<() => void>();
let current: StarState | undefined;

function load(): StarState {
  return (current ??= readStarState());
}

function commit(next: StarState): void {
  current = next;
  writeStarState(next);
  for (const listener of [...listeners]) listener();
}

export const getStarState = (): StarState => load();
export function subscribeStarState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Counts on the owner's computer and on a Cloud home: the Cloud home's own local count of good tasks, the same counter the
 * desktop uses (D waits for the 5th). Replaying an old turn after reconnect must not count as activity. */
export function noteStarTurn(event: { type: string; ok?: boolean }, computer: boolean | undefined, replayed: boolean): void {
  if ((computer !== true && !isCloudHome()) || replayed || event.type !== "turn.completed") return;
  commit(noteTurnFinished(load(), event.ok !== false, Date.now()));
}
export const markAskShown = (): void => commit(noteAskShown(load(), Date.now()));
export const pressStar = (): void => commit(clickStar(load()));
export const pressDontAsk = (): void => commit(clickDontAsk(load()));
export const switchStarPrompt = (on: boolean): void => commit(setStarPromptOn(load(), on));

/** The page opens in the system browser: the desktop bridge, the Cloud window's own bridge, or (a Cloud home in the owner's
 * browser) a new tab. True means handed off; false means it did not open, and the ask stays. */
export async function openStarPage(): Promise<boolean> {
  if (globalThis.window?.muragebox?.openExternal) return openedInBrowser(STAR_URL);
  const cloud = globalThis.window?.muragecloud?.openExternal;
  if (cloud) {
    try { await cloud(STAR_URL); return true; } catch { return false; }
  }
  try {
    const tab = globalThis.window?.open("", "_blank");
    if (!tab) return false;
    tab.opener = null;
    tab.location.replace(STAR_URL);
    return true;
  } catch { return false; }
}

// Whether the Today card is on screen, so the modal can wait for it.
let heroUp = false;
export const heroOnScreen = (): boolean => heroUp;
export function setHeroOnScreen(up: boolean): void {
  if (heroUp === up) return;
  heroUp = up;
  for (const listener of [...listeners]) listener();
}

/** The App Store, Play Store, Mac App Store and Windows Store builds hide outbound links, so the ask is hidden there too. The
 * phone apps load this page inside their shell; the desktop store builds say so through the preload (--murage-store=1). */
export function isStoreBuild(): boolean {
  const desktopStore = globalThis.window?.muragebox?.storeBuild === true;
  // The Cloud window says so through its own bridge; a Cloud window that does not say (an older build) counts as a store build.
  const cloudStore = isCloudOrigin() && globalThis.window?.muragecloud?.storeBuild !== false;
  return desktopStore || cloudStore || inNativeShell();
}

/** The build flag that says a store build may show the ask after all (VITE_MURAGE_STAR_IN_STORES=1). */
export function starAllowedInStores(): boolean {
  return (import.meta.env?.VITE_MURAGE_STAR_IN_STORES as string | undefined)?.trim() === "1";
}
