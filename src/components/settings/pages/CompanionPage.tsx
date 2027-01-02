// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Phone and other devices (SETTINGS-LOCKED-1019.md 3.14): open Murage from your phone, a tablet or a browser. One card, the
// pairing card: phone access, the sign-in code and QR, remote access, paired devices, keep awake and the phone previews.
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { newSettingsPages } from "@/lib/settings-new-pages";
import type { SettingsMode } from "@/lib/settings-mode";
import { useStore } from "@/state/store";
import { CompanionSection } from "../../CompanionSection";
import { CompanionIntro, PhoneStores } from "../../PhonePage";
import { SetGroup, SetRow } from "../SettingRows";
import { sw } from "@/lib/settings-words";
import { deviceGate } from "./page-kit";
import { PageCards } from "../PageCards";

/** The cards of Phone and other devices. */
export function companionCards(profileEmail: string | undefined, mode?: SettingsMode, arrival?: string | null, computers = false, upgraded = true): SettingsPageCard[] {
  const target = computers
    ? { id: "remote.pairing", anchor: "remote-pairing-heading" }
    : { id: "companion.pairing", anchor: "companion-heading" };
  return [
    {
      ...target,
      simple: true,
      render: () => <div className="space-y-4" data-setting-control={computers ? "remote-pairing-heading" : undefined}>
        {!computers && !upgraded && <>
          <CompanionIntro computers={false} compact={mode === "simple"} />
          <SetGroup title={sw("settings.devices.install.title")}>
            <SetRow title={sw("settings.devices.install.step")} text={mode !== "simple" && sw("settings.devices.install.body")}><PhoneStores /></SetRow>
          </SetGroup>
        </>}
        <CompanionSection profileEmail={profileEmail} mode={mode} arrival={arrival} settingsPage={computers ? "computers" : upgraded ? "phone" : undefined} />
      </div>,
    },
  ];
}

export default function CompanionPage({ page, mode, desktop, anchor }: SettingsPageProps) {
  const { state } = useStore();
  return <PageCards cards={companionCards(state.config?.profile?.email, mode, anchor, page === "remote", newSettingsPages(desktop)).map(card => ({ ...card, render: () => deviceGate(desktop, card.anchor, card.render) }))} mode={mode} />;
}
