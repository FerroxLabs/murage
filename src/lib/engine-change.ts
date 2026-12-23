import { useSyncExternalStore } from "react";

const pending = new Map<string, () => void>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useEngineChanging(id: string | undefined) {
  return useSyncExternalStore(subscribe, () => id !== undefined && pending.has(id), () => false);
}

export function claimEngineChange(id: string): (() => void) | undefined {
  if (pending.has(id)) return;
  const release = () => {
    if (pending.get(id) !== release) return;
    pending.delete(id);
    notify();
  };
  pending.set(id, release);
  notify();
  return release;
}
