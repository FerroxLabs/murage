import { useSyncExternalStore } from "react";

export type ComputerPanelView = "computer" | "android" | "browser";

const STORAGE_PREFIX = "murage-computer-panel-view";

function storageKey(botId: string): string {
  return `${STORAGE_PREFIX}:${botId}`;
}

export function readComputerPanelView(
  botId: string,
  storage?: Pick<Storage, "getItem">,
): ComputerPanelView {
  try {
    const value = (storage ?? localStorage).getItem(storageKey(botId));
    if (value === "android" || value === "browser") return value;
  } catch {
    // Storage can be unavailable in hardened or private renderer sessions.
  }
  return "computer";
}

/** Storage only: what is on screen follows `selectComputerPanelView`, the one way to choose. */
export function writeComputerPanelView(
  botId: string,
  view: ComputerPanelView,
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    (storage ?? localStorage).setItem(storageKey(botId), view);
  } catch {
    // The in-memory React state still preserves the choice for this mount.
  }
}

// The bar's Browser and Computer buttons and the panel's own tabs are one choice. Kept in memory too, for a session
// without storage.
const chosen = new Map<string, ComputerPanelView>();
const listeners = new Set<() => void>();

export function selectComputerPanelView(botId: string, view: ComputerPanelView): void {
  chosen.set(botId, view);
  writeComputerPanelView(botId, view);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useComputerPanelView(botId: string): ComputerPanelView {
  const read = () => chosen.get(botId) ?? readComputerPanelView(botId);
  return useSyncExternalStore(subscribe, read, () => "computer");
}
