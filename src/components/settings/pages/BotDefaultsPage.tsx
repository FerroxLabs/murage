// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { useEmailStatus } from "@/lib/bot-email";
import { t } from "@/lib/i18n";
import { botSettingsWord } from "../bot-settings-words";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { ownerBotPermissions, permissionModeOf } from "@/lib/permission-mode";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { useId, useState, type ReactNode } from "react";
import { AllBotsFileDisplay } from "../../FileDisplayChoices";
import { HouseRulesSettings } from "../../HouseRulesSettings";
import { HiddenBotsSettings } from "../../HiddenBotsSettings";
import { ProjectAutonomySetting } from "../../ProjectAutonomySetting";
import { ROOM_ROUTING_COPY, RoomRoutingSettings } from "../../RoomRoutingSettings";
import { RoomTurnTimeoutSettings } from "../../RoomTurnTimeoutSettings";
import { StarterProfiles } from "../../StarterProfiles";
import { Card, Switch } from "../../SettingsPrimitives";
import { Anchor } from "../../SettingsAnchor";
import { useShowToolCalls } from "../../SettingsSearchResults";
import { Button } from "../../ui/Button";
import { BotFaces } from "../../ui/BotFace";
import { PageCards } from "../PageCards";
import { landing, SetFold, SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";

function ToolCalls() {
  const { enabled, saving, error, toggle } = useShowToolCalls();
  const label = sw("settings.l1.card.botDefaults.tool-calls");
  return <SetRow title={label} actions={<Switch className="settings-switch" {...landing("tool-calls-heading")} checked={enabled}
    disabled={saving} aria-label={label} onClick={() => void toggle()} />}>
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
  </SetRow>;
}

function AskBeforeSending() {
  const { state, dispatch } = useStore();
  const bots = state.bots.filter(bot => !bot.hidden);
  const higher = bots.filter(bot => permissionModeOf(ownerBotPermissions(bot, state.bots, state.config?.newBots?.permissionLevel)) !== "ask");
  const [choose, setChoose] = useState(false);
  const region = useId();
  const links = (items: typeof bots) => <div className="flex flex-wrap gap-2">
    {items.map(bot => <Button key={bot.id} onClick={() => dispatch({
      type: "toggleSettings", open: true, botId: bot.id, intent: { section: "permissions", anchor: "bot-setting-level" },
    })}>{bot.name}</Button>)}
  </div>;
  if (!state.hydrated || !bots.length) return null;
  return <SetGroup title={sw("settings.lookc.rules.ask")}>
    <SetRow title={sw("settings.lookc.rules.ask")} text={sw("settings.lookc.rules.askCount", { ask: bots.length - higher.length, total: bots.length })} />
    <SetRow title={sw("settings.lookc.rules.askLess")} text={sw("settings.lookc.rules.askLessNote")} actions={
      <Button aria-expanded={choose} aria-controls={region} onClick={() => setChoose(!choose)}>{sw("settings.chrome.bot")}</Button>
    }><div id={region} hidden={!choose}>{choose && links(bots)}</div></SetRow>
    {higher.length > 0 && <SetFold title={sw("settings.lookc.rules.higher")} value={<span className="flex items-center gap-2"><BotFaces bots={higher} max={3} />{higher.length.toLocaleString()}</span>}>{links(higher)}</SetFold>}
  </SetGroup>;
}

function NewBots({ card, anchor }: { card: SettingsPageCard; anchor: string | null }) {
  const { dispatch } = useStore();
  return <SetGroup title={sw("settings.lookc.rules.newBots")}>
    <SetRow title={sw("settings.models.effort")} actions={<Button onClick={() => dispatch({
      type: "toggleAppSettings", open: true, section: "whoPays", anchor: "new-bot-effort-heading",
    })}>{sw("memorySettings.show")}</Button>} />
    <Anchor id={card.anchor}><SetFold title={sw("settings.l1.card.botDefaults.starter-profiles")} value={sw("memorySettings.show")} arrival={anchor} holds={[card.anchor]} retainOnClose>{card.render()}</SetFold></Anchor>
  </SetGroup>;
}

export function botDefaultsCards({ desktop, anchor }: Pick<SettingsPageProps, "desktop"> & Partial<Pick<SettingsPageProps, "anchor">>): SettingsPageCard[] {
  const card = (name: string, anchor: string, render: () => ReactNode): SettingsPageCard => ({
    id: `botDefaults.${name}`, anchor, simple: isSimpleCard(`botDefaults.${name}`), render: () => deviceGate(desktop, anchor, render),
  });
  return [
    card("house-rules", "house-rules-heading", () => <HouseRulesSettings rows anchor={anchor} />),
    card("file-display", "file-display-heading", () => <AllBotsFileDisplay row />),
    card("tool-calls", "tool-calls-heading", () => <ToolCalls />),
    card("starter-profiles", "starter-profiles-heading", () => <StarterProfiles />),
    card("project-autonomy", "project-autonomy-heading", () => <ProjectAutonomySetting />),
    card("room-routing", "room-routing-label", () => <Card title={ROOM_ROUTING_COPY.title} subtitle={ROOM_ROUTING_COPY.subtitle}><RoomRoutingSettings /></Card>),
    card("channel-turns", "room-turn-timeout", () => (
      <Card title={sw("settings.lookc.rules.channels")}><RoomTurnTimeoutSettings /></Card>
    )),
    card("hidden-bots", "hidden-bots-heading", () => <HiddenBotsSettings />),
  ];
}

function BotEmailRules() {
  const status = useEmailStatus();
  const rows = status.kind === "on" && !status.view.unavailable && !status.view.staleNote ? status.view.rows : undefined;
  if (status.kind !== "off" && !rows) return null;
  const count = rows?.filter(row => row.section === "bot" && row.address).length;
  return <SetRow id="bot-email-rules-heading" title={botSettingsWord("emailRules")} value={count || t("projects.sheet.none")} />;
}

export default function BotDefaultsPage({ mode, desktop, anchor, cloud }: SettingsPageProps) {
  const cards = botDefaultsCards({ desktop, anchor });
  return <>
    {desktop === true && <>
      <SetGroup title={sw("settings.section.houseRules")}>
        {cards.slice(0, 3).map(card => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>)}
      </SetGroup>
      <AskBeforeSending />
      <NewBots card={cards[3]!} anchor={anchor} />
    </>}
    <PageCards cards={desktop === true ? cards.slice(4) : cards} mode={mode} />
    {desktop === true && !cloud && <BotEmailRules />}
  </>;
}
