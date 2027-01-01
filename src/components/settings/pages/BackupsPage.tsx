// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Backups and storage cleanup share a page in both modes.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { settingsPageOn } from "@/lib/settings-new-pages";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { useEffect, useState } from "react";
import { Button } from "../../ui/Button";
import { Anchor } from "../../SettingsAnchor";
import { SetGroup, SetRow } from "../SettingRows";
import type { SettingsMode } from "@/lib/settings-mode";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { BackupSettings } from "../../BackupSettings";
import { DataFolderSettings } from "../../DataFolderSettings";
import { StorageSettings } from "../../StorageSettings";
import { deviceGate } from "./page-kit";
import { PageCards } from "../PageCards";

/** The cards of Backups, in page order. */
export function backupsCards(mode: SettingsMode): SettingsPageCard[] {
  return [
    { id: "backups.backups", anchor: "backups-heading", simple: isSimpleCard("backups.backups"), render: () => <div className="space-y-5"><BackupSettings mode={mode} /><DataFolderSettings /></div> },
    { id: "backups.storage", anchor: "storage-heading", simple: isSimpleCard("backups.storage"), render: () => <StorageSettings /> },
  ];
}

function DesktopStorage({ anchor }: { anchor: string | null }) {
  const [open, setOpen] = useState(anchor === "storage-heading");
  useEffect(() => { if (anchor === "storage-heading") setOpen(true); }, [anchor]);
  return <SetGroup title={t("settings.section.storage")}>
    <Anchor id="storage-heading">
      <SetRow title={sw("settings.r5e.backups.cleanup")} actions={
        <Button aria-controls="backup-storage-details" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? sw("settings.view.fewer") : t("settings.backups.show")}
        </Button>
      } />
      <div id="backup-storage-details" hidden={!open} className="px-4 pb-4"><StorageSettings /></div>
    </Anchor>
    <DataFolderSettings />
  </SetGroup>;
}

export default function BackupsPage({ mode, desktop, cloud, anchor }: SettingsPageProps) {
  if (desktop === true && !cloud && settingsPageOn()) return <>
    <Anchor id="backups-heading" settingControl="backups-heading"><BackupSettings mode={mode} desktopRows /></Anchor>
    <DesktopStorage anchor={anchor} />
  </>;
  const cards = backupsCards(mode);
  return <PageCards cards={cards.map(card => ({ ...card, render: () => deviceGate(cloud ? false : desktop, card.anchor, card.render) }))} mode={mode} />;
}
