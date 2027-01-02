// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext } from "react";
import { t } from "@/lib/i18n";
import type { AppState } from "@/state/store";
import { setSettingsMode, type SettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { Switch } from "../SettingsPrimitives";

export const RevealedSetting = createContext<{ id?: string; state?: AppState }>({});

export function AdvancedModeCard({ mode }: { mode: SettingsMode }) {
  return (
    <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
      <span className="settings-advanced-long">{sw("settings.view.advanced")}</span>
      <span className="settings-advanced-short" aria-hidden="true">{t("settings.l1.advancedPath")}</span>
      <Switch id="advanced-mode-heading" data-setting-control="advanced-mode-heading" checked={mode === "advanced"}
        aria-label={sw("settings.view.advanced")}
        className="settings-switch ring-1 ring-hairline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        onClick={() => setSettingsMode(mode === "advanced" ? "simple" : "advanced")} />
    </label>
  );
}
