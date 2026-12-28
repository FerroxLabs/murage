// SPDX-License-Identifier: AGPL-3.0-or-later
// Which Flux models the workspace key may call. A key on the Flux free plan (never paid) may call flux-fast and flux-auto only; any
// flux-pinned-* id answers 403 "key not allowed to access model" (the Flux router's model access refusal handler, FREE_KEY_MODELS). Murage
// asks for a pinned id in two places: memory learning (memory/extractor-connections.ts) and the browser action checker
// (browser-action-checker-connection.ts). Both ask here first. Memory sends the pin only on "yes", so a free key never sends it; the
// checker moves to the bot's own engine on "no" or a missing catalog when one can check (with no engine, it keeps its pinned ids
// and a refusal is remembered). A paid key with a catalog listing the pins keeps them.
import { createHash } from "node:crypto";

/** What a free-plan key may call (mirrors flux-router FREE_KEY_MODELS). */
export const FLUX_FREE_PLAN_MODELS: readonly string[] = Object.freeze(["flux-auto", "flux-fast"]);
/** How long a key Flux refused a model for is not asked for that model again. A key that pays meanwhile gets it back after this. */
export const FLUX_MODEL_REFUSAL_MS = 6 * 60 * 60_000;

/** The model ids the key's own Flux catalog lists, or null when no catalog for this key has been fetched. Flux's /v1/models lists
 *  a key's allowlist, so a free key's catalog holds flux-fast and flux-auto and no flux-pinned-* id. Wired in index.ts. */
type CatalogReader = (key: string) => readonly string[] | null;
let readCatalog: CatalogReader = () => null;
export function setFluxKeyCatalog(reader: CatalogReader | null): void { readCatalog = reader ?? (() => null); }
/** Fetches the key's Flux catalog again (wired in index.ts). Used once before a plan line: right after an upgrade the fetched catalog
 *  is still the free plan's until its next refresh. */
type CatalogRefresher = (key: string) => Promise<unknown>;
let refreshCatalog: CatalogRefresher = async () => {};
export function setFluxKeyCatalogRefresh(refresher: CatalogRefresher | null): void { refreshCatalog = refresher ?? (async () => {}); }
/** The longest a turn waits for that one refresh. */
export const FLUX_CATALOG_REFRESH_WAIT_MS = 5_000;

const REFUSAL_MEMORY = 256;
const refused = new Map<string, number>();
let clock = () => Date.now();
const fingerprint = (key: string, model: string) => createHash("sha256").update(key).update("\0").update(model).digest("hex");
export function resetFluxKeyModelsForTests(now: (() => number) | null = null): void { refused.clear(); readCatalog = () => null; refreshCatalog = async () => {}; clock = now ?? (() => Date.now()); }

/** Flux refused this key the model (a 403 model refusal). Kept per key and model, never the key itself. */
export function noteFluxModelRefused(key: string, model: string): void {
  const id = fingerprint(key, model);
  refused.delete(id);
  if (refused.size >= REFUSAL_MEMORY) refused.delete(refused.keys().next().value!);
  refused.set(id, clock() + FLUX_MODEL_REFUSAL_MS);
}

/** "yes": the key's catalog lists the model and Flux has not refused it lately. "no": a fetched catalog leaves it out, or Flux
 *  refused it lately. "unknown": no catalog yet. Free-plan models are always "yes". */
export function fluxKeyMayCall(key: string, model: string): "yes" | "no" | "unknown" {
  if (FLUX_FREE_PLAN_MODELS.includes(model)) return "yes";
  const until = refused.get(fingerprint(key, model));
  if (until !== undefined && until > clock()) return "no";
  let ids: readonly string[] | null;
  try { ids = readCatalog(key); } catch { ids = null; }
  if (!ids || ids.length === 0) return "unknown";
  return ids.includes(model) ? "yes" : "no";
}

/** The key's list holds other pins but not this one, and Flux has not refused it lately: Flux may have ended it, or the key's allowlist
 *  leaves it out. Only Flux's own answer tells the two apart. A free key's list holds no pin, so it never counts. */
export function fluxPinLeftOut(key: string, model: string): boolean {
  const until = refused.get(fingerprint(key, model));
  if (until !== undefined && until > clock()) return false;
  let ids: readonly string[] | null;
  try { ids = readCatalog(key); } catch { ids = null; }
  return Boolean(ids?.some(id => id.startsWith("flux-pinned-")) && !ids.includes(model));
}

/** fluxKeyMayCall after asking for the key's catalog once more, waiting at most FLUX_CATALOG_REFRESH_WAIT_MS. A failed or slow refresh
 *  leaves the record as it was. */
export async function fluxKeyMayCallFresh(key: string, model: string): Promise<"yes" | "no" | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([refreshCatalog(key), new Promise(resolve => { timer = setTimeout(resolve, FLUX_CATALOG_REFRESH_WAIT_MS); })]);
  } catch { /* offline or refused: the record stands */ } finally { clearTimeout(timer); }
  return fluxKeyMayCall(key, model);
}
