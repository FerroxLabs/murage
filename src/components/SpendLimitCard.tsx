// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings, Usage: Flux's monthly figure and the monthly limit (UX-L2C,
// 1.0.19). The field is pre-filled with the suggested $1,000 and nothing is
// applied until the owner presses Save. PAUSE100 stops new Flux work at the
// account limit; a missing account capability retains the heads-up behavior.
import { FluxMark } from "./ProviderIcons";
import { useFrameDraft } from "@/lib/settings-drafts";
import { SpendPauseCard } from "./SpendPauseCard";
import { useEffect, useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import { LimitWarningSettings } from "./LimitWarningSettings";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { useAction } from "@/lib/use-action";
import { ActionButton } from "./ActionButton";
import { SettingsCard } from "./ui/SettingsCard";
import { FormRow } from "./ui/FormRow";
import { Field } from "./ui/Field";
import { monthLine, useMonthReading } from "./today/MonthCard";
import { asOfLine } from "./today/MonthCardView";
import { formatDollars, parseLimitInput, SUGGESTED_MONTHLY_LIMIT_USD } from "@/lib/spend-meter";

export function SpendLimitCard() {
  const month = useMonthReading();
  return <SpendLimitEditor month={month} />;
}

export function SpendLimitEditor({ month, usageLine }: { month: ReturnType<typeof useMonthReading>; usageLine?: string }) {
  const { show, total, state: reading, pause, refresh, noticeMonth } = month;
  const [text, setText] = useState(() => String(reading.limitUsd ?? SUGGESTED_MONTHLY_LIMIT_USD));
  // A limit saved elsewhere (another window) shows here when it lands.
  useEffect(() => { if (reading.limitUsd !== null) setText(String(reading.limitUsd)); }, [reading.limitUsd]);
  const parsed = parseLimitInput(text);
  useFrameDraft(show && text !== String(reading.limitUsd ?? SUGGESTED_MONTHLY_LIMIT_USD));
  const limitInput = useRef<HTMLInputElement>(null);

  const save = useAction(
    async () => {
      if (parsed === undefined) throw new Error(t("ux.l2c.usage.invalid"));
      await api("/api/spend/limit", { method: "PUT", body: JSON.stringify({ monthlyLimitUsd: parsed }) });
      refresh();
    },
    { idle: t("ux.l2c.usage.save"), pending: t("ux.l2c.usage.saving"), success: t("ux.l2c.usage.saved"), failure: t("ux.l2c.usage.saveFailed") },
  );
  const remove = useAction(
    async () => {
      await api("/api/spend/limit", { method: "PUT", body: JSON.stringify({ monthlyLimitUsd: null }) });
      refresh();
      setText(String(SUGGESTED_MONTHLY_LIMIT_USD));
    },
    { idle: t("ux.l2c.usage.remove"), pending: t("ux.l2c.usage.saving"), success: t("ux.l2c.usage.saved"), failure: t("ux.l2c.usage.saveFailed") },
  );

  const warnings = useStore().state.config?.spend?.warnings;
  if (!show) return warnings ? <SettingsCard title={t("ux.l2c.warnings.title")}><LimitWarningSettings /></SettingsCard> : null;
  return (
    <SettingsCard title={usageLine !== undefined ? sw("settings.usagePage.fluxLimit") : t(pause?.capability === "on" ? "ux.l2c.usage.field" : "ux.l2c.usage.title")} help={t("ux.l2c.usage.subtitle")}>
      <div className="flex flex-col gap-3 text-[13px]">
        <SpendPauseCard noticeMonth={noticeMonth} status={pause} onOpenUsage={() => limitInput.current?.focus()} onRefresh={refresh} />
        <div className="text-[15px] font-medium tabular-nums text-ink" data-testid="spend-month"><FluxMark className="me-1 inline-block align-middle" />{usageLine ?? monthLine(total, { ...reading, limitUsd: null, percent: null }, pause?.capability === "on")}</div>
        {total.state === "ok" && <div className="text-ink-secondary">{asOfLine(total)}</div>}
        <div className="leading-relaxed text-ink-secondary">
          {reading.limitUsd !== null
            ? t(pause?.capability === "on" ? "ux.l2c.pause.limitSetting" : "ux.l2c.warnings.legacy", { limit: formatDollars(reading.limitUsd) })
            : t("ux.l2c.usage.noLimit", { suggested: formatDollars(SUGGESTED_MONTHLY_LIMIT_USD) })}
        </div>
        <FormRow label={t("ux.l2c.usage.field")} htmlFor="monthly-limit" inline>
          <Field id="monthly-limit" label={t("ux.l2c.usage.field")} ref={limitInput} className="w-[120px]"
            type="text" inputMode="decimal" data-setting-control="spend-limit-heading" aria-invalid={parsed === undefined}
            value={text} onChange={event => setText(event.target.value)} />
          <ActionButton action={save} className="lk-btn" data-kind={usageLine === undefined ? undefined : pause?.held.length ? "quiet" : "primary"} blocked={parsed === undefined}>{t("ux.l2c.usage.save")}</ActionButton>
          {reading.limitUsd !== null && <ActionButton action={remove} className="lk-btn" data-kind="quiet">{t("ux.l2c.usage.remove")}</ActionButton>}
        </FormRow>
        {parsed === undefined && <div role="alert" className="text-danger">{t("ux.l2c.usage.invalid")}</div>}
        <details><summary className="lk-meta min-h-11 cursor-pointer py-2">{t("ux.face-g6c.limit")}</summary><div className="leading-relaxed text-ink-secondary">{t("ux.l2c.usage.fluxOnly")} {pause?.capability !== "on" && t("ux.l2c.month.chatOnly")}</div>
        {pause?.capability === "on" && <div className="mt-1 text-ink-secondary"><p>{t("ux.l2c.pause.promise")}</p><p className="mt-1">{t("ux.l2c.pause.promiseOff")}</p></div>}
        </details>
        {warnings && <LimitWarningSettings />}
      </div>
    </SettingsCard>
  );
}
