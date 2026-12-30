import { RefreshCw } from "lucide-react";
import { t } from "@/lib/i18n";
import { planAgo } from "@/lib/plan-usage-view";
import { useStore } from "@/state/store";
import { useModelCatalog } from "./use-model-catalog";

export function CatalogAge({ refreshing }: { refreshing: boolean }) {
  const { state } = useStore();
  const checkedAt = Math.max(0, ...state.instances.map(instance => instance.models?.checkedAt ?? 0));
  const age = Date.now() - checkedAt;
  return <span role="status" className="text-xs text-ink-secondary">{refreshing ? t("common.checking") : checkedAt ? t("modelPicker.checked", { ago: age < 60000 ? t("memoryPanel.justNow") : planAgo(age) }) : t("modelPicker.unchecked")}</span>;
}

export function ModelCatalogCheck({ refreshing, refresh }: { refreshing: boolean; refresh: (force: boolean) => Promise<void> }) {
  return <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
    <button type="button" aria-label={t("modelPicker.checkNew")} aria-disabled={refreshing||undefined} onClick={() => void refresh(true)}
      className="inline-flex items-center gap-1.5 rounded py-1.5 text-accent hover:underline">
      <RefreshCw size={14} aria-hidden="true" className={refreshing ? "animate-spin" : ""} />{t("modelPicker.checkNew")}
    </button>
    <CatalogAge refreshing={refreshing} />
  </div>;
}

export function SettingsModelCheck() {
  const { refreshing, refresh, error, fleetError } = useModelCatalog();
  return <div>
    <ModelCatalogCheck refreshing={refreshing} refresh={refresh} />
    {(error || fleetError) && <p role="alert" className="text-xs text-warning">{error} {fleetError}</p>}
  </div>;
}
