// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { BrowserChoice } from "../../BrowserChoice";
import { BrowserExtensionPanel } from "../../BrowserExtensionPanel";
import { BrowserExternalClients } from "../../BrowserExternalClients";
import { BrowserGrantSwitches } from "../../BrowserGrantSwitches";
import { ConnectChromeSteps } from "../../ConnectChromeSteps";
import { BrowserProfilesRow, WorkspaceFeatureRow } from "../../SettingsModal";
import { Card } from "../../SettingsPrimitives";
import { PageCards } from "../PageCards";
import { ChromeSettingsCard } from "./ChromeSettingsCard";
import { deviceGate } from "./page-kit";

function BotBrowsers() {
  const { state } = useStore();
  const bots = state.bots.filter(bot => !bot.hidden);
  const [picked, setPicked] = useState("");
  const bot = bots.find(candidate => candidate.id === picked) ?? bots[0];
  return <Card title={sw("settings.chrome.botTitle")}>
    {!bot ? <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.noBots")}</p> : <div className="space-y-3">
      <label className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
        {sw("settings.chrome.bot")}
        <select data-setting-control="browser-bot-options-heading" value={bot.id} onChange={event => setPicked(event.target.value)} className="min-w-0 max-w-full rounded-lg bg-control px-2 py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
          {bots.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
        </select>
      </label>
      <BrowserChoice key={bot.id} bot={bot} settingsPage>{choose => <>
        <ConnectChromeSteps botId={bot.id} button="min-h-11 rounded-lg bg-control px-3 text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" />
        <BrowserExtensionPanel bot={bot} onChoose={choose} noSetup settingsPage />
      </>}</BrowserChoice>
    </div>}
  </Card>;
}

function BrowserContent({ mode }: Pick<SettingsPageProps, "mode">) {
  return <ChromeSettingsCard>{steps => {
    const cards: SettingsPageCard[] = [
      { id: "companion.browser", anchor: "browser-settings-heading", simple: true, render: () => <><WorkspaceFeatureRow feature="browser" /><BrowserGrantSwitches /></> },
      { id: "browser.bot-options", anchor: "browser-bot-options-heading", simple: true, render: () => <><BotBrowsers />{steps}</> },
      { id: "browser.profiles", anchor: "browser-profiles-heading", simple: false, render: () => <BrowserProfilesRow /> },
      { id: "browser.external", anchor: "browser-external-heading", simple: false, render: () => <BrowserExternalClients /> },
    ];
    return <PageCards cards={cards} mode={mode} />;
  }}</ChromeSettingsCard>;
}

export default function BrowserPage({ mode, desktop }: SettingsPageProps) {
  return deviceGate(desktop, "browser-settings-heading", () => <BrowserContent mode={mode} />);
}
