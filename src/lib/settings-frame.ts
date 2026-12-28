// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings as a page defaults on in the desktop app. A phone, a browser session and a
// surface that is not known yet keep today's window. Types only from the store, so nothing of the app comes with it.
import type { Action, AppState } from "@/state/store";

export const SETTINGS_FRAME_KEY = "murage.settings.frame";

/** An unset preference opens the page. Reading `localStorage` itself throws where site storage is
 *  denied, so it is read inside the try too. */
export function settingsFrameSwitch(storage?: Pick<Storage, "getItem">): boolean {
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(SETTINGS_FRAME_KEY);
    return value === null || value === "on";
  } catch { return false; }
}

/** Who gets the page: the owner's desktop app or its Cloud window, with the switch on. A Cloud home answers "desktop" to the
 *  owner's phone and browser too (server/sse-visibility.ts); `cloudBrowser` says it is one of those. */
export function settingsFrameFor(desktop: boolean | undefined, cloudBrowser: boolean, on: boolean = settingsFrameSwitch()): boolean {
  return desktop === true && !cloudBrowser && on;
}

type CoverState = Partial<Pick<AppState, "settingsFrame" | "settingsOpen" | "appSettingsOpen">>;

/** The settings page is open and covers what the person had in front of them. Today's window floats and never counts. */
export function settingsCover(state: CoverState): boolean {
  return state.settingsFrame === true && (state.settingsOpen === true || state.appSettingsOpen === true);
}

/** The selected chat or room is what the person sees, so what arrives in it counts as read. */
export function chatOnScreen(state: CoverState & Pick<AppState, "activeView">): boolean {
  return state.activeView === "chat" && !settingsCover(state);
}

/** Whether `action` leaves the settings page. A chat, a new bot or channel, a message, a place or a panel is somewhere else;
 *  another settings page or bot is not. */
export function leavesSettingsFrame(state: CoverState, action: Action): boolean {
  if (!settingsCover(state)) return false;
  switch (action.type) {
    case "toggleSettings": return state.settingsOpen === true && !(action.open ?? !state.settingsOpen);
    case "toggleAppSettings": return state.appSettingsOpen === true && !(action.open ?? !state.appSettingsOpen);
    case "toggleComputer": case "toggleInspector": return action.open !== false;
    case "select": case "switchTask": case "switchGroupTask": case "focusMessage":
    case "newBot": case "duplicateBot": case "createGroup": case "newTask": case "newGroupTask":
    case "showToday": case "showNeedsYou": case "showHealth": case "showRoutines": case "showTeamMap": case "showAllChats": case "showSkillRecorder":
      return true;
    default: return false;
  }
}
