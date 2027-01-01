// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from "@/lib/i18n";
import { useSettingsMode } from "@/lib/settings-mode";
import { api, useStore } from "@/state/store";
import { WARNING_THRESHOLDS, type LimitWarningPreferences } from "../../shared/limit-warnings";
import { ActionLine } from "./ui/Button";
import { Select } from "./ui/Field";
import { FormRow } from "./ui/FormRow";
import { Switch } from "./ui/Switch";
import { useSaved } from "./ui/use-saved";

export function LimitWarningSettings() {
  const { state } = useStore();
  const saved = state.config?.spend?.warnings;
  const advanced = useSettingsMode() === "advanced";
  const save = async (patch: Partial<LimitWarningPreferences>) => {
    const confirmed: LimitWarningPreferences = await api("/api/spend/warnings", { method: "PUT", body: JSON.stringify(patch) });
    if ((patch.enabled !== undefined && confirmed.enabled !== patch.enabled) ||
        (patch.thresholds !== undefined && confirmed.thresholds !== patch.thresholds)) throw new Error(t("memoryPage.didNotWork"));
  };
  const enabled = useSaved(saved?.enabled ?? true, value => save({ enabled: value }));
  const thresholds = useSaved(saved?.thresholds ?? "standard", value => save({ thresholds: value }));
  if (!saved) return null;
  const busy = enabled.action.phase === "pending" || thresholds.action.phase === "pending";
  return <>
    <FormRow label={t("ux.l2c.warnings.enabled")} help={t("ux.l2c.warnings.help")}>
      <Switch aria-label={t("ux.l2c.warnings.enabled")} checked={enabled.value} onChange={enabled.change} busy={busy} />
    </FormRow>
    <ActionLine action={enabled.action} />
    {advanced && enabled.value && <>
      <FormRow label={t("ux.l2c.warnings.warnAt")} help={t("ux.l2c.warnings.warnAtHelp")}>
        <Select label={t("ux.l2c.warnings.warnAt")} value={thresholds.value} aria-disabled={busy || undefined}
          onChange={event => {
            const value = event.currentTarget.value as LimitWarningPreferences["thresholds"];
            if (!busy && Object.hasOwn(WARNING_THRESHOLDS, value)) thresholds.change(value);
          }}>
          {Object.keys(WARNING_THRESHOLDS).map(key =>
            <option key={key} value={key}>{t(`ux.l2c.warnings.${key}` as "ux.l2c.warnings.standard" | "ux.l2c.warnings.earlier" | "ux.l2c.warnings.reached")}</option>)}
        </Select>
      </FormRow>
      <ActionLine action={thresholds.action} />
    </>}
  </>;
}
