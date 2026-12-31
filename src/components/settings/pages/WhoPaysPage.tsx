// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Wallet } from "lucide-react";
import { useStore } from "@/state/store";
import { browsableBots } from "@/lib/settings-shell-bots";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { nameConnections, payerOf } from "@/lib/provider-model-picker";
import { ownModelChats, ownModelLine } from "../../BotModelRows";
import { botInstances, modelChip } from "../../ModelChip";
import { PageCards } from "../PageCards";
import { WhoPaysPlanStatus } from "../WhoPaysPlanStatus";
import { NewBotEffortRow } from "../rows/BotRows";
import { SetGroup, SetRow } from "../SettingRows";
import { StateBlock } from "../StateBlock";
import { useAccounts } from "../use-accounts";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";

export default function WhoPaysPage(props: SettingsPageProps) {
  return deviceGate(modelsLive(props), "who-pays-heading", () => <BotPayers {...props} />);
}

function BotPayers({ mode }: SettingsPageProps) {
  const { state, dispatch } = useStore();
  const { accounts, connections, settled } = useAccounts();
  const named = nameConnections(connections ?? [], state.config?.modelConnections);
  const rows = browsableBots(state.bots).map(bot => {
    const instances = botInstances(state.instances, bot);
    const selection = bot.modelSelection;
    const chip = modelChip(selection, instances, named);
    const payer = payerOf(selection, instances, named);
    const unknown = payer === "through" || payer === "unknown" || !chip.pays;
    const refused = named.some(row => row.id === selection.connectionId && row.keyRejected);
    const chats = ownModelChats(bot);
    const text = [unknown && sw("settings.ai.payerUnknown"), (!unknown || payer === "through") && chip.pays,
      refused && sw("settings.ai.refused"), chats && ownModelLine(chats)].filter(Boolean).join(" · ");
    return { bot, chip, text, payer, attention: unknown || refused };
  });
  const missing = rows.find(row => row.attention);
  return <>
    <WhoPaysPlanStatus accounts={accounts} connections={connections ?? []} bots={rows.map(({ bot }) => bot)}>
      <StateBlock icon={Wallet} checking={connections === undefined} tone={missing ? "warn" : undefined}
        title={connections === undefined ? sw("settings.models.checking") : missing ? sw("settings.ai.unclear", { name: missing.bot.name })
          : rows.length && settled && rows.every(row => row.payer !== "local") ? sw("settings.ai.allPaid") : sw("settings.home.allBots", { n: rows.length })}
        text={rows.length ? sw("settings.ai.botModel") : undefined} />
    </WhoPaysPlanStatus>
    <PageCards mode={mode} cards={[
      { id: "whoPays.bots", anchor: "who-pays-heading", simple: true, render: () => (
        <div tabIndex={-1} data-setting-control="who-pays-heading">
          <SetGroup title={sw("settings.menu.bots")}>
            {rows.map(({ bot, chip, text }) => <div key={bot.id} data-payer-bot={bot.id}>
              <SetRow title={bot.name} text={text} value={chip.label}
                onOpen={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "model" } })} />
            </div>)}
          </SetGroup>
        </div>
      ) },
      aiCard("botDefaults.new-bot-effort", () => <NewBotEffortRow />),
    ]} />
  </>;
}
