// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109. Resolve only entries from trusted lists. The snapshot uses normalized keys,
// but driver options and router pins are exact. No label is built from the lookup text.
import { FLUX_RETIRED_MODELS } from "./flux-models.ts";
import { FLUX_PINNED_LABELS, FLUX_TIER_LABELS, bareModelId, resolveModelLabel } from "./model-label.ts";

export const CUSTOM_MODEL_LABEL = "Custom model";

type Shipped = { pins: string[]; drivers: Record<string, Record<string, string>> };
type Entry = { id: string; label: string };
const aliases = [...Object.keys(FLUX_TIER_LABELS), "opus", "sonnet", "haiku"];
const known = new Map(aliases.map(id => [id, id]));
const shipped = new Map<string, Entry>();
let drivers: Shipped["drivers"] | undefined;
let revision = 0;
const listeners = new Set<() => void>();

export function setKnownModelIds(ids: readonly string[], lists: Shipped): void {
  known.clear();
  for (const id of [...ids, ...aliases]) known.set(id, id);
  drivers = lists.drivers;
  shipped.clear();
  for (const options of Object.values(drivers)) {
    for (const [id, label] of Object.entries(options)) {
      if (!shipped.has(id)) shipped.set(id, { id, label: aliases.includes(id) ? resolveModelLabel(id) : label });
    }
  }
  // A retired pin is off the shipped list, but a bot saved on one still shows its name.
  for (const id of [...lists.pins, ...FLUX_RETIRED_MODELS]) {
    const model = id.slice("flux-pinned-".length);
    shipped.set(id, { id, label: FLUX_PINNED_LABELS.get(id) ?? resolveModelLabel(model) });
  }
  revision += 1;
  for (const listener of listeners) listener();
}

let loading: Promise<void> | null = null;
/** Bring the bundled list in (a chunk of its own in the renderer). Idempotent; never rejects, and a failed load is retried next call. */
export function loadKnownModels(): Promise<void> {
  if (drivers) return Promise.resolve();
  loading ??= import("./catalog-model-data.ts").then(
    ({ knownModels, shippedModels }) => setKnownModelIds(knownModels.ids, shippedModels),
    () => { loading = null; },
  );
  return loading;
}

/** For `useSyncExternalStore`: notify when the list arrives. */
export function subscribeKnownModels(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const knownModelsRevision = (): number => revision;

function entryFor(id: unknown): Entry | undefined {
  if (typeof id !== "string" || !id.trim()) return;
  const exact = shipped.get(id) ?? shipped.get(id.replace(/^flux(?:::|\/)(?=flux-)/, ""));
  if (exact) return exact;
  const key = known.get(bareModelId(id.trim()).toLowerCase());
  if (key) return { id: key, label: resolveModelLabel(key) };
}

export function catalogModelId(id: unknown): string | undefined {
  return entryFor(id)?.id;
}

export function catalogModelLabel(id: unknown, driver?: string): string {
  const entry = entryFor(id);
  if (!entry) return CUSTOM_MODEL_LABEL;
  // Some engines share an id (e.g. agent-default) and give it different names.
  const options = driver && drivers && Object.hasOwn(drivers, driver) ? drivers[driver] : undefined;
  return options && Object.hasOwn(options, entry.id) ? options[entry.id]! : entry.label;
}
