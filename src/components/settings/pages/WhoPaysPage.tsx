// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Wallet } from "lucide-react";
import { useStore } from "@/state/store";
import { browsableBots } from "@/lib/settings-shell-bots";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { accountOfBot } from "@/lib/settings-accounts";
import { nameConnections, payerOf } from "@/lib/provider-model-picker";
import { BotAvatar } from "../../Avatar";
import { botInstances, modelChip } from "../../ModelChip";
import { AccountMark } from "../ModelAccounts";
import { PageCards } from "../PageCards";
import { WhoPaysPlanStatus } from "../WhoPaysPlanStatus";
import { NewBotEffortRow } from "../rows/BotRows";
import { RowMark, SetGroup, SetRow } from "../SettingRows";
import { StateBlock } from "../StateBlock";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";
import { NewBotPayerRow, ProblemButton } from "../SettingsProblemRows";
import { cannotAnswer, SettingsProblemsScope, useSettingsProblems } from "../settings-problems";

export default function WhoPaysPage(props: SettingsPageProps) {
  return deviceGate(modelsLive(props), "who-pays-heading", () => <SettingsProblemsScope><BotPayers {...props} /></SettingsProblemsScope>);
}

function BotPayers({ mode }: SettingsPageProps) {
  const { state, dispatch } = useStore();
  const { reading: { accounts, connections, settled }, botProblems, keptChats } = useSettingsProblems()!;
  const named = nameConnections(connections ?? [], state.config?.modelConnections);
  const rows = browsableBots(state.bots).map(bot => {
    const instances = botInstances(state.instances, bot);
    const selection = bot.modelSelection;
    const chip = modelChip(selection, instances, named);
    const payer = payerOf(selection, instances, named);
    const unknown = payer === "through" || payer === "unknown" || !chip.pays;
    const refused = named.some(row => row.id === selection.connectionId && row.keyRejected);
    const keeps = keptChats(bot);
    const text = [unknown && sw("settings.ai.payerUnknown"), (!unknown || payer === "through") && chip.pays,
      refused && sw("settings.ai.refused"), keeps].filter(Boolean).join(" · ");
    const id = accountOfBot(selection, instances, connections ?? []);
    const account = unknown ? undefined : accounts.find(each => each.id === id && (each.payer === payer || (payer === "local" && each.id === "computer")));
    return { bot, chip, text, payer, account, attention: unknown || refused };
  });
  const missing = rows.find(row => row.attention || botProblems.has(row.bot.id));
  const known = rows.filter(row => row.account);
  const accountsWithBots = accounts.filter(account => known.some(row => row.account === account));
  const botRow = ({ bot, chip, text }: typeof rows[number]) => {
    const problem = botProblems.get(bot.id);
    return <div key={bot.id} data-payer-bot={bot.id}>
      <SetRow mark={<span aria-hidden="true"><BotAvatar bot={bot} size={32} /></span>} title={bot.name} text={[text, problem && cannotAnswer(problem)].filter(Boolean).join(" · ")}
        value={<span className="break-words">{chip.label}</span>} actions={problem ? <ProblemButton problem={problem} bot={bot} header /> : undefined}
        onOpen={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "model" } })} />
    </div>;
  };
  return <>
    <WhoPaysPlanStatus accounts={accounts} connections={connections ?? []} bots={rows.map(({ bot }) => bot)}>
      <StateBlock icon={Wallet} checking={connections === undefined} tone={missing ? "warn" : undefined}
        title={connections === undefined ? sw("settings.models.checking") : missing ? sw("settings.ai.unclear", { name: missing.bot.name })
          : rows.length === 0 ? sw("settings.browse.noBots") : settled && rows.every(row => row.payer !== "local") ? sw("settings.ai.allPaid") : sw("settings.home.allBots", { n: rows.length })}
        text={rows.length ? sw("settings.ai.botModel") : undefined} />
    </WhoPaysPlanStatus>
    <PageCards mode={mode} cards={[
      { id: "whoPays.bots", anchor: "who-pays-heading", simple: true, render: () => (
        <div tabIndex={-1} data-setting-control="who-pays-heading" className="space-y-4">
          <SetGroup title={sw("settings.menu.bots")}><NewBotPayerRow /></SetGroup>
          {accountsWithBots.map(account => <section key={account.id} className="lk-card divide-y divide-hairline">
            <h2 className="flex items-center gap-2 break-all px-4 py-2 text-[14px] font-semibold">
              <RowMark><AccountMark account={account} /></RowMark>{account.name}
            </h2>
            {known.filter(row => row.account === account).map(botRow)}
          </section>)}
          {rows.some(row => !row.account) && <SetGroup title={sw("settings.menu.bots")}>{rows.filter(row => !row.account).map(botRow)}</SetGroup>}
        </div>
      ) },
      aiCard("botDefaults.new-bot-effort", () => <NewBotEffortRow />),
    ]} />
  </>;
}
