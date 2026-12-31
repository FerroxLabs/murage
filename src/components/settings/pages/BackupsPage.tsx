// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Backups and storage cleanup share a page in both modes.
import { isSimpleCard } from "@/lib/settings-simple-cards";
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
    { id: "backups.backups", anchor: "backups-heading", simple: isSimpleCard("backups.backups"), render: () => <div className="space-y-4"><DataFolderSettings /><BackupSettings mode={mode} /></div> },
    { id: "backups.storage", anchor: "storage-heading", simple: isSimpleCard("backups.storage"), render: () => <StorageSettings /> },
  ];
}

export default function BackupsPage({ mode, desktop, cloud, storageView }: SettingsPageProps) {
  const cards = backupsCards(mode).filter(card => storageView === undefined || mode === "simple" || (card.id === "backups.storage") === storageView);
  return <PageCards cards={cards.map(card => ({ ...card, render: () => deviceGate(cloud ? false : desktop, card.anchor, card.render) }))} mode={mode} />;
}
