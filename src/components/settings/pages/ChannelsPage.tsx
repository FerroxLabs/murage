// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Messaging keeps WhatsApp access visible. Each app owns its account and status
// and sends the part to the card's slot (AdvancedHost), so no second store or routing rule exists. On this computer the apps run
// here; in the paired Cloud window (murage-home:) they run on the Cloud home, so Telegram, Slack, Discord and WhatsApp are their
// real cards there and save to the home (lib/channel-credentials.ts). A phone or a paired browser sees a titled stub per card,
// and so does Signal in the Cloud window.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import type { SettingsMode } from "@/lib/settings-mode";
import { DiscordSettings } from "../../DiscordSettings";
import { SlackSettings } from "../../SlackSettings";
import { TelegramSettings } from "../../TelegramSettings";
import { WhatsAppSettings } from "../../WhatsAppSettings";
import { SignalSettings } from "../../SignalSettings";
import { signalSettingsEnabled } from "@/lib/settings-card-registry";
import { AdvancedHost, AdvancedSlotTarget } from "../../SettingsPrimitives";
import { ComputerOnlyStub } from "../../SettingsStub";
import { PageCards } from "../PageCards";

const stub = (anchor: string) => <ComputerOnlyStub anchor={anchor} />;

/** A card whose body is a part of an app component. While the app has nothing to show there (WhatsApp not linked, or not in
 *  contacts mode), the card says so instead of standing empty. */
function SlotCard({ name, empty }: { name: string; empty?: string }) {
  return (
    <>
      <AdvancedSlotTarget name={name} className="peer space-y-4" />
      {empty && <p className="hidden rounded-xl border border-hairline/40 bg-card p-4 text-[12.5px] leading-relaxed text-ink-secondary peer-empty:block">{empty}</p>}
    </>
  );
}

/** The cards of Messaging apps, in page order. */
export function channelsCards({ desktop, cloud, mode, anchor }: Pick<SettingsPageProps, "desktop" | "cloud"> & { mode?: SettingsMode; anchor?: string | null }): SettingsPageCard[] {
  // This computer's window, or the paired Cloud window: the cards save to the Cloud home there, never to this computer.
  const live = desktop === true || cloud === true;
  const signal = desktop === true && cloud !== true;
  return [
    { id: "channels.telegram", anchor: "telegram-settings-title", simple: isSimpleCard("channels.telegram"), render: () => (live ? <TelegramSettings mode={mode} /> : stub("telegram-settings-title")) },
    { id: "channels.slack", anchor: "slack-settings-title", simple: isSimpleCard("channels.slack"), render: () => (live ? <SlackSettings mode={mode} arrivalAnchor={anchor} /> : stub("slack-settings-title")) },
    { id: "channels.slack-setup", anchor: "slack-app-setup-heading", simple: isSimpleCard("channels.slack-setup"), render: () => (live ? <SlotCard name="slack-setup" /> : stub("slack-app-setup-heading")) },
    { id: "channels.discord", anchor: "discord-settings-title", simple: isSimpleCard("channels.discord"), render: () => (live ? <DiscordSettings mode={mode} arrivalAnchor={anchor} /> : stub("discord-settings-title")) },
    { id: "channels.discord-setup", anchor: "discord-app-setup-heading", simple: isSimpleCard("channels.discord-setup"), render: () => (live ? <SlotCard name="discord-setup" /> : stub("discord-app-setup-heading")) },
    { id: "channels.whatsapp", anchor: "whatsapp-settings-title", simple: isSimpleCard("channels.whatsapp"), render: () => (live ? <WhatsAppSettings mode={mode} arrivalAnchor={anchor} /> : stub("whatsapp-settings-title")) },
    ...(signalSettingsEnabled ? [{ id: "channels.signal", anchor: "signal-settings-title", simple: isSimpleCard("channels.signal"), render: () => (signal ? <SignalSettings /> : stub("signal-settings-title")) }] : []),
    { id: "channels.allow-lists", anchor: "whatsapp-allow-heading", simple: isSimpleCard("channels.allow-lists"), render: () => (live ? <SlotCard name="allow-lists" empty={sw("settings.channels.allowEmpty")} /> : stub("whatsapp-allow-heading")) },
    { id: "channels.whatsapp-groups", anchor: "whatsapp-groups-heading", simple: isSimpleCard("channels.whatsapp-groups"), render: () => (live ? <SlotCard name="whatsapp-groups" empty={sw("settings.channels.groupsEmpty")} /> : stub("whatsapp-groups-heading")) },
  ];
}

export function ChannelsPageBody({ mode, desktop, cloud, anchor }: Pick<SettingsPageProps, "mode" | "desktop" | "cloud"> & { anchor?: string | null }) {
  return <AdvancedHost><PageCards cards={channelsCards({ desktop, cloud, mode, anchor })} mode={mode} /></AdvancedHost>;
}

export default function ChannelsPage(props: SettingsPageProps) {
  return <ChannelsPageBody {...props} />;
}
