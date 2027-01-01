// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useSyncExternalStore } from "react";
import { api, useStoreSelector } from "@/state/store";

const KEY = "murage.settings.chrome";
const listeners = new Set<() => void>();
type ChromeOffer = "new" | "dismissed" | "added";
let session: ChromeOffer = "new";

function savedOffer(): ChromeOffer {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "dismissed" || saved === "added") return saved;
  } catch { /* use the choice for this window */ }
  return session;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}

export function useChromeOffer() {
  const choice = useSyncExternalStore(subscribe, savedOffer, () => "new" as ChromeOffer);
  const previouslyConnected = useStoreSelector(state => state.bots.some(bot => Boolean(bot.browserExtensionProfileId)));
  useEffect(() => { if (previouslyConnected) rememberChromeOffer("added"); }, [previouslyConnected]);
  return previouslyConnected ? "added" : choice;
}

export function rememberChromeOffer(choice: Exclude<ChromeOffer, "new">) {
  if (savedOffer() === "added") return;
  session = choice;
  try { localStorage.setItem(KEY, choice); } catch { /* keep the choice for this window */ }
  for (const listener of listeners) listener();
}

export type ChromeSettingsStatus = {
  connected: boolean;
  browsedAt?: number;
  storeUrl: string | null;
  extensionBuild: "release" | "development" | "none";
};

export async function readChromeSettings(botId?: string): Promise<ChromeSettingsStatus> {
  const query = botId ? `?bot=${encodeURIComponent(botId)}` : "";
  const status: ChromeSettingsStatus = await api("/api/browser-extension/setup" + query);
  if (status.connected) rememberChromeOffer("added");
  return status;
}
