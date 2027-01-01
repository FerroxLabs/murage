// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Messaging keeps WhatsApp access visible. Each app owns its account and status
// and sends the part to the card's slot (AdvancedHost), so no second store or routing rule exists. On this computer the apps run
// here; in the paired Cloud window (murage-home:) they run on the Cloud home, so Telegram, Slack, Discord and WhatsApp are their
// real cards there and save to the home (lib/channel-credentials.ts). A phone or a paired browser sees a titled stub per card,
// and so does Signal in the Cloud window.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MessageCircle, Mail } from "lucide-react";
import slackMark from "@/assets/brand/slack.svg";
import whatsappMark from "@/assets/brand/whatsapp.svg";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { localeCode, t } from "@/lib/i18n";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { sw } from "@/lib/settings-words";
import type { SettingsMode } from "@/lib/settings-mode";
import { useStore } from "@/state/store";
import { DiscordSettings } from "../../DiscordSettings";
import { SlackSettings } from "../../SlackSettings";
import { TelegramSettings } from "../../TelegramSettings";
import { WhatsAppSettings } from "../../WhatsAppSettings";
import { SignalSettings } from "../../SignalSettings";
import { signalSettingsEnabled } from "@/lib/settings-card-registry";
import { AdvancedHost, AdvancedSlotTarget } from "../../SettingsPrimitives";
import { ComputerOnlyStub } from "../../SettingsStub";
import { REMOTE_CONTROL_ANCHOR, RemoteControlNotice } from "../../RemoteControlNotice";
import { Button } from "../../ui/Button";
import { Notice } from "../../ui/Notice";
import { PageCards } from "../PageCards";
import { RowMark, SetFold, SetGroup, SetRow, landing } from "../SettingRows";
import { StateBlock } from "../StateBlock";

const APP_NAMES = { telegram: "Telegram", slack: "Slack", discord: "Discord", whatsapp: "WhatsApp", signal: "Signal" } as const;
type Channel = keyof typeof APP_NAMES;
const APP_MARKS: Partial<Record<Channel, string>> = { slack: slackMark, whatsapp: whatsappMark };
export type ChannelReading = {
  connected: boolean | null;
  manage: boolean;
  attention: boolean;
  detail?: string;
  ingressWriteFailed?: boolean;
  review?: () => void;
};
type Readers = Partial<Record<Channel, (reading: ChannelReading) => void>>;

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
export function channelsCards({ desktop, cloud, mode, anchor, readers }: Pick<SettingsPageProps, "desktop" | "cloud"> & { mode?: SettingsMode; anchor?: string | null; readers?: Readers }): SettingsPageCard[] {
  // This computer's window, or the paired Cloud window: the cards save to the Cloud home there, never to this computer.
  const live = desktop === true || cloud === true;
  const signal = desktop === true && cloud !== true;
  return [
    { id: "channels.telegram", anchor: "telegram-settings-title", simple: isSimpleCard("channels.telegram"), render: () => (live ? <TelegramSettings mode={mode} onReading={readers?.telegram} /> : stub("telegram-settings-title")) },
    { id: "channels.slack", anchor: "slack-settings-title", simple: isSimpleCard("channels.slack"), render: () => (live ? <SlackSettings mode={mode} arrivalAnchor={anchor} onReading={readers?.slack} /> : stub("slack-settings-title")) },
    { id: "channels.slack-setup", anchor: "slack-app-setup-heading", simple: isSimpleCard("channels.slack-setup"), render: () => (live ? <SlotCard name="slack-setup" /> : stub("slack-app-setup-heading")) },
    { id: "channels.discord", anchor: "discord-settings-title", simple: isSimpleCard("channels.discord"), render: () => (live ? <DiscordSettings mode={mode} arrivalAnchor={anchor} onReading={readers?.discord} /> : stub("discord-settings-title")) },
    { id: "channels.discord-setup", anchor: "discord-app-setup-heading", simple: isSimpleCard("channels.discord-setup"), render: () => (live ? <SlotCard name="discord-setup" /> : stub("discord-app-setup-heading")) },
    { id: "channels.whatsapp", anchor: "whatsapp-settings-title", simple: isSimpleCard("channels.whatsapp"), render: () => (live ? <WhatsAppSettings mode={mode} arrivalAnchor={anchor} onReading={readers?.whatsapp} /> : stub("whatsapp-settings-title")) },
    ...(signalSettingsEnabled ? [{ id: "channels.signal", anchor: "signal-settings-title", simple: isSimpleCard("channels.signal"), render: () => (signal ? <SignalSettings onReading={readers?.signal} /> : stub("signal-settings-title")) }] : []),
    { id: "channels.allow-lists", anchor: "whatsapp-allow-heading", simple: isSimpleCard("channels.allow-lists"), group: live ? "channels.whatsapp-access" : undefined, render: () => (live ? <SlotCard name="allow-lists" empty={sw("settings.channels.allowEmpty")} /> : stub("whatsapp-allow-heading")) },
    { id: "channels.whatsapp-groups", anchor: "whatsapp-groups-heading", simple: isSimpleCard("channels.whatsapp-groups"), group: live ? "channels.whatsapp-access" : undefined, render: () => (live ? <SlotCard name="whatsapp-groups" empty={sw("settings.channels.groupsEmpty")} /> : stub("whatsapp-groups-heading")) },
  ];
}

export function ChannelsPageBody({ mode, desktop, cloud, anchor }: Pick<SettingsPageProps, "mode" | "desktop" | "cloud"> & { anchor?: string | null }) {
  return <AdvancedHost><PageCards cards={channelsCards({ desktop, cloud, mode, anchor })} mode={mode} /></AdvancedHost>;
}

function MessagingAppRow({ app, reading, arrival, anchor, openStorage, children }: { app: Channel; reading?: ChannelReading; arrival: boolean; anchor: string; openStorage: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(arrival);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { if (arrival) setOpen(true); }, [arrival]);
  useEffect(() => { if (open) panel.current?.querySelector<HTMLElement>("[data-channel-recovery]:not([disabled])")?.focus(); }, [open]);
  const name = APP_NAMES[app];
  const logo = APP_MARKS[app];
  return <div>
    <SetRow icon={MessageCircle} mark={logo && <RowMark><img src={logo} alt="" className="size-[22px] object-contain" /></RowMark>}
      title={name} needs={reading?.attention} text={<>
        {reading?.connected === null ? t("ux.face-g6a.apps.unchecked") : !reading?.attention && reading?.detail}
        <AdvancedSlotTarget name={`${app}-warnings`} className="empty:hidden" />
      </>} actions={<>
        {reading?.ingressWriteFailed && <Button onClick={openStorage}>{t("settings.l1.card.backups.storage")}</Button>}
        {reading?.review && <Button onClick={() => { setOpen(true); reading.review?.(); }}>{sw("settings.skills.review")}</Button>}
        <Button {...(!open ? landing(anchor) : {})} aria-expanded={open} aria-label={`${sw(reading?.manage ? "settings.apps.manage" : "settings.channels.setup")} ${name}`}
          onClick={() => setOpen(!open)}>{sw(reading?.manage ? "settings.apps.manage" : "settings.channels.setup")}</Button>
      </>} />
    <div ref={panel} hidden={!open} className="px-4 pb-4">{children}</div>
  </div>;
}

function DesktopMessaging({ mode, desktop, cloud, anchor, remoteBotId }: SettingsPageProps & { remoteBotId: string | null }) {
  const { dispatch } = useStore();
  const [readings, setReadings] = useState<Partial<Record<Channel, ChannelReading>>>({});
  const readers = useMemo<Readers>(() => Object.fromEntries(Object.keys(APP_NAMES).map(name => [name, (next: ChannelReading) => {
    const app = name as Channel;
    setReadings(current => {
      const previous = current[app];
      return previous?.connected === next.connected && previous.manage === next.manage && previous.detail === next.detail &&
        previous.attention === next.attention && previous.ingressWriteFailed === next.ingressWriteFailed && previous.review === next.review
        ? current : { ...current, [app]: next };
    });
  }])), []);
  const cards = channelsCards({ mode, desktop, cloud, anchor, readers });
  const apps = cards.filter(card => Object.hasOwn(APP_NAMES, card.id.slice("channels.".length)));
  const advanced = cards.filter(card => card.id.endsWith("-setup"));
  const channels = Object.keys(APP_NAMES) as Channel[];
  const list = new Intl.ListFormat(localeCode(), { style: "long", type: "conjunction" });
  const active = channels.filter(app => readings[app]?.connected === true && !readings[app]?.attention).map(app => APP_NAMES[app]);
  const inactive = channels.filter(app => readings[app]?.connected === false && !readings[app]?.attention).map(app => APP_NAMES[app]);
  const unchecked = channels.filter(app => readings[app]?.connected === null).map(app => APP_NAMES[app]);
  const attention = channels.filter(app => readings[app]?.attention).map(app => APP_NAMES[app]);
  const connected = active.length ? sw("settings.channels.statusOn", { apps: list.format(active) }) : undefined;
  const disconnected = inactive.length ? sw("settings.channels.statusOff", { apps: list.format(inactive) }) : undefined;
  return <AdvancedHost>
    {attention.length > 0
      ? <Notice tone="warn" title={t("plugins.catalog.attention")} text={list.format(attention)}>
          {unchecked.length > 0 && <p className="lk-meta">{t("ux.face-g6a.apps.unchecked")} · {list.format(unchecked)}</p>}
        </Notice>
      : unchecked.length > 0
        ? <Notice tone="warn" title={t("ux.face-g6a.apps.unchecked")} text={list.format(unchecked)} />
        : connected || disconnected
          ? <Notice icon={MessageCircle} tone={connected ? "ok" : undefined} title={connected ?? disconnected} text={connected ? disconnected : undefined} />
          : <StateBlock icon={MessageCircle} checking title={sw("settings.models.checking")} />}
    <RemoteControlNotice key={remoteBotId} botId={remoteBotId ?? undefined} place={remoteBotId ? undefined : "messaging"} anchor={remoteBotId ? REMOTE_CONTROL_ANCHOR : undefined} />
    <SetGroup title={sw("settings.channels.apps")}>
      <PageCards cards={apps.map(card => {
        const app = card.id.slice("channels.".length) as Channel;
        return { ...card, render: () => <MessagingAppRow app={app} reading={readings[app]} anchor={card.anchor}
          openStorage={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups", anchor: "storage-heading" })}
          arrival={card.anchor === anchor || (mode === "advanced" && `${app}-app-setup-heading` === anchor)}>{card.render()}</MessagingAppRow> };
      })} mode={mode} />
    </SetGroup>
    <SetGroup title={APP_NAMES.whatsapp}>
      <AdvancedSlotTarget name="whatsapp-mode" className="contents" />
      <SetFold id="whatsapp-allow-heading" title={sw("settings.channels.contacts")} holds={["whatsapp-allow-heading"]} arrival={anchor}>
        <SlotCard name="allow-lists" empty={sw("settings.channels.allowEmpty")} />
      </SetFold>
      <SetFold id="whatsapp-groups-heading" title={sw("whatsapp.groups.title")} holds={["whatsapp-groups-heading"]} arrival={anchor}>
        <SlotCard name="whatsapp-groups" empty={sw("settings.channels.groupsEmpty")} />
      </SetFold>
      <AdvancedSlotTarget name="whatsapp-options" className="contents" />
      <AdvancedSlotTarget name="whatsapp-feedback" className="empty:hidden px-4 py-2" />
    </SetGroup>
    <SetGroup title={sw("settings.channels.email")}>
      <SetRow title={t("settings.l1.card.connections.bot-email")} icon={Mail}
        onOpen={() => dispatch({ type: "toggleAppSettings", open: true, section: "connections", anchor: "bot-email-heading" })} />
    </SetGroup>
    <PageCards cards={advanced} mode={mode} />
  </AdvancedHost>;
}

export default function ChannelsPage(props: SettingsPageProps) {
  const { state } = useStore();
  // Landing clears the anchor while the visit is still scoped to the bot.
  const [remoteBotId] = useState(() => props.anchor === REMOTE_CONTROL_ANCHOR ? state.settingsBotId ?? null : null);
  if (props.page === "messaging" && !props.cloud && newSettingsPages(props.desktop)) return <DesktopMessaging {...props} remoteBotId={remoteBotId} />;
  return <>
    {remoteBotId && <RemoteControlNotice botId={remoteBotId} anchor={REMOTE_CONTROL_ANCHOR} />}
    <ChannelsPageBody {...props} />
  </>;
}
