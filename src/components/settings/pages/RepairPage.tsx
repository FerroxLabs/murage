// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { PageCards } from "../PageCards";
import { SettingsHealthRow } from "./about-rows";

export default function RepairPage({ mode }: SettingsPageProps) {
  return <PageCards cards={[{
    id: "about.health", anchor: "health-heading", simple: true,
    render: () => <SettingsHealthRow />,
  }]} mode={mode} />;
}
