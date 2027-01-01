// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings > General (1.0.19 page 1 of 14; PAGES-A-astra.md). One list of cards, in the locked order; Simple shows the
// everyday settings, Advanced shows all. Every control is the shipped component, so no key, type or default moves.
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { settingsPageOn } from "@/lib/settings-new-pages";
import { setSettingsMode } from "@/lib/settings-mode";
import { Anchor } from "../../SettingsAnchor";
import { Button } from "../../ui/Button";
import { SetFold, SetGroup, SetRow } from "../SettingRows";
import { cloudCardHidden } from "@/lib/cloud-settings";
import { homeMeta } from "@/lib/cloud-door";
import { inNativeShell } from "@/lib/native-shell";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { useStore } from "@/state/store";
import { AboutMeSettings } from "../../AboutMeSettings";
import { BringYourAi } from "../../BringYourAi";
import { CloudDevicesSettings } from "../../cloud/CloudDevicesSettings";
import { CloudDisconnectComputer, DISCONNECT_COPY, cloudDisconnectBridge } from "../../cloud/CloudDisconnectComputer";
import { NotificationSettings } from "../../NotificationSettings";
import { PhoneNotifications } from "../../PhoneNotifications";
import { PhonePayCard } from "../../phone/PhonePayCard";
import { RemoteSignOut } from "../../RemoteSignOut";
import { ScriptAccessSettings } from "../../ScriptAccessSettings";
import { SkinPicker } from "../../SkinPicker";
import { StartupSettings } from "../../StartupSettings";
import { TimeZoneSettings } from "../../TimeZoneSettings";
import { PageCards } from "../PageCards";
import { FontRow, LanguageRow, ProfileFields, SendKeyRow, SidebarDensityRow, StarPromptRow, TipsRow } from "../rows/GeneralRows";
import { Card } from "../../SettingsPrimitives";
import type { ReactNode } from "react";
import type { Bot } from "@/state/store";
import { deviceGate, stub } from "./page-kit";

function AboutMeDisclosure({ row = false, open }: { row?: boolean; open?: boolean } = {}) {
  return <details open={open}>
    <summary className={`flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg text-[14px] font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus ${row ? "min-h-[60px] px-4 py-2.5" : "min-h-11"}`}>
      <span>{row ? sw("settings.r5e.general.about") : t("settings.section.aboutMe")}
        {row && <small className="block text-ink-secondary [font:var(--lk-t-meta)]">{sw("settings.r5e.general.aboutNote")}</small>}
      </span>
      <span aria-hidden="true" className="lk-btn" data-kind="secondary">{t("workspacePane.edit")}</span>
    </summary>
    <div className={row ? "px-4 pb-4" : "pt-3"}><AboutMeSettings /></div>
  </details>;
}

/** Related cards share a surface; every registry id, control adapter and landing anchor stays intact. */
export function generalCards({ desktop, cloud, mode }: Pick<SettingsPageProps, "desktop" | "cloud"> & Partial<Pick<SettingsPageProps, "mode">>): SettingsPageCard[] {
  const on = (anchor: string, node: () => ReactNode) => () => deviceGate(desktop, anchor, node);
  const card = (name: string, anchor: string, render: () => ReactNode, group?: string): SettingsPageCard => ({ id: `general.${name}`, anchor, simple: isSimpleCard(`general.${name}`), render, group });
  return [
    card("profile", "profile-heading", () => (
      <Card title={t("settings.l4.profile.title")} subtitle={desktop === true ? t("settings.l4.profile.noteDesktop") : t("settings.l4.profile.note")}><ProfileFields /></Card>
    ), "general.about-you"),
    card("about-me", "about-me-heading", on("about-me-heading", () => mode === "simple" ? <AboutMeDisclosure /> : <AboutMeSettings />), "general.about-you"),
    card("appearance", "appearance-heading", () => (
      <Card title={t("settings.appearance.title")} subtitle={t("settings.appearance.note")}><SkinPicker /><FontRow /></Card>
    ), "general.appearance"),
    card("sidebar-density", "sidebar-density-heading", on("sidebar-density-heading", () => <Card><SidebarDensityRow /></Card>), "general.appearance"),
    card("notifications", "notifications-heading", () => (desktop === false ? <PhoneNotifications /> : deviceGate(desktop, "notifications-heading", () => <NotificationSettings />))),
    card("startup", "startup-heading", on("startup-heading", () => (cloudCardHidden("startup-heading", cloud) ? stub("startup-heading") : <StartupSettings />))),
    card("language", "language-heading", on("language-heading", () => <LanguageRow />), "general.language-time"),
    card("time-zone", "time-zone-heading", on("time-zone-heading", () => <TimeZoneSettings />), "general.language-time"),
    card("send-key", "send-key-heading", () => (inNativeShell() ? stub("send-key-heading") : <SendKeyRow />)),
    // A phone has its own push controls; the computer has the desktop ones.
    card("bring-your-ai", "bring-your-ai-heading", on("bring-your-ai-heading", () => <div tabIndex={-1} data-setting-control="bring-your-ai-heading" className="outline-none"><BringYourAi /></div>)),
    card("tips", "tips-heading", () => <Card><TipsRow /></Card>),
  ];
}

function DesktopGeneral({ mode, anchor }: Pick<SettingsPageProps, "mode" | "anchor">) {
  return <>
    <SetGroup title={t("settings.group.you")}>
      <Anchor id="profile-heading"><ProfileFields rows /></Anchor>
      <Anchor id="about-me-heading"><AboutMeDisclosure row open={mode === "advanced" || undefined} /></Anchor>
    </SetGroup>
    <SetGroup title={sw("settings.home.look")}>
      <Anchor id="appearance-heading" settingControl="appearance-heading"><SkinPicker row /></Anchor>
      <FontRow row />
      <SidebarDensityRow rows />
    </SetGroup>
    <Anchor id="notifications-heading"><NotificationSettings ordered /></Anchor>
    <SetGroup title={sw("settings.r5e.general.startup")}>
      <div id="startup-heading" tabIndex={-1} className="divide-y divide-hairline/40 outline-none">
        <StartupSettings rows={{ Row: SetRow, keepRunning: sw("settings.r5e.general.keepRunning"), startAtLogin: sw("settings.r5e.general.startAtLogin") }} />
      </div>
    </SetGroup>
    <SetGroup title={sw("settings.r5e.general.languageTime")}>
      <Anchor id="language-heading"><LanguageRow row /></Anchor>
      <Anchor id="time-zone-heading"><TimeZoneSettings row /></Anchor>
    </SetGroup>
    <SetGroup title={sw("settings.r5e.general.writing")}>
      <Anchor id="send-key-heading" settingControl="send-key-heading">
        {inNativeShell() ? stub("send-key-heading") : <SendKeyRow row />}
      </Anchor>
    </SetGroup>
    <SetGroup title={sw("settings.r5e.general.import")}>
      <SetFold id="bring-your-ai-heading" title={t("settings.l1.card.general.bring-your-ai")}
        value={sw("settings.r5e.general.bringIn")} holds={["bring-your-ai-heading"]} arrival={anchor}>
        <BringYourAi />
      </SetFold>
    </SetGroup>
    <SetGroup title={t("questions.other")}>
      <SetRow title={sw("settings.r5e.general.showAdvanced")} text={sw("settings.r5e.general.advancedNote")} actions={
        <Button aria-pressed={mode === "advanced"} onClick={() => setSettingsMode(mode === "advanced" ? "simple" : "advanced")}>
          {sw(mode === "advanced" ? "settings.devices.turnOff" : "settings.devices.turnOn")}
        </Button>
      } />
      <StarPromptRow row />
      <SetFold id="tips-heading" title={t("ux.helpers.tips")} value={t("artifactCard.showMore")} holds={["tips-heading"]} arrival={anchor}>
        <TipsRow />
      </SetFold>
    </SetGroup>
  </>;
}

export default function GeneralPage({ mode, desktop, cloud, anchor }: SettingsPageProps) {
  const { state } = useStore();
  const bots: Bot[] = state.bots;
  if (settingsPageOn() && desktop === true && !cloud) return <DesktopGeneral mode={mode} anchor={anchor} />;
  return (
    <>
      <PageCards cards={generalCards({ desktop, cloud, mode })} mode={mode} />
      {desktop === true && <StarPromptRow />}
      {desktop !== true && <p className="text-[12px] text-ink-secondary">{t("settings.general.remoteNote")}</p>}
      {/* Confirmed remote only: the desktop has no session to sign out of, and `undefined` renders the neutral thing. */}
      {desktop === false && <RemoteSignOut />}
      {desktop === false && <PhonePayCard />}
      {desktop === false && <ScriptAccessSettings bots={bots} />}
      {cloud && cloudDisconnectBridge() && <Card title={DISCONNECT_COPY.title} subtitle={DISCONNECT_COPY.subtitle}><CloudDisconnectComputer /></Card>}
      {desktop !== true && homeMeta(document).homeId && <Card title="Devices" subtitle="Browsers and computers connected to this Cloud home."><CloudDevicesSettings /></Card>}
    </>
  );
}
