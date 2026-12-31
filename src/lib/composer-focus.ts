// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PressedStart } from "@/state/send-delivery";
import { createContext, useSyncExternalStore, type RefObject } from "react";

/** A card in this chat can press its composer's Send and observe acknowledgement. */
export const ChatComposer = createContext<{
  /** `pressed`: the server sends it only on this way and account; `held` when it did not. */
  send: RefObject<((originalStamp?: string, pressed?: PressedStart, held?: () => void) => void) | null>;
  waitForNetwork: (waiting: boolean) => void;
  sent: RefObject<(() => void) | null>;
} | null>(null);

/** Composer.tsx listens for this and focuses the draft once it is on screen.
 *  `detail.botId` limits it to that bot's chat; `detail.slash` also opens the
 *  "/" menu on an empty draft. Its own module so a sender need not import the
 *  tray's hook (and the store) to send it. */
export const FOCUS_COMPOSER_EVENT = "murage:focus-composer";

/** 7A-DF D2: "Send again" on a steer the bot may not have read. Composer.tsx adds `detail.text` to that bot's draft: into an
 *  empty box it becomes the draft, after typed words it follows them on a new line (a draft is never replaced). Never sends. */
export const APPEND_COMPOSER_EVENT = "murage:append-composer";
export function appendToDraft(draft: string, text: string): string {
  return draft.trim() === "" ? text : `${draft}\n${text}`;
}

/** N12/N13: Dictate on the pill, a dock bot or the bubble asked for this bot's
 *  composer microphone. Like requestCall (lib/call.ts), the composer's own mic
 *  answers it once it can start, so a missing permission gets the same help a
 *  click would get. */
let dictationRequested: { botId: string; at: number } | null = null;
const dictationListeners = new Set<() => void>();
/** A request the mic could not answer at once (bot busy, draft typed, no access) lapses: it never opens the mic later. */
const DICTATION_REQUEST_MS = 5000;
export function requestDictation(botId: string): void {
  dictationRequested = { botId, at: Date.now() };
  for (const listener of dictationListeners) listener();
}
/** Claims the request for `botId`: true once while fresh, then false. */
export function takeDictationRequest(botId: string): boolean {
  if (dictationRequested?.botId !== botId) return false;
  const fresh = Date.now() - dictationRequested.at <= DICTATION_REQUEST_MS;
  dictationRequested = null;
  return fresh;
}
export function useDictationRequest(): string | null {
  return useSyncExternalStore(
    (listener) => { dictationListeners.add(listener); return () => { dictationListeners.delete(listener); }; },
    () => dictationRequested?.botId ?? null,
    () => dictationRequested?.botId ?? null,
  );
}
