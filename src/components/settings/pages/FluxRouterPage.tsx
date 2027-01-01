// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { AtSign, Brain, ChevronRight, Gauge, Globe, Image, Megaphone, Mic, Monitor, Phone, Plug, Receipt, Route } from "lucide-react";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { settingsPageLabel } from "@/lib/settings-sections";
import { useStore } from "@/state/store";
import { ModelsSettings } from "../../ModelsSettings";
import { PartSlot, PartsHost } from "../../SettingsPrimitives";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { useMonthShow } from "../../today/MonthCard";
import { fluxWords } from "../FluxCard";
import { PageCards } from "../PageCards";
import { RowMark, SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";
import ModelsPage, { modelsLive } from "./ModelsPage";

function FluxBenefits() {
  const { dispatch } = useStore();
  const showLimit = useMonthShow();
  const words = fluxWords();
  const rows = [
    [Route, words.modelsOn, words.modelsDetail, "whoPays"],
    [Plug, words.appsOn, words.appsDetail, "connections"],
    [Image, words.picturesOn, words.picturesDetail, "tools", "image-settings-heading"],
    [Mic, words.dictation, undefined, "tools", "voice-settings-heading"],
    [Megaphone, words.speech, undefined, "tools", "voice-settings-heading"],
    [Globe, words.web, undefined, "tools", "search-settings-heading"],
    [Receipt, words.bill, undefined, "usage"],
    [Gauge, words.limit, undefined, "usage", "spend-limit-heading"],
  ] as const;
  return <>
    <SetGroup title={words.whatItDoes}>
      {rows.map(([Icon, title, text, section, anchor]) => <SetRow key={title}
        mark={<span className="shrink-0 [&>span]:bg-accent-soft"><RowMark><Icon className="size-4 text-accent-text" /></RowMark></span>} title={title} text={text}
        actions={(anchor !== "spend-limit-heading" || showLimit) && <Button after={ChevronRight} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section, anchor })}>
          {settingsPageLabel(section)}
        </Button>} />)}
    </SetGroup>
    <SetGroup title={words.soon}>
      {([[Brain, words.memory], [AtSign, words.email], [Phone, words.voice], [Monitor, words.computer]] as const).map(([icon, title]) =>
        <SetRow key={title} icon={icon} title={title} value={<Badge>{words.soon}</Badge>} />)}
    </SetGroup>
  </>;
}

export default function FluxRouterPage(props: SettingsPageProps) {
  if (!newSettingsPages(props.desktop) || props.cloud) return <ModelsPage {...props} />;
  const { mode } = props;
  return deviceGate(modelsLive(props), "flux-router-heading", () => <PartsHost>
    <ModelsSettings split fluxBenefits={<FluxBenefits />} />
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
