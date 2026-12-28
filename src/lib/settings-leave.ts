// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one way out of a bot's settings page (UX-L3B S7, designs/UX-L3B-S7-CHOKE-1019.md). The store's dispatch asks
// `holdForBotPage` before every action, so any opener anywhere (Cmd/Ctrl+, a Settings link, a header button) that would
// take the page away first gets the page's own unsaved-edit question. Types only from the store: no import cycle.
import type { Action, AppState } from "@/state/store";
import { leavesSettingsFrame } from "./settings-frame";

/** Runs `operation` once the bot's page may be left (the page's own check: asks on unsaved edits, waits on a save). `discarded`: it did ask, and the answer was yes. */
export type BotPageLeave = (operation: (discarded?: boolean) => void) => void;
/** The settings page's own check. `out`: the way goes out of settings, not to another settings page. On Keep editing `operation` never runs, then or later. */
export type SettingsFrameLeave = (operation: () => void, out: boolean) => void;

/** Every reducer case that writes `settingsOpen` (or SHELL_OVERLAYS_CLOSED). A gate test keeps this list complete. */
export const BOT_PAGE_LEAVE_ACTIONS = [
  "toggleSettings", "toggleAppSettings", "toggleComputer", "toggleInspector",
  "showToday", "showNeedsYou", "showHealth", "showRoutines", "showTeamMap", "showAllChats", "showSkillRecorder",
] as const satisfies readonly Action["type"][];

let pageLeave: (() => BotPageLeave | null) | null = null;
let passing = false;
let frameLeave: { ask: SettingsFrameLeave; close: () => void } | null = null;

/** The Settings window registers its bot page's check while one shows; the returned function unregisters it. */
export function registerBotPageLeave(get: () => BotPageLeave | null): () => void {
  pageLeave = get;
  return () => { if (pageLeave === get) pageLeave = null; };
}

/** The settings page registers its check while it shows, and what closes it; the returned function unregisters both. */
export function registerSettingsFrameLeave(ask: SettingsFrameLeave, close: () => void): () => void {
  const mine = { ask, close };
  frameLeave = mine;
  return () => { if (frameLeave === mine) frameLeave = null; };
}

// The question stands before a WHOLE operation, never between its steps: a way in that selects, switches, starts a call or
// waits for the server is one `operation`, and none of it has happened while the question is open. On a way out the page
// closes first, so whatever the operation does later, after an answer from the server too, has nothing left to ask about.
function askFrame(operation: () => void, out: boolean): void {
  const { ask, close } = frameLeave!;
  ask(() => passThrough(() => { if (out) close(); operation(); }), out);
}

/** A leave already answered: dispatches made while `operation` runs do not ask again. */
export function passThrough(operation: () => void): void {
  const before = passing;
  passing = true;
  try { operation(); } finally { passing = before; }
}

const askNow = (): BotPageLeave | null => (passing ? null : pageLeave?.() ?? null);

/** Runs `operation` (which may dispatch several actions) after the open bot page's check, or at once when there is none. */
export function leaveBotPage(operation: () => void): void {
  if (frameLeave && !passing) { askFrame(operation, false); return; }
  const ask = askNow();
  if (ask) ask(() => passThrough(operation)); else operation();
}

/** Runs `operation`, which goes to a chat or a place, after the settings page's check: the app pages' unsaved words are asked
 *  about too. Every way in with more than one step, or with a step before its first dispatch (a request, a draft, a call),
 *  goes through here as a whole. Today's window floats, so with it (or with nothing open) `operation` runs at once. */
export function leaveSettingsPage(operation: () => void): void {
  if (frameLeave && !passing) askFrame(operation, true); else operation();
}

/** Whether `action` would unmount the bot page now showing. */
export function leavesBotPage(state: Pick<AppState, "settingsOpen" | "settingsBotId" | "selectedId" | "appSettingsOpen" | "computerOpen" | "inspectorOpen">, action: Action): boolean {
  if (!state.settingsOpen) return false;
  switch (action.type) {
    case "toggleSettings": {
      if (!(action.open ?? !state.settingsOpen)) return true;
      const shown = state.settingsBotId ?? state.selectedId;
      return action.botId != null && action.botId !== shown;
    }
    case "toggleAppSettings": return action.open ?? !state.appSettingsOpen;
    case "toggleComputer": return action.open ?? !state.computerOpen;
    case "toggleInspector": return action.open ?? !state.inspectorOpen;
    case "showToday": case "showNeedsYou": case "showHealth": case "showRoutines": case "showTeamMap": case "showAllChats": case "showSkillRecorder":
      return true;
    default:
      return false;
  }
}

/** The store's dispatch gate: true when the action was handed to the bot page's check (it is run again, once, on yes). */
export function holdForBotPage(state: Parameters<typeof leavesBotPage>[0] & Pick<AppState, "settingsFrame"> & Partial<Pick<AppState, "appSettingsSection">>, action: Action, run: () => void): boolean {
  if (frameLeave && !passing) {
    const out = leavesSettingsFrame(state, action);
    const changingPage = state.appSettingsOpen && (
      (action.type === "toggleAppSettings" && action.section !== undefined && action.section !== state.appSettingsSection)
      || (action.type === "toggleSettings" && action.open !== false)
    );
    if (!out && !changingPage && !leavesBotPage(state, action)) return false;
    askFrame(run, out);
    return true;
  }
  const ask = askNow();
  if (!ask || !leavesBotPage(state, action)) return false;
  ask(() => passThrough(run));
  return true;
}

type Focusable = { closest(selector: string): unknown; isConnected?: boolean; focus(): void };
let sessionOpener: Focusable | null = null;

/** What focus goes back to when the Settings window closes. Focus outside the window (and the editors it owns) starts a
 *  session; a window that mounts while focus is still in the one it replaces (app page to bot page) keeps that opener. */
export function settingsOpener<T extends Focusable>(active: T | null | undefined): T | null {
  if (active && typeof active.closest === "function" && !active.closest(".settings-dialog, [data-settings-frame], [data-settings-owned]")) {
    sessionOpener = active;
    return active;
  }
  return sessionOpener && sessionOpener.isConnected !== false ? (sessionOpener as T) : null;
}
