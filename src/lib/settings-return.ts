// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The way back from the full Settings page (settings-page-2 DESIGN.md section 4): where the person was, what one press
// of Esc does, and the words on the Back button. Pure: the frame reads the state, draws the words and runs the step.
// Types only from the store, so nothing of the app comes with it.
import type { AppState } from "@/state/store";

export type SettingsView = AppState["activeView"];

/** What "where the person was" is read from. */
export interface ReturnState {
  activeView: SettingsView;
  selectedId: string;
  bots: ReadonlyArray<{ id: string; name: string; threadId: string; tasks?: ReadonlyArray<{ threadId: string; title: string }> }>;
  groups: ReadonlyArray<{ id: string; name: string; threadId: string; dm?: boolean }>;
}

export interface SettingsOrigin<Opener = unknown> {
  view: SettingsView;
  /** The bot or room that was selected. */
  selectedId: string;
  threadId: string | null;
  /** The element that had focus (R19). */
  opener: Opener | null;
}

export function settingsOriginOf<Opener>(state: ReturnState, opener: Opener | null): SettingsOrigin<Opener> {
  const owner = state.bots.find((bot) => bot.id === state.selectedId) ?? state.groups.find((group) => group.id === state.selectedId);
  return { view: state.activeView, selectedId: state.selectedId, threadId: owner?.threadId ?? null, opener };
}

/** One per window. `open` keeps the first record: moving between settings pages or bots is not a new way in. */
export function createSettingsOrigin<Opener = unknown>() {
  let origin: SettingsOrigin<Opener> | null = null;
  return {
    open(state: ReturnState, opener: Opener | null): void { origin ??= settingsOriginOf(state, opener); },
    current: (): SettingsOrigin<Opener> | null => origin,
    /** Settings closed: hands the record out once and forgets it. */
    close(): SettingsOrigin<Opener> | null {
      const last = origin;
      origin = null;
      return last;
    },
  };
}

/** What is open over the settings page right now. */
export interface SettingsEscState {
  /** A dialog or confirm, the leave question included (closing that one means Keep editing). */
  dialogOpen: boolean;
  /** The bot chooser, a menu or a picker. */
  layerOpen: boolean;
  search: string;
  /** The person jumped here from another settings page. */
  jumped: boolean;
  /** An editor holds an unsaved draft. */
  unsaved: boolean;
}

export type SettingsEscStep = "close-dialog" | "close-layer" | "clear-search" | "jump-back" | "ask-leave" | "return";

/** E1 to E6: one press does one thing, and the first line that applies is it. */
export function settingsEscStep(state: SettingsEscState): SettingsEscStep {
  if (state.dialogOpen) return "close-dialog";
  if (state.layerOpen) return "close-layer";
  if (state.search.trim()) return "clear-search";
  if (state.jumped) return "jump-back";
  if (state.unsaved) return "ask-leave";
  return "return";
}

/** A locale key and its parameters: the frame reads them with sw(). */
export interface Words { key: string; params?: Record<string, string> }

export interface BackWords {
  /** On the button. */
  label: Words;
  /** What a screen reader hears. */
  name: Words;
}

const VIEW_KEY: Record<Exclude<SettingsView, "chat">, string> = {
  today: "settings.back.today",
  "needs-you": "settings.back.needsYou",
  routines: "settings.back.routines",
  health: "settings.back.health",
  "all-chats": "settings.back.allChats",
  "team-map": "settings.back.teamMap",
  "skill-recorder": "settings.back.skillRecorder",
};

/** R2. The names are read when the button is drawn, so a rename shows. A bot-to-bot channel reads as a chat. */
export function settingsBackWords(origin: Pick<SettingsOrigin, "view" | "selectedId" | "threadId">, state: Pick<ReturnState, "bots" | "groups">): BackWords {
  const plain = (key: string): BackWords => ({ label: { key }, name: { key } });
  if (origin.view !== "chat") return plain(VIEW_KEY[origin.view]);
  const room = state.groups.find((group) => group.id === origin.selectedId && !group.dm);
  if (room) return { label: { key: "settings.back.room" }, name: { key: "settings.back.roomNamed", params: { name: room.name } } };
  const chat = plain("workspacePane.backToChat");
  const bot = state.bots.find((candidate) => candidate.id === origin.selectedId);
  if (!bot) return chat;
  const title = bot.tasks?.find((task) => task.threadId === origin.threadId)?.title.trim();
  return { label: chat.label, name: title
    ? { key: "settings.back.chatNamed", params: { title, name: bot.name } }
    : { key: "settings.back.chatWith", params: { name: bot.name } } };
}
