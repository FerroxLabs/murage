// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { ModelsSettings } from "../../ModelsSettings";
import { PartSlot, PartsHost } from "../../SettingsPrimitives";
import { PageCards } from "../PageCards";
import { deviceGate } from "./page-kit";
import ModelsPage, { modelsLive } from "./ModelsPage";

export default function FluxRouterPage(props: SettingsPageProps) {
  if (!newSettingsPages(props.desktop) || props.cloud) return <ModelsPage {...props} />;
  const { mode } = props;
  return deviceGate(modelsLive(props), "flux-router-heading", () => <PartsHost>
    <ModelsSettings split />
    <PageCards mode={mode} cards={[
      { id: "models.flux", anchor: "flux-router-heading", simple: true, render: () => (
        <div tabIndex={-1} data-setting-control="flux-router-heading" className="space-y-4">
          <PartSlot id="models.flux" />
          <PartSlot id="models.said" />
        </div>
      ) },
    ]} />
  </PartsHost>);
}
