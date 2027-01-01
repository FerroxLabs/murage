// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { api, useStore, type Bot } from "@/state/store";
import { ApiKeyRow, VpsConnection } from "../../ApiKeys";
import { DefaultComputerRow } from "../../DefaultComputerRow";
import { HostedComputersRow } from "../../HostedComputersRow";
import { LocalComputerSection } from "../../LocalComputerSection";
import { MacLocalControl } from "../../MacLocalControl";
import { LinuxLocalControl } from "../../LinuxLocalControl";
import { useDesktopCapabilities } from "../../DesktopCapabilities";
import { Button } from "../../ui/Button";
import { BotFaces } from "../../ui/BotFace";
import { Notice } from "../../ui/Notice";
import { SavedFolderTrust } from "../../SavedFolderTrust";
import { ScriptAccessSettings } from "../../ScriptAccessSettings";
import { Card } from "../../SettingsPrimitives";
import { Anchor } from "../../SettingsAnchor";
import { PageCards } from "../PageCards";
import { SetFold, SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";

type Bots = readonly Bot[];

function ComputerStop() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<"confirmed" | "empty" | "unconfirmed">();
  const stop = async () => {
    setBusy(true);
    setResult(undefined);
    try {
      const answer = await api("/api/local-computer/interrupt", { method: "POST", body: "{}" });
      if (answer?.ok !== true || !Array.isArray(answer.stopped)) setResult("unconfirmed");
      else setResult(answer.stopped.length ? "confirmed" : "empty");
    } catch { setResult("unconfirmed"); }
    finally { setBusy(false); }
  };
  return <SetRow title={sw("settings.computer.stop")} text={sw("settings.computer.stopBody")}
    actions={<Button kind="quiet" data-setting-control="computer-stop-heading" disabled={busy} onClick={() => void stop()}>{sw("settings.computer.stopButton")}</Button>}>
    {result && <p role={result === "unconfirmed" ? "alert" : "status"} className="px-4 pb-3 text-[13px] text-ink">
      {sw(result === "confirmed" ? "settings.computer.stopConfirmed" : result === "empty" ? "settings.computer.stopEmpty" : "settings.computer.stopUnconfirmed")}
    </p>}
  </SetRow>;
}

function ThisComputer() {
  const { capabilities } = useDesktopCapabilities();
  return <div data-setting-control="computer-permissions-heading" tabIndex={-1}>
    {capabilities.localComputer.available && <Notice tone="ok" title={sw("settings.computer.ready")} />}
    <MacLocalControl settingsPage />
    <LinuxLocalControl />
  </div>;
}

function WhereBotsWork({ bots }: { bots: Bots }) {
  const { dispatch } = useStore();
  const visible = bots.filter(bot => !bot.hidden);
  const places = [
    ["off", sw("settings.lookc.computer.off")],
    ["local", sw("settings.computer.defaultThis")],
    ["vm", sw("settings.lookc.computer.vm")],
    ["cloud", sw("ux.face-g4.cloud")],
  ] as const;
  const links = (people: Bots) => people.length ? <div className="flex flex-wrap gap-2">{people.map(bot => <Button key={bot.id} kind="quiet"
    aria-label={sw("settings.computer.openBot", { name: bot.name })}
    onClick={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "access", anchor: "bot-setting-computer" } })}>{bot.name}</Button>)}</div>
    : <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.noBots")}</p>;
  return <>
    <DefaultComputerRow />
    <HostedComputersRow />
    {places.map(([mode, label]) => {
      const owners = visible.filter(bot => bot.computer === mode || mode === "off" && bot.computer === "browser");
      return <SetFold key={mode} title={label} value={<span className="flex items-center gap-2"><BotFaces bots={owners} max={3} />{owners.length.toLocaleString()}</span>}>{links(owners)}</SetFold>;
    })}
    <SetFold title={sw("settings.lookc.more")}>
      <SetRow title={sw("settings.computer.fullMode")} actions={<Button kind="quiet" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "bots" })}><span className="flex items-center gap-2"><BotFaces bots={visible} max={3} />{sw("settings.r5.bots")}</span></Button>} />
      <SetFold title={sw("settings.computer.screenRequests")}>{links(visible.filter(bot => bot.hostComputerConsent === "allowed" || bot.hostComputerConsent === "declined"))}</SetFold>
    </SetFold>
    {visible.some(bot => !bot.computer) && <SetFold title={sw("settings.computer.auto")} value={visible.filter(bot => !bot.computer).length.toLocaleString()}>
      {links(visible.filter(bot => !bot.computer))}
    </SetFold>}
  </>;
}

/** The cards of Computer, in page order. */
export function computerCards(bots: Bots): SettingsPageCard[] {
  return [
    { id: "computer.permissions", anchor: "computer-permissions-heading", simple: true, render: () => <ThisComputer /> },
    { id: "computer.default", anchor: "default-computer-heading", simple: true, render: () => <WhereBotsWork bots={bots} /> },
    { id: "computer.stop", anchor: "computer-stop-heading", simple: true, render: () => <ComputerStop /> },
    { id: "companion.computer", anchor: "computer-settings-heading", simple: isSimpleCard("companion.computer"), render: () => <div className="space-y-4"><LocalComputerSection /></div> },
    { id: "computer.folders", anchor: "computer-folders-heading", simple: isSimpleCard("computer.folders"), render: () => <SavedFolderTrust /> },
    {
      id: "companion.vps", anchor: "vps-heading", simple: isSimpleCard("companion.vps"), render: () => (
        <Card title={t("settings.computer.remoteTitle")} subtitle={t("settings.computer.remoteNote")}>
          <div className="flex flex-col gap-4">
            <ApiKeyRow section="box" settingControl="vps-heading" />
            <VpsConnection />
          </div>
        </Card>
      ),
    },
    { id: "companion.script-access", anchor: "script-access-heading", simple: isSimpleCard("companion.script-access"), render: () => <ScriptAccessSettings bots={bots} /> },
  ];
}

export default function ComputerPage({ mode, desktop }: SettingsPageProps) {
  const { state } = useStore();
  const cards = computerCards(state.bots);
  const render = (card: SettingsPageCard) => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>;
  return deviceGate(desktop, "computer-settings-heading", () => <>
    {render(cards[0]!)}
    <SetGroup title={sw("settings.computer.this")}>{cards.slice(1, 3).map(render)}</SetGroup>
    <PageCards cards={cards.slice(3)} mode={mode} />
  </>);
}
