// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H45 item 7 (CHATS-FINDABILITY-DESIGN 2.2-2.4): the chat list's Wide (docked) mode. The MODE is kept per device in
// localStorage; whether the column is open is this session's state, above every picker, so it follows the owner from
// bot to bot and into a channel. The column lives in the slot App draws beside the chat pane.
import { useSyncExternalStore } from "react";
import { SIDEBAR_CHAT_ROOM } from "./sidebar-preferences";
import { WORKSPACE_PANE_MIN_CHAT_WIDTH, WORKSPACE_PANE_MIN_WIDTH } from "./workspace-pane";

export const CHAT_LIST_MODE_KEY = "murage.chatListMode";
export const WIDE_COLUMN_PX = 360;
export type ChatListMode = "popup" | "wide";

/** Wide fits only while the transcript keeps the room the sidebar rule promises it. With the workspace pane open beside
 * the transcript (`shellWidth` = their shared <main>), that <main> must also stay above the width where the workspace
 * pane turns compact and hides the transcript (WorkspacePane.tsx setCompact). Widths are without the column. */
export function wideFits(paneWidth: number, shellWidth?: number): boolean {
  return paneWidth - WIDE_COLUMN_PX >= SIDEBAR_CHAT_ROOM
    && (shellWidth === undefined || shellWidth - WIDE_COLUMN_PX >= WORKSPACE_PANE_MIN_WIDTH + WORKSPACE_PANE_MIN_CHAT_WIDTH);
}

export function loadChatListMode(storage?: Pick<Storage, "getItem"> | null): ChatListMode {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return target?.getItem(CHAT_LIST_MODE_KEY) === "wide" ? "wide" : "popup";
  } catch {
    return "popup";
  }
}

type Dock = { mode: ChatListMode; docked: boolean; slot: HTMLElement | null };
let dock: Dock | null = null;
const listeners = new Set<() => void>();
const current = (): Dock => (dock ??= { mode: loadChatListMode(), docked: false, slot: null });
const set = (patch: Partial<Dock>) => { dock = { ...current(), ...patch }; listeners.forEach((listener) => listener()); };

export function chooseChatListMode(mode: ChatListMode): void {
  try {
    globalThis.localStorage?.setItem(CHAT_LIST_MODE_KEY, mode);
  } catch {
    // a blocked store keeps the choice for this session
  }
  set({ mode });
}
export const setChatListDocked = (docked: boolean) => { if (current().docked !== docked) set({ docked }); };
export const setChatListSlot = (slot: HTMLElement | null) => { if (current().slot !== slot) set({ slot }); };

export function useChatListDock(): Dock {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, current, current);
}

/** The place the docked column draws: a flex child of the shell row, after the chat pane. */
export function ChatListDockSlot() {
  return <div data-chat-list-dock="" style={{ display: "contents" }} ref={setChatListSlot} />;
}
