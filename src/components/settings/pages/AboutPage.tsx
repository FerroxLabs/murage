// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Keep health checks visible in both modes.
// Version and updates holds the old Updates and Previous version rows, and News from us holds the old Announcements, each under
// its old anchor so an old link still lands on the row it named.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { cloudCardHidden } from "@/lib/cloud-settings";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { sw as t } from "@/lib/settings-words";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { AnnouncementsSettings } from "../../AnnouncementsSettings";
import { NewsSignupSettings } from "../../NewsSignupSettings";
import { PreviousVersionRow } from "../../PreviousVersionRow";
import { Anchor } from "../../SettingsAnchor";
import { ComputerOnlyStub } from "../../SettingsStub";
import { SetupAgainRow } from "../../SettingsModal";
import { Card } from "../../SettingsPrimitives";
import { AboutHelp } from "../AboutHelp";
import { PageCards } from "../PageCards";
import { AboutVersionCard, DiagnosticsRow, SettingsHealthRow, ShortcutsRow, SourceCodeRow, UpdatesCard, WhatsNewRow } from "./about-rows";

const stub = (anchor: string) => <ComputerOnlyStub anchor={anchor} />;
const canGoBack = () => typeof window !== "undefined" && typeof window.muragebox?.updater?.preparePreviousVersion === "function";

/** The cards of About & help, in page order. `desktop` and `cloud` decide a live card or its stub, never nothing. */
export function aboutCards({ desktop, cloud }: Pick<SettingsPageProps, "desktop" | "cloud">): SettingsPageCard[] {
  return [
    {
      id: "about.version", anchor: "about-version-heading", simple: isSimpleCard("about.version"), render: () => (
        <Card title={t("settings.about.versionUpdatesTitle")}>
          <div className="space-y-4 divide-y divide-hairline/50 [&>div]:pt-4">
            <AboutVersionCard />
            <Anchor id="updates-heading"><UpdatesCard /></Anchor>
            <Anchor id="previous-version-heading">{canGoBack() ? <PreviousVersionRow inline /> : <ComputerOnlyStub anchor="previous-version-heading" inline label={t("settings.l1.card.about.previous-version")} />}</Anchor>
          </div>
        </Card>
      ),
    },
    { id: "about.whats-new", anchor: "whats-new-heading", simple: isSimpleCard("about.whats-new"), render: () => <WhatsNewRow /> },
    {
      id: "about.news", anchor: "news-heading", simple: isSimpleCard("about.news"), render: () => (desktop === true
        ? <><NewsSignupSettings /><Anchor id="announcements-heading"><AnnouncementsSettings /></Anchor></>
        : <>{stub("news-heading")}<Anchor id="announcements-heading">{stub("announcements-heading")}</Anchor></>),
    },
    { id: "about.health", anchor: "health-heading", simple: isSimpleCard("about.health"), render: () => <SettingsHealthRow /> },
    { id: "about.diagnostics", anchor: "diagnostics-heading", simple: isSimpleCard("about.diagnostics"), render: () => (cloudCardHidden("diagnostics-heading", cloud) ? <ComputerOnlyStub anchor="diagnostics-heading" /> : <DiagnosticsRow />) },
    { id: "about.setup", anchor: "setup-heading", simple: isSimpleCard("about.setup"), render: () => (desktop !== true ? stub("setup-heading") : cloudCardHidden("setup-heading", cloud) ? <ComputerOnlyStub anchor="setup-heading" /> : <SetupAgainRow />) },
    { id: "about.shortcuts", anchor: "shortcuts-heading", simple: isSimpleCard("about.shortcuts"), render: () => <><ShortcutsRow /><Card title={t("settings.about.sourceTitle")} subtitle={t("settings.about.sourceNote")}><SourceCodeRow /></Card></> },
  ];
}

export default function AboutPage({ mode, desktop, cloud, anchor }: SettingsPageProps) {
  // The redrawn page, on the owner's own computer with the Settings page on. A Cloud window keeps today's cards: the
  // updater, the export and set up again are the computer's, and each says so there.
  if (newSettingsPages(desktop) && !cloud) return <AboutHelp mode={mode} arrival={anchor} />;
  return <PageCards cards={aboutCards({ desktop, cloud })} mode={mode} />;
}
