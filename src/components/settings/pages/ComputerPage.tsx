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
import { SavedFolderTrust } from "../../SavedFolderTrust";
import { ScriptAccessSettings } from "../../ScriptAccessSettings";
import { Card } from "../../SettingsPrimitives";
import { PageCards } from "../PageCards";
import { SetFold, SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";

type Bots = ReadonlyArray<Pick<Bot, "id" | "name" | "hidden" | "computer" | "hostComputerConsent">>;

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
  return <Card title={sw("settings.computer.this")} settingControl="computer-permissions-heading">
      {capabilities.localComputer.available && <p className="text-[13px] text-ink-secondary">{sw("settings.computer.ready")}</p>}
      <MacLocalControl />
      <LinuxLocalControl />
  </Card>;
}

function WhereBotsWork({ bots }: { bots: Bots }) {
  const { dispatch } = useStore();
  const visible = bots.filter(bot => !bot.hidden);
  const places = [["off", "defaultOff"], ["local", "defaultThis"], ["vm", "defaultVm"], ["cloud", "defaultCloud"], [undefined, "auto"]] as const;
  const links = (people: Bots) => people.length ? <div className="flex flex-wrap gap-2">{people.map(bot => <Button key={bot.id} kind="quiet"
    aria-label={sw("settings.computer.openBot", { name: bot.name })}
    onClick={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "access", anchor: "bot-setting-computer" } })}>{bot.name}</Button>)}</div>
    : <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.noBots")}</p>;
  return <SetGroup title={sw("settings.computer.where")}>
    {places.map(([mode, label]) => {
      const owners = visible.filter(bot => bot.computer === mode || mode === "off" && bot.computer === "browser");
      return <SetFold key={label} title={sw(`settings.computer.${label}`)} value={String(owners.length)}>{links(owners)}</SetFold>;
    })}
    <SetRow title={sw("settings.computer.fullMode")} actions={<Button kind="quiet" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "bots" })}>{sw("settings.r5.bots")}</Button>} />
    <SetFold title={sw("settings.computer.screenRequests")}>{links(visible.filter(bot => bot.hostComputerConsent === "allowed" || bot.hostComputerConsent === "declined"))}</SetFold>
  </SetGroup>;
}

/** The cards of Computer, in page order. */
export function computerCards(bots: Bots): SettingsPageCard[] {
  return [
    { id: "computer.permissions", anchor: "computer-permissions-heading", simple: true, render: () => <ThisComputer /> },
    { id: "computer.default", anchor: "default-computer-heading", simple: true, render: () => <div className="space-y-4"><DefaultComputerRow /><HostedComputersRow /><WhereBotsWork bots={bots} /></div> },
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
  return deviceGate(desktop, "computer-settings-heading", () => <PageCards cards={computerCards(state.bots)} mode={mode} />);
}
