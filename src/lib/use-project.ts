// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api } from "@/state/store";
import { createProjectClient, type ProjectRead } from "./project-client";
import { projectEvents } from "./project-events";

export const projectClient = createProjectClient(api);
interface Entry { value: ProjectRead | null; listeners: Set<() => void>; loading: boolean; again: boolean; loaded: boolean; read?: Promise<boolean>; stop?: () => void }
const entries = new Map<string, Entry>();
function entry(id: string): Entry {
  let held = entries.get(id);
  if (!held) { held = { value: null, listeners: new Set(), loading: false, again: false, loaded: false }; entries.set(id, held); }
  return held;
}
// True once a read has landed with the project (a caller joining a read in flight waits for it), so a "changed, so it was
// reloaded" line is said only after the reload (SWEEP-1210 SE28 class).
export function refreshProject(id: string): Promise<boolean> {
  const held = entry(id);
  if (held.loading) { held.again = true; return held.read!; }
  held.loading = true;
  held.read = (async () => {
    do {
      held.again = false;
      const result = await projectClient.project(id);
      held.value = result.ok && result.data?.settings && result.data?.strip ? result.data : null;
      held.loaded = true;
      for (const listener of held.listeners) listener();
    } while (held.again && held.listeners.size);
    held.loading = false;
    return held.value !== null;
  })();
  return held.read;
}
function watchProject(id: string, listener: () => void): () => void {
  const held = entry(id); held.listeners.add(listener);
  held.stop ??= projectEvents.subscribe(id, (change) => { if (change.strip || change.replayGap) void refreshProject(id); });
  return () => {
    held.listeners.delete(listener);
    if (!held.listeners.size) { held.stop?.(); held.stop = undefined; }
  };
}
export function useProject(id: string, enabled: boolean): ProjectRead | null {
  const value = useSyncExternalStore(
    useCallback((listener: () => void) => enabled ? watchProject(id, listener) : () => {}, [id, enabled]),
    () => enabled ? entry(id).value : null,
    () => null,
  );
  useEffect(() => {
    if (enabled && !entry(id).loaded) void refreshProject(id);
  }, [enabled, id]);
  return value;
}
/** What waits on the person in each of these projects, from the read its own row uses: for projects whose row is not drawn. */
export function useProjectNeeds(ids: readonly string[]): (id: string) => number {
  const key = ids.join("\n");
  const list = useCallback(() => key ? key.split("\n") : [], [key]);
  useSyncExternalStore(
    useCallback((listener: () => void) => { const stops = list().map((id) => watchProject(id, listener)); return () => stops.forEach((stop) => stop()); }, [list]),
    () => list().map((id) => entry(id).value?.strip.needsYou ?? 0).join(),
    () => "",
  );
  useEffect(() => { for (const id of list()) if (!entry(id).loaded) void refreshProject(id); }, [list]);
  return (id) => ids.includes(id) ? entry(id).value?.strip.needsYou ?? 0 : 0;
}
