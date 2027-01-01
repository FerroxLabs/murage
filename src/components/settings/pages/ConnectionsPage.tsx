// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Remote surfaces retain app and email readouts and stub computer-only actions.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { t } from "@/lib/i18n";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { settingsSectionLabel } from "@/lib/settings-sections";
import { sw } from "@/lib/settings-words";
import { useStore, type AppSettingsSection } from "@/state/store";
import { BotEmailAccountCard } from "../../BotEmailSettings";
import { ComputerOnlyStub } from "../../SettingsStub";
import { PageCards } from "../PageCards";
import { PluginsPanel } from "../../PluginsPanel";
import { ReconnectAppsNeedsYou } from "../../ReconnectAppsBanner";
import { RemoteControlNotice } from "../../RemoteControlNotice";
import { Button } from "../../ui/Button";
import { SetGroup, SetRow } from "../SettingRows";
import { BotEmailReadout } from "./BotEmailReadout";

/** One catalog/account component owns both views, including authorization and its retained drafts. */
export function ConnectedAppsCard({ readOnly = false, compact = false }: { readOnly?: boolean; compact?: boolean }) {
  const { state, dispatch } = useStore();
  const go = (section: AppSettingsSection) => dispatch({ type: "toggleAppSettings", open: true, section });
  return (
    <>
      <div className="flex flex-col gap-4">
        {/* An app to sign in again, first: the reconnect line can be put away, this stays until it is done (1.0.20). */}
        {!readOnly && <ReconnectAppsNeedsYou dispatch={dispatch} label={t("connectorHealth.reconnect")} />}
        <PluginsPanel embedded readOnly={readOnly} compact={compact} />
        {!compact && state.config?.composio?.mode === "managed" ? (
          <div className="rounded-lg border border-success/25 bg-success/10 px-3 py-2 text-[13px] text-ink">{t("settings.connections.ready")}</div>
        ) : null}
      </div>
      {readOnly && <ComputerOnlyStub anchor="connections-heading" />}
      {/* 1.0.26 H85: the remote-control section's always-there home (last used, Show all, Pause per app); Needs you shows it only for new DM runs.
          Every surface, as the 1.0.25 Needs you mount was: a Cloud or browser window can pause too, and after Got it this is where it does. */}
      {!compact && <RemoteControlNotice place="settings" />}
      {/* 0.1.62 only: image generation, web search and transcription keys used to sit on this page, and an old notice or habit still lands here looking for them. */}
      <SetGroup title={sw("settings.phone.more")}>
        {compact && state.config?.composio?.mode === "managed" && <SetRow title={t("settings.connections.ready")}
          actions={<Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "flux-router-heading" })}>Flux Router</Button>} />}
        {compact && <SetRow title={sw("settings.channels.remoteTitle")}
          actions={<Button onClick={() => go("messaging")}>{settingsSectionLabel("messaging")}</Button>} />}
        <SetRow title={t("settings.connections.moved")}>
          <div className="flex flex-wrap gap-2">
            {(["images", "webSearch", "voice", "providers"] as const).map(section => <Button key={section} onClick={() => go(section === "voice" ? "calls" : section)}>
              {section === "providers" ? t("settings.models.pasteTitle") : settingsSectionLabel(section)}
            </Button>)}
            <Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "calls", anchor: "phone-calls-heading" })}>
              {t("settings.l1.card.connections.phone-calls")}
            </Button>
          </div>
        </SetRow>
      </SetGroup>
    </>
  );
}

/** Same cards on every surface; only the actions that need the computer become stubs. */
export function connectionsCards({ desktop, cloud }: Pick<SettingsPageProps, "desktop" | "cloud">): SettingsPageCard[] {
  const live = desktop === true;
  return [
    { id: "connections.apps", anchor: "connections-heading", simple: isSimpleCard("connections.apps"), render: () => <ConnectedAppsCard readOnly={!live} compact={!cloud && newSettingsPages(desktop)} /> },
    { id: "connections.bot-email", anchor: "bot-email-heading", simple: isSimpleCard("connections.bot-email"), render: () => (live && !cloud ? <BotEmailAccountCard /> : <BotEmailReadout />) },
  ];
}

export default function ConnectionsPage({ mode, desktop, cloud }: SettingsPageProps) {
  return <div className="space-y-4"><PageCards cards={connectionsCards({ desktop, cloud })} mode={mode} /></div>;
}
