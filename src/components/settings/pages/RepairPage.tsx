// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useSyncExternalStore } from "react";
import { readHealthLedger, subscribeHealthLedger } from "@/lib/health-actions";
import { t } from "@/lib/i18n";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { settingsCheckWhen } from "../../backups-section-ui";
import { Button } from "../../ui/Button";
import { Notice } from "../../ui/Notice";
import { PageCards } from "../PageCards";
import { landing, SetGroup, SetRow } from "../SettingRows";
import { SettingsHealthRow } from "./about-rows";

export default function RepairPage({ mode, desktop, cloud }: SettingsPageProps) {
  const { dispatch } = useStore();
  const { lastSnapshot } = useSyncExternalStore(subscribeHealthLedger, readHealthLedger, readHealthLedger);
  const last = lastSnapshot?.summary.status === "ready" ? lastSnapshot.summary.view?.summary : undefined;
  const needs = lastSnapshot?.folds.some(({ level }) => level === "act" || level === "watch");
  const open = (section: "about" | "memory", anchor: string) => dispatch({ type: "toggleAppSettings", open: true, section, anchor });
  const check = () => dispatch({ type: "showHealth" });
  return <PageCards cards={[{
    id: "about.health", anchor: "health-heading", simple: true,
    render: () => desktop === true && !cloud ? <div className="space-y-5">
      {last?.lastCheckedAt != null && <Notice
        tone={needs ? "warn" : last.coverage === "complete" && !lastSnapshot?.summary.backgroundChecksRetired ? "ok" : undefined}
        title={sw("settings.r5e.repair.last")}
        text={sw("settings.r5e.repair.lastCount", { count: last.openCount })}
        action={<Button onClick={check}>{needs ? sw("settings.r5e.repair.showNeeds") : t("common.checkAgain")}</Button>}>
        <p className="lk-meta">{sw("settings.r5e.repair.lastAt", { date: settingsCheckWhen(last.lastCheckedAt) })}</p>
      </Notice>}
      <SetGroup title={sw("settings.r5e.repair.check")}>
        <SetRow title={sw("settings.help.health")} text={sw("settings.r5e.repair.checkNote")} actions={
          <Button {...landing("health-heading")} onClick={check}>{sw("settings.r5e.repair.run")}</Button>
        } />
        <SetRow title={sw("settings.help.setup")} text={sw("settings.r5e.repair.setupNote")} actions={
          <Button onClick={() => open("about", "setup-heading")}>{t("notificationSettings.startLabel")}</Button>
        } />
      </SetGroup>
      <SetGroup title={sw("settings.help.help")}>
        <SetRow title={t("settings.about.shortcutsTitle")} actions={
          <Button onClick={() => open("about", "shortcuts-heading")}>{t("settings.backups.show")}</Button>
        } />
      </SetGroup>
      <SetGroup title={sw("settings.r5e.repair.wrong")}>
        {Boolean(window.muragebox?.exportDiagnostics) && <SetRow title={sw("settings.r5e.repair.report")} text={sw("settings.r5e.repair.reportNote")} actions={
          <Button onClick={() => open("about", "diagnostics-heading")}>{sw("settings.r5e.repair.makeReport")}</Button>
        } />}
        {Boolean(window.muragebox?.updater?.preparePreviousVersion) && <SetRow title={sw("settings.help.back")} actions={
          <Button onClick={() => open("about", "previous-version-heading")}>{sw("settings.r5e.repair.goBack")}</Button>
        } />}
        <SetRow title={sw("settings.r5e.repair.memory")} actions={
          <Button onClick={() => open("memory", "memory-reindex-heading")}>{sw("settings.r5e.repair.rebuild")}</Button>
        } />
      </SetGroup>
    </div> : <SettingsHealthRow />,
  }]} mode={mode} />;
}
