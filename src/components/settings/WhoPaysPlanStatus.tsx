// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState, type ReactNode } from "react";
import { Wallet } from "lucide-react";
import { localeCode, t } from "@/lib/i18n";
import { readPlanUsage } from "@/lib/plan-usage-read";
import {
  currentPlanWindows, planClock, planDuration, planNow, planResetWhen, signInPlanReset,
  type PlanClock, type PlanUsageReport,
} from "@/lib/plan-usage-view";
import { payerOf } from "@/lib/provider-model-picker";
import { accountOfBot, type SettingsAccount } from "@/lib/settings-accounts";
import { sw } from "@/lib/settings-words";
import { api, useStore, type Bot } from "@/state/store";
import type { PublicProviderConnection } from "../../../shared/provider-connections";
import { botInstances } from "../ModelChip";
import { Button } from "../ui/Button";
import { AccountReliefAction } from "./AccountReliefAction";
import { StateBlock } from "./StateBlock";

interface WhoPaysPlanStatusProps {
  accounts: readonly SettingsAccount[];
  connections: readonly PublicProviderConnection[];
  bots: readonly Bot[];
  children: ReactNode;
}

export function WhoPaysPlanStatus({ accounts, connections, bots, children }: WhoPaysPlanStatusProps) {
  const { state, dispatch } = useStore();
  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const plans = bots.flatMap((bot) => {
    const selection = bot.modelSelection;
    if (payerOf(selection, botInstances(state.instances, bot), connections) !== "subscription") return [];
    const account = accountsById.get(accountOfBot(selection, state.instances, connections) ?? "");
    return account ? [{ bot, account }] : [];
  });
  const hasEnginePlans = plans.some(({ account }) => account.engines.length > 0);
  const [reading, setReading] = useState<{ report: PlanUsageReport; clock: PlanClock }>();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!hasEnginePlans) return;
    const controller = new AbortController();
    void readPlanUsage(api, (report, started) => {
      setReading({ report, clock: planClock(report, Date.now(), started) });
    }, controller.signal).catch(() => { if (!controller.signal.aborted) setReading(undefined); });
    return () => controller.abort();
  }, [hasEnginePlans]);
  useEffect(() => {
    if (!plans.length) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [plans.length]);
  const now = reading ? planNow(reading.clock, performance.now()) : Date.now();
  const counts = new Map<string, number>();
  for (const bot of bots) counts.set(bot.name, (counts.get(bot.name) ?? 0) + 1);
  const attention = plans.flatMap<{ bot: Bot; account: SettingsAccount; reason: "signIn" | "limit"; until: number | null }>(({ bot, account }) => {
    if (account.signIn) return [{ bot, account, reason: "signIn" as const, until: null }];
    const signIn = account.connections[0]?.signIn;
    const pause = signInPlanReset(signIn, now);
    if (pause !== undefined) return [{ bot, account, reason: "limit" as const, until: pause }];
    const rows = reading?.report.accounts.filter((row) =>
      account.engines.some((engine) => engine.instanceId === row.instanceId)
        && (row.bot === null || (row.bot === bot.name && counts.get(bot.name) === 1))) ?? [];
    const windows = rows.flatMap((row) => currentPlanWindows(row, now));
    const reached = windows.find((window) => window.limitReached);
    return reached ? [{ bot, account, reason: "limit" as const, until: reached.resetsAt }] : [];
  });
  if (!attention.length) return children;
  const signIn = attention.find((row) => row.reason === "signIn");
  const title = sw("settings.usagePage.plansNeedAttention");
  const list = new Intl.ListFormat(localeCode(), { type: "conjunction" });
  const groups = new Map<string, { account: SettingsAccount; bots: string[]; reason: string }>();
  for (const entry of attention) {
    const reset = entry.until === null ? t("settings.l6.usage.plan.resetUnknown") : t("settings.l6.usage.plan.resetsIn", {
      time: planDuration(entry.until - now),
      when: planResetWhen(entry.until, now, reading?.clock.uncertain ?? true),
    });
    const reason = entry.reason === "signIn" ? entry.account.fix?.name ?? sw("settings.route.fix.signIn")
      : `${t("settings.l6.usage.plan.limitReached")} ${reset}`;
    const key = JSON.stringify([entry.account.id, reason]);
    const group = groups.get(key);
    if (group) group.bots.push(entry.bot.name);
    else groups.set(key, { account: entry.account, bots: [entry.bot.name], reason });
  }
  return <StateBlock icon={Wallet} tone="warn" title={title}
    primary={signIn ? <Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "subscriptions", anchor: "signin-heading" })}>
      {signIn.account.fix?.name ?? sw("settings.route.fix.signIn")}
    </Button> : <AccountReliefAction label={sw("settings.usagePage.anotherAccountAnswers")} bots={attention.map(({ bot }) => bot)} />}>
    <ul className="mt-3 space-y-2 text-[13px] text-ink-secondary">
      {[...groups.values()].map(({ account, bots: names, reason }) => <li className="break-words" key={JSON.stringify([account.id, reason])}>
        {sw("settings.usagePage.defaultPlan", { names: list.format(names), account: account.name })} {reason}
      </li>)}
    </ul>
  </StateBlock>;
}
