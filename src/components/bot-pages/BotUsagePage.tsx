// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings v10 B0: moved out of SettingsPanel.tsx verbatim (behaviour unchanged).
import { useStore, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { usageCaption } from "@/lib/usage-card";
import { botUsage, cachedInput, cachedKnown, formatTokens, formatUsd, freshTokens, hasFiniteCost, monthUsageRows } from "@/lib/usage";
import { usageReport, type UsageReportLine } from "@/lib/usage-report";
import { findTask } from "@/lib/task-window";
import { sw } from "@/lib/settings-words";
import { useBotSettingsNavigation } from "../bot-settings-drafts";
import { SettingsSection } from "./section";
import type { BotPanelCtx } from "./context";

/** What stands behind the open chat's figures: whether they are the last reply's, and what "cached" is. */
const CHAT_NOTES: Partial<Record<UsageReportLine["id"], string>> = {
  stale: "settings.usage.chatWorking", "cache-note": "settings.usage.chatCached", "no-cache": "settings.usage.chatNoCache",
};

/** What this bot has spent across its tasks, or in the open chat alone. Cost is captioned by how the
 * engine is billed — on a subscription the figure is an equivalent. */
function BotUsageCard({ bot, chat }: { bot: Bot; chat?: boolean }) {
  const { state, dispatch } = useStore();
  const navigate = useBotSettingsNavigation();
  const usage = chat ? findTask(bot, bot.threadId)?.usage : botUsage(bot);
  const instance = state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId);
  if (!usage || usage.turns === 0) return null;
  const billing = instance?.snapshot.billing;
  const month = chat ? undefined : monthUsageRows([bot])[0];
  return (
    <div data-usage-chat={chat ? "" : undefined} className="rounded-xl bg-card p-4">
      <div className="flex items-baseline justify-between">
        <div className="text-[15px] font-medium text-ink">{chat ? sw("settings.usage.thisChat") : t("usageCard.title")}</div>
        {!chat && <button
          onClick={() => navigate(() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" }))}
          className="text-[12px] text-ink-secondary hover:text-ink"
        >
          {t("usageCard.allBots")}
        </button>}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-3 text-[13px]">
        <div>
          <div className="text-[11.5px] uppercase tracking-wide text-ink-secondary">{t("usageCard.colTurns")}</div>
          <div className="mt-0.5 tabular-nums text-ink">{usage.turns}</div>
        </div>
        <div>
          <div className="text-[11.5px] uppercase tracking-wide text-ink-secondary">{t("usageCard.colTokens")}</div>
          <div className="mt-0.5 tabular-nums text-ink">{formatTokens(freshTokens(usage))}</div>
        </div>
        <div>
          <div className="text-[11.5px] uppercase tracking-wide text-ink-secondary">{t("usageCard.colCost")}</div>
          <div className="mt-0.5 tabular-nums text-ink">{hasFiniteCost(usage.costUsd) ? formatUsd(usage.costUsd) : t("usageCard.unknown")}</div>
        </div>
      </div>
      {/* The arithmetic behind the figure, as text: a tooltip is out of reach for a keyboard, a finger and a screen reader. */}
      <div data-usage-breakdown className="mt-2 text-[12px] tabular-nums text-ink-secondary">
        {cachedKnown(usage)
          ? sw("settings.usage.breakdownCached", { input: formatTokens(usage.input), cached: formatTokens(cachedInput(usage)), output: formatTokens(usage.output) })
          : sw("settings.usage.breakdown", { input: formatTokens(usage.input), output: formatTokens(usage.output) })}
      </div>
      <div className="mt-1 text-[12px] text-ink-secondary">
        {hasFiniteCost(usage.costUsd) ? t("usageCard.costLine", { caption: usageCaption(billing) }) : t("usageCard.unpriced")}
      </div>
      {month && <div data-usage-month className="mt-1 text-[12px] text-ink-secondary">{sw("settings.usage.botMonth", { replies: month.replies, tokens: formatTokens(month.tokens) })}</div>}
      {chat && usageReport(usage, { billing, busy: bot.busy, activity: bot.activity }).map(({ id }) => CHAT_NOTES[id] && (
        <p key={id} className="mt-1 text-[12px] text-ink-secondary">{sw(CHAT_NOTES[id])}</p>
      ))}
    </div>
  );
}

export function UsagePart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section } = ctx;
  return (
    <>
          <SettingsSection id="usage" active={section}>
          <div id="bot-setting-usage" data-setting="bot.usage.usage" className="space-y-4"><BotUsageCard bot={bot} chat /><BotUsageCard bot={bot} />
          {botUsage(bot).turns === 0 && <p className="text-[13px] text-ink-secondary">{t("usageCard.empty")}</p>}</div>
          </SettingsSection>
    </>
  );
}
