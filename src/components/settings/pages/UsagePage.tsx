// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Usage (SETTINGS-LOCKED-1019.md 3.16): what your bots used this month. Six cards, each its own registry entry: this month by
// bot, learning, learning limit, spend notice, by routine, then account usage. Simple filters this shared order using the
// existing manifest. Every surface shows usage live; the learning limit is edited on the computer.
import { Coins } from "lucide-react";
import { useStore } from "@/state/store";
import { monthUsageRows } from "@/lib/usage";
import { sw } from "@/lib/settings-words";
import { StateBlock } from "../StateBlock";
import { Button } from "../../ui/Button";
// Every surface shows usage. The learning limit is edited on the computer.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { LearningLimitCard } from "../../LearningLimitCard";
import { PlanUsageCard } from "../../PlanUsageCard";
import { SpendLimitCard } from "../../SpendLimitCard";
import { UsageByBotCard, UsageByRoutineCard, UsageLearningCard } from "../../UsageSection";
import { modelsLive } from "./ModelsPage";
import { PageCards } from "../PageCards";

/** The cards of Usage, in page order. `memory.limit` moved here from Memory and keeps its id and its anchor. */
export function usageCards(): SettingsPageCard[] {
  return [
    { id: "usage.by-bot", anchor: "usage-heading", simple: isSimpleCard("usage.by-bot"), render: () => <UsageByBotCard /> },
    { id: "usage.learning", anchor: "usage-learning-heading", simple: isSimpleCard("usage.learning"), render: () => <UsageLearningCard /> },
    { id: "memory.limit", anchor: "memory-limit-heading", simple: isSimpleCard("memory.limit"), render: () => <LearningLimitCard /> },
    { id: "usage.spend-limit", anchor: "spend-limit-heading", simple: isSimpleCard("usage.spend-limit"), render: () => <SpendLimitCard /> },
    { id: "usage.by-routine", anchor: "usage-by-routine-heading", simple: isSimpleCard("usage.by-routine"), render: () => <div data-setting-control="usage-by-routine-heading"><UsageByRoutineCard /></div> },
    { id: "usage.account", anchor: "plan-usage-heading", simple: isSimpleCard("usage.account"), render: () => <PlanUsageCard /> },
  ];
}

export default function UsagePage(props: SettingsPageProps) {
  const { mode } = props;
  const { state, dispatch } = useStore();
  const replies = monthUsageRows(state.bots.filter(bot => !bot.hidden)).reduce((count, row) => count + row.replies, 0);
  return <>
    <StateBlock icon={Coins} title={replies ? sw("settings.ai.month", { n: replies }) : sw("settings.l6.usage.empty")}
      primary={modelsLive(props) && <Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "whoPays" })}>{sw("settings.ai.whoPays")}</Button>} />
    <PageCards cards={usageCards()} mode={mode} />
  </>;
}
