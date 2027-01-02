import type { ModelCatalog } from "./contracts.ts";

/** Metadata discovery only: never reload a provider, start a turn or change a selection. */
export const MODEL_CATALOG_REFRESH_MS = 6 * 60 * 60_000;
const POLL_MS = 60_000;
export function startModelCatalogRefresh(refresh: (signal: AbortSignal) => Promise<void>): () => Promise<void> {
  const controller = new AbortController();
  let pending: Promise<void> | undefined;
  const start = Date.now() + (process.env.MURAGE_CLOUD_ROLE === "home" ? Math.random() * 4 * POLL_MS : 0);
  const tick = () => {
    if (Date.now() < start) return;
    if (controller.signal.aborted || pending) return;
    pending = Promise.resolve().then(() => refresh(controller.signal)).catch(() => {
      // Services retain their last good rows and typed catalog errors.
    }).finally(() => { pending = undefined; });
  };
  const timer = setInterval(tick, POLL_MS); timer.unref?.();
  tick();
  return async () => { clearInterval(timer); controller.abort(); await pending; };
}

/** Initialization may repeat a known id with only a short label. Keep the richer row. */
export function addAdvertisedModels(catalog: ModelCatalog, rows: ModelCatalog["options"]): ModelCatalog {
  const known = new Set(catalog.options.map(row => row.id));
  const options = [...catalog.options];
  for (const row of rows) {
    if (known.has(row.id)) continue;
    known.add(row.id);
    options.push(row);
  }
  return { ...catalog, options };
}

/** A native list can be partial. Keep the existing choice and omitted names,
 * but never revive a removed local server or an unconfigured Flux route. */
export function mergeModelCatalog(previous: ModelCatalog, next: ModelCatalog): ModelCatalog {
  const ids = new Set(next.options.map(row => row.id));
  const options = [...next.options];
  for (const row of previous.options) {
    if (ids.has(row.id) || row.localServer || /^(?:flux::|flux\/)?flux-/.test(row.id)) continue;
    ids.add(row.id);
    options.push(row);
  }
  return { ...next, default: ids.has(previous.default) ? previous.default : next.default, options };
}
