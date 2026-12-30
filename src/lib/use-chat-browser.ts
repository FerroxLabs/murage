// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The live browser state of one chat (shared/browser-chat-state.ts), read for the chat's card and for the Browser tab.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { isPhoneClient } from "@/lib/phone-client";
import { isCloudHome } from "@/lib/cloud-workspace";
import { browserModeOf, chatBrowserState, type BrowserBotFacts, type BrowserExtensionFacts, type ChatBrowserState } from "../../shared/browser-chat-state";

/** How long an opened Chrome gets to answer before the way on is choosing or installing instead of Open Chrome. */
export const CHROME_ANSWERS_MS = 15_000;
/** After this the press is forgotten: a Chrome that is closed again is opened again. */
const PRESS_COUNTS_MS = 5 * 60_000;
// Open Chrome was pressed for this bot; kept for this window only, so the card and the Browser tab know the same.
const openedAt = new Map<string, number>();

// The card, the tab and each bot's cards in a room ask for the same bot at the same moments: one answer serves them all for a round.
const asked = new Map<string, { at: number; answer: Promise<unknown> }>();
const ask = (path: string, fresh: boolean): Promise<unknown> => {
  const last = asked.get(path);
  if (!fresh && last && Date.now() - last.at < 2000) return last.answer;
  const answer = api(path); asked.set(path, { at: Date.now(), answer });
  return answer;
};

export interface ChatBrowser { state: ChatBrowserState; status: BrowserExtensionFacts | "failed" | null; /** The owner has taken control of the page of My Chrome (direct). */ held: boolean; refresh: () => void; openChrome: () => Promise<void> }
type HookBot = BrowserBotFacts & { id: string };

/** `watch` off: nothing is read (a card that is history, a chat with no bot). */
export function useChatBrowser(bot: HookBot | undefined, threadId: string, watch = true): ChatBrowser {
  const id = bot?.id, mode = bot ? browserModeOf(bot) : "builtin";
  // A choice that waits may wait for a paused step in Chrome, whatever the mode is now.
  const extension = mode === "chrome-extension" || !!bot?.pendingBrowserChoice, direct = mode === "chrome-direct";
  const [status, setStatus] = useState<{ id?: string; value: BrowserExtensionFacts | "failed" | null }>({ value: null });
  const [readiness, setReadiness] = useState<{ id?: string; value: string | null; asked?: boolean; held?: boolean }>({ value: null });
  const read = useRef<() => void>(() => {});
  useEffect(() => {
    if (!id || !watch || !(extension || direct)) return;
    let alive = true, turn = 0, timer: ReturnType<typeof setTimeout>;
    const base = `/api/bots/${encodeURIComponent(id)}`;
    const load = async (fresh = false) => {
      clearTimeout(timer);
      const mine = ++turn, current = () => alive && mine === turn;
      if (!document.hidden) await Promise.all([
        extension && ask(`${base}/browser-extension`, fresh).then(value => { if (current()) setStatus({ id, value: Array.isArray((value as BrowserExtensionFacts | null)?.profiles) ? value as BrowserExtensionFacts : "failed" }); }, () => { if (current()) setStatus({ id, value: "failed" }); }),
        direct && ask(`${base}/browser-choice/open-chrome`, fresh).then(value => { if (current()) setReadiness({ id, value: String((value as { readiness?: string })?.readiness ?? ""), asked: (value as { asked?: boolean })?.asked === true, held: (value as { held?: boolean })?.held === true }); }, () => { if (current()) setReadiness({ id, value: null }); }),
      ]);
      if (current()) timer = setTimeout(() => void load(), isPhoneClient() ? 10_000 : 2500);
    };
    read.current = () => void load(true);
    void load(true);
    return () => { alive = false; clearTimeout(timer); read.current = () => {}; };
  }, [id, watch, extension, direct]);
  const facts = status.id === id ? status.value : null;
  const known = facts === "failed" ? null : facts;
  if (id && known?.profiles?.some(profile => profile.profileId === bot?.browserExtensionProfileId)) openedAt.delete(id);
  const at = id ? openedAt.get(id) : undefined;
  // A Cloud home cannot open a Chrome (its route refuses), so there the way on is choosing or setting up at once.
  const opened = isCloudHome() || at !== undefined && Date.now() - at >= CHROME_ANSWERS_MS && Date.now() - at < PRESS_COUNTS_MS;
  const state = bot ? chatBrowserState(bot, threadId, known, readiness.id === id ? readiness.value : null, opened, readiness.asked) : { kind: "unknown" as const };
  const refresh = useCallback(() => read.current(), []);
  const openChrome = useCallback(async () => {
    if (!id) return;
    await api(`/api/bots/${encodeURIComponent(id)}/browser-choice/open-chrome`, { method: "POST", body: "{}" });
    openedAt.set(id, Date.now()); read.current();
  }, [id]);
  return { state, status: facts, held: readiness.id === id && readiness.held === true, refresh, openChrome };
}
