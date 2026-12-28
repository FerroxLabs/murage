// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings v10 Overview page (A1): stores nothing. It draws the finder's rows with their level and the slots other lanes
// fill; <OverviewSection id="overview.changed"/> stays here and loads ChangedRecently.tsx (J1) by its own file.
// With the Settings page on, the owner's desktop app gets the first page of settings-page-2 instead (OverviewHome.tsx).
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { OverviewHome } from "../OverviewHome";
import { OverviewSection } from "../overview-sections";

export default function OverviewPage({ mode, desktop, cloud }: SettingsPageProps) {
  if (newSettingsPages(desktop)) return <OverviewHome mode={mode} cloud={cloud} />;
  return <OverviewSection id="overview.changed" />;
}
