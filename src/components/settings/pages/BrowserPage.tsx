// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useId, useState } from "react";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { BrowserChoice } from "../../BrowserChoice";
import { BrowserExtensionPanel } from "../../BrowserExtensionPanel";
import { BrowserExternalClients } from "../../BrowserExternalClients";
import { BrowserGrantSwitches } from "../../BrowserGrantSwitches";
import { ConnectChromeSteps } from "../../ConnectChromeSteps";
import { BrowserProfilesRow, WorkspaceFeatureRow } from "../../SettingsModal";
import { Part, PartSlot, PartsHost } from "../../SettingsPrimitives";
import { Anchor } from "../../SettingsAnchor";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Field";
import { BotFaces } from "../../ui/BotFace";
import { PageCards } from "../PageCards";
import { SetGroup, SetRow } from "../SettingRows";
import { ChromeSettingsCard } from "./ChromeSettingsCard";
import { deviceGate } from "./page-kit";

function BotBrowsers() {
  const { state } = useStore();
  const bots = state.bots.filter(bot => !bot.hidden);
  const [picked, setPicked] = useState("");
  const bot = bots.find(candidate => candidate.id === picked) ?? bots[0];
  const title = sw("settings.chrome.botTitle");
  if (!bot) return <SetRow title={title} text={sw("settings.chrome.noBots")} />;
  return <SetRow title={title} actions={
    <Select label={sw("settings.chrome.bot")} data-setting-control="browser-bot-options-heading" value={bot.id}
      onChange={event => setPicked(event.target.value)} className="max-w-[min(100%,19rem)]">
      {bots.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
    </Select>
  }>
    <BrowserChoice key={bot.id} bot={bot} settingsPage>{choose => <>
      <Part id="browser.approval"><BrowserExtensionPanel bot={bot} onChoose={choose} noSetup settingsPage /></Part>
      <Part id="browser.direct"><ConnectChromeSteps botId={bot.id} button="lk-btn" /></Part>
    </>}</BrowserChoice>
  </SetRow>;
}

function BrowserGrants() {
  const { state } = useStore();
  const bots = state.bots.filter(bot => !bot.hidden);
  const [open, setOpen] = useState(false);
  const region = useId();
  if (!bots.length) return null;
  const count = bots.length;
  const allowed = bots.filter(bot => bot.chrome === "on").length;
  return <SetRow title={sw("settings.lookc.browser.grants")} text={sw("settings.lookc.browser.allowed", { count: allowed })} actions={
    <Button aria-expanded={open} aria-controls={region} onClick={() => setOpen(!open)}>
      <span className="flex items-center gap-2"><BotFaces bots={bots} max={3} />{sw(count === 1 ? "settings.lookc.bots.one" : "settings.botsToggle", { count })}</span>
    </Button>
  }><div id={region} hidden={!open}><BrowserGrantSwitches /></div></SetRow>;
}

function BrowserContent({ mode }: Pick<SettingsPageProps, "mode">) {
  const { state } = useStore();
  const hasBots = state.bots.some(bot => !bot.hidden);
  return <ChromeSettingsCard>{steps => {
    const cards: SettingsPageCard[] = [
      { id: "companion.browser", anchor: "browser-settings-heading", simple: true, render: () => <WorkspaceFeatureRow feature="browser" /> },
      { id: "browser.bot-options", anchor: "browser-bot-options-heading", simple: true, render: () => <BotBrowsers /> },
      { id: "browser.profiles", anchor: "browser-profiles-heading", simple: false, render: () => <BrowserProfilesRow /> },
      { id: "browser.external", anchor: "browser-external-heading", simple: false, render: () => <BrowserExternalClients /> },
    ];
    return <PartsHost>
      <SetGroup title={sw("settings.bot.browser.title")}>
        {cards.slice(0, 2).map(card => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>)}
        <BrowserGrants />
      </SetGroup>
      {hasBots && <SetGroup title={sw("settings.lookc.browser.approval")}>
        <PartSlot id="browser.approval" />
      </SetGroup>}
      <SetGroup title={sw("settings.chrome.name")}>
        {steps}
        <PartSlot id="browser.direct" />
        <PageCards cards={cards.slice(2)} mode={mode} />
      </SetGroup>
    </PartsHost>;
  }}</ChromeSettingsCard>;
}

export default function BrowserPage({ mode, desktop }: SettingsPageProps) {
  return deviceGate(desktop, "browser-settings-heading", () => <BrowserContent mode={mode} />);
}
