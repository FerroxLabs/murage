import { useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import { pickerConnectionsToRefresh } from "@/lib/provider-model-picker";
import { t } from "@/lib/i18n";
import type { PublicProviderConnection } from "../../shared/provider-connections";

/** One open of the menu reads two sources: the provider connections (the
 * catalog the rows are built from) and the engine fleet (the store's
 * refreshInstances, GET /api/instances, which rejects when the probe fails —
 * FOLLOW4). They used to share one Promise.all in one try/catch, so a failed
 * fleet probe threw away a catalog that had already answered and replaced the
 * menu with the probe's raw error, though the connections were there to list.
 * Each source now fails on its own: the catalog draws whenever it answered, a
 * catalog failure is the alert, and a fleet failure is a secondary line under
 * it — the engines shown are the last known ones (FOLLOW6, FOLLOW4 verifier). */
export interface ModelPickerRefreshSources{connections:()=>Promise<{connections?:PublicProviderConnection[]}>;fleet:()=>Promise<void>;force:boolean}
export interface ModelPickerRefreshOutcome{/** Undefined when the catalog did not answer: the drawn list stays. */connections?:PublicProviderConnection[];error:string;fleetError:string}
export async function refreshModelPickerCatalog({connections,fleet,force}:ModelPickerRefreshSources):Promise<ModelPickerRefreshOutcome>{
  const[catalog,probe]=await Promise.allSettled([connections(),fleet()]);
  const fleetError=probe.status==="rejected"?t("modelPicker.fleetRefreshError"):"";
  if(catalog.status==="rejected")return{error:catalog.reason instanceof Error?catalog.reason.message:t("modelPicker.catalogUnavailable"),fleetError};
  const list=catalog.value.connections??[];
  return{connections:list,error:list.some(connection=>connection.enabled&&(force||connection.preset==="flux")&&connection.catalog.error)?t("modelPicker.partialRefresh"):"",fleetError};
}

async function readConnections(force: boolean) {
  // A normal Cloud read also checks Flux. A hand check already does that in the POST below.
  const path = force ? "/api/provider-connections?cached=1" : "/api/provider-connections";
  const snapshot = await api(path);
  const enabled = pickerConnectionsToRefresh(snapshot.connections ?? [], force);
  if (!enabled.length) return snapshot;
  for (let offset = 0; offset < enabled.length; offset += 4) {
    await Promise.all(enabled.slice(offset, offset + 4).map(connection =>
      api(`/api/provider-connections/${encodeURIComponent(connection.id)}/refresh`, { method: "POST" })));
  }
  return api(path);
}

export function useModelCatalog() {
  const { refreshInstances } = useStore();
  const pending = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<ModelPickerRefreshOutcome>({ error: "", fleetError: "" });
  const refresh = async (force = false) => {
    if (pending.current) return;
    pending.current = true;
    setRefreshing(true);
    try {
      const outcome = await refreshModelPickerCatalog({
        connections: () => readConnections(force),
        fleet: () => force ? refreshInstances() : refreshInstances("opened"),
        force,
      });
      setResult(previous => ({ ...previous, ...outcome }));
      if (force && outcome.connections) window.dispatchEvent(new CustomEvent("murage:model-catalog-checked", { detail: outcome.connections }));
    } finally {
      pending.current = false;
      setRefreshing(false);
    }
  };
  return { connections: [], ...result, refreshing, refresh };
}
