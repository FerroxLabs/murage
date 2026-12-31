// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Computer and browser settings use the existing controls and device restrictions.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { t } from "@/lib/i18n";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { useStore } from "@/state/store";
import { ApiKeyRow, VpsConnection } from "../../ApiKeys";
import { BrowserExternalClients } from "../../BrowserExternalClients";
import { BrowserGrantSwitches } from "../../BrowserGrantSwitches";
import { DefaultComputerRow } from "../../DefaultComputerRow";
import { HostedComputersRow } from "../../HostedComputersRow";
import { LocalComputerSection } from "../../LocalComputerSection";
import { SavedFolderTrust } from "../../SavedFolderTrust";
import { ScriptAccessSettings } from "../../ScriptAccessSettings";
import { Card } from "../../SettingsPrimitives";
import { BrowserProfilesRow, WorkspaceFeatureRow } from "../../SettingsModal";
import { PageCards } from "../PageCards";

type Bots = ReadonlyArray<{ id: string; name: string; hidden?: boolean }>;

/** The cards of Computer & browser, in page order. */
export function computerCards(bots: Bots): SettingsPageCard[] {
  return [
    { id: "companion.computer", anchor: "computer-settings-heading", simple: isSimpleCard("companion.computer"), render: () => <><LocalComputerSection /><DefaultComputerRow /><HostedComputersRow /><BrowserProfilesRow /><BrowserExternalClients /><SavedFolderTrust /></> },
    { id: "companion.browser", anchor: "browser-settings-heading", simple: isSimpleCard("companion.browser"), render: () => <><WorkspaceFeatureRow feature="browser" /><BrowserGrantSwitches /></> },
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

export default function ComputerPage({ mode }: SettingsPageProps) {
  const { state } = useStore();
  return <PageCards cards={computerCards(state.bots)} mode={mode} />;
}
