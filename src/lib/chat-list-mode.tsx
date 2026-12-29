// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H45 item 7 (CHATS-FINDABILITY-DESIGN 2.2-2.4): the chat list's Wide (docked) mode. The MODE is kept per device in
// localStorage; whether the column is open is this session's state, above every picker, so it follows the owner from
// bot to bot and into a channel. The column lives in the slot App draws beside the chat pane.
import { useSyncExternalStore } from "react";

export const CHAT_LIST_MODE_KEY = "murage.chatListMode";
export const WIDE_COLUMN_PX = 300;
export type ChatListMode = "popup" | "wide";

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

/** The place the docked column draws: a flex child of the shell row, before the chat pane. */
export function ChatListDockSlot() {
  return <div data-chat-list-dock="" style={{ display: "contents" }} ref={setChatListSlot} />;
}
