import { matchesModel } from "../shared/model-selection.ts";
import type { ModelCatalog, ModelSelection } from "./contracts.ts";
import type { ScanReading } from "./harness/registry.ts";
import { isFluxModel } from "./flux-surface.ts";

// Sean's ruling, 2026-11-06: Option A, verified subscription logins lead at birth.
// MAIN-RULING r169(3), 2026-12-22: a Fuigo whose birth model is a FluxRouter model leads ahead of them (Store.birthSelection);
// a Fuigo on local or discovered models only still comes after this reading.
export const ENGINE_DEFAULT_PAID_ONLY = true;
const native = (option: ModelCatalog["options"][number]) => !isFluxModel(option.id) && option.custom !== true && option.provider === undefined;

export function nativeModel(models: ModelCatalog): string {
  const row = models.options.find(option => matchesModel(option, models.default) && native(option))
    ?? models.options.find(native);
  return row?.selectionId ?? row?.id ?? "";
}

export function birthCandidate(input: {
  reading: ScanReading | null;
  paidOnly: boolean;
  live: (instanceId: string) => { driverKind: string; enabled?: boolean; models: ModelCatalog } | null;
  source: ModelSelection | null;
}): { instanceId: string; model: string } | null {
  if (!input.reading) return null;
  for (const driver of ["claudeAgent", "codex"]) {
    for (const row of input.reading.rows) {
      if (row.driverKind !== driver || row.authenticated !== true || (input.paidOnly && row.billing !== "subscription")) continue;
      const live = input.live(row.instanceId);
      if (!live || live.enabled === false) continue;
      const fallback = nativeModel(live.models);
      if (!fallback) continue;
      const source = input.source;
      const copy = source?.instanceId === row.instanceId && !source.connectionId && source.model !== ""
        && live.models.options.some(option => matchesModel(option, source.model) && native(option));
      return { instanceId: row.instanceId, model: copy ? source!.model : fallback };
    }
  }
  return null;
}
