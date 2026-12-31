// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { HardDrive } from "lucide-react";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { LocalModelsSettings } from "../../LocalModelsSettings";
import { SetGroup, SetRow } from "../SettingRows";
import { StateBlock } from "../StateBlock";
import { useAccounts } from "../use-accounts";
import { PageCards } from "../PageCards";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";

export default function LocalModelsPage(props: SettingsPageProps) {
  const { mode } = props;
  return deviceGate(modelsLive(props), "local-models-heading", () => (
    <PageCards mode={mode} cards={[aiCard("models.local-servers", () => <Servers {...props} />)]} />
  ));
}

function Servers({ anchor }: SettingsPageProps) {
  const { accounts, loading } = useAccounts();
  const local = accounts.find(row => row.id === "computer")!;
  // Opened by a link: the servers unfold with the cursor on Add a server. Unfolded by hand, the row keeps it.
  const linked = anchor === "local-models-heading";
  const [open, setOpen] = useState<false | "link" | "hand">(linked && "link");
  useEffect(() => { if (linked) setOpen((now) => now || "link"); }, [linked]);
  return <div className="space-y-5">
    <StateBlock icon={HardDrive} checking={loading} title={local.line}
      text={sw(local.ready ? "settings.ai.chooseLocal" : "settings.models.serversAdd")} />
    <SetGroup title={sw("settings.ai.localModels")}>
      <SetRow icon={HardDrive} title={local.name} text={local.line} expanded={Boolean(open)} onOpen={() => setOpen(open ? false : "hand")}>
        {open && <LocalModelsSettings focusAdd={open === "link"} />}
      </SetRow>
    </SetGroup>
  </div>;
}
