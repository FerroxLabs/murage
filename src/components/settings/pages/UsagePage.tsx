// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { accountOfBot, type SettingsAccount } from "@/lib/settings-accounts";
import { payerOf } from "@/lib/provider-model-picker";
import { planRowFor, signInPlanReset } from "@/lib/plan-usage-view";
import { HEADS_UP_PERCENT, formatDollars } from "@/lib/spend-meter";
import { spendCard, TODAY_RUNS_HELD } from "@/lib/today-detail";
import { monthCountingStart, monthUsageRows } from "@/lib/usage";
import { normalizeSettingsSection, settingsPageLabel, type AppSettingsSection } from "@/lib/settings-sections";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { useStore } from "@/state/store";
import { serviceIdentity } from "../../../../shared/provider-service";
import { LearningLimitCard } from "../../LearningLimitCard";
import { botInstances } from "../../ModelChip";
import { PlanUsageCard } from "../../PlanUsageCard";
import { FluxMark } from "../../ProviderIcons";
import { SpendLimitCard, SpendLimitEditor } from "../../SpendLimitCard";
import { monthLine, useMonthReading } from "../../today/MonthCard";
import { asOfLine } from "../../today/MonthCardView";
import "../../today/today-cards.css";
import "../usage-look.css";
import { SettingsCard } from "../../ui/SettingsCard";
import { UsageByBotCard, UsageByRoutineCard, UsageLearningCard } from "../../UsageSection";
import { PageCards } from "../PageCards";
import { AccountReliefAction } from "../AccountReliefAction";
import { AccountMark } from "../ModelAccounts";
import { RowMark } from "../SettingRows";
import { useAccounts } from "../use-accounts";
import { modelsLive } from "./ModelsPage";

type Month = ReturnType<typeof useMonthReading>;
const words = (key: string, values?: Record<string, string | number>) => sw(`settings.usagePage.${key}`, values);
const date = (at: number) => new Intl.DateTimeFormat(localeCode(), { month: "long", day: "numeric" }).format(at);
const number = (value: number) => new Intl.NumberFormat(localeCode(), { maximumFractionDigits: 2 }).format(value);
const calendarDay = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());

function fluxPeriod(total: Month["total"], now: number) {
  return total.state === "ok" && Date.parse(total.asOf) <= now && now < Date.parse(total.resetsAt) ? total : null;
}

function fluxLine({ total, state, pause }: Month, now: number) {
  if (total.state !== "ok") return monthLine(total, state, pause?.capability === "on");
  if (!fluxPeriod(total, now)) return words("fluxOld", { amount: formatDollars(total.spentUsd), date: date(Date.parse(total.asOf)) });
  return state.limitUsd === null ? words("fluxNoLimit", { amount: formatDollars(total.spentUsd) })
    : words("fluxUsed", { amount: formatDollars(total.spentUsd), limit: formatDollars(state.limitUsd) });
}

function FluxLimitRow({ month, now, percent }: { month: Month; now: number; percent: number | null }) {
  const label = words("fluxLimit");
  const line = fluxLine(month, now);
  return (
    <div className="settings-limit-account text-[13px]">
      <strong className="flex items-center gap-2 font-semibold"><RowMark><FluxMark /></RowMark>Flux Router</strong>
      <div className="space-y-2">
        <p className="text-ink-secondary">{line}</p>
        {percent !== null && (
          <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)} aria-valuetext={line} className="meter-track h-2 overflow-hidden rounded">
            <div className={`h-full ${percent >= HEADS_UP_PERCENT ? "bg-accent" : "bg-ink-secondary"}`} style={{ width: `${Math.min(100, percent)}%` }} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="lk-btn" onClick={() => document.getElementById("monthly-limit")?.focus()}>{words(month.state.limitUsd === null ? "setLimit" : "editLimit")}</button>
          {month.total.state === "ok" && <p className="text-ink-secondary">{asOfLine(month.total)}</p>}
        </div>
      </div>
    </div>
  );
}

function planSource(account: SettingsAccount) {
  const engine = account.engines[0]?.driverKind;
  return words(engine === "codex" ? "sourceCodex" : engine === "claudeAgent" || engine === "claude" ? "sourceClaude" : "sourceObserved");
}

function keyProvider(account: SettingsAccount) {
  const service = serviceIdentity({ engine: account.engines[0]?.driverKind,
    connection: account.connections[0] && { preset: account.connections[0].preset } });
  return service?.account === "own-key" ? service.name : null;
}

function planSignedIn(account: SettingsAccount) {
  return account.engines.some((engine) => engine.snapshot.authenticated === true)
    || account.connections.some((connection) => connection.enabled && connection.signIn?.state === "connected");
}

function planAvailable(account: SettingsAccount, now: number) {
  return account.ready && planSignedIn(account) && signInPlanReset(account.connections[0]?.signIn, now) === undefined;
}

/** Dated bars are routine runs only. The month counters do not contain dates per reply. */
function RoutineDays({ now }: { now: number }) {
  const { state } = useStore();
  const runs = state.routineRuns;
  const card = spendCard(runs, now);
  const days = card.state === "ok" ? card.days : [];
  const top = Math.max(1, ...days.filter((day) => day.kind !== "uncovered").map((day) => day.runs));
  const before = days.slice(0, -1).filter((day) => day.kind !== "uncovered").map((day) => day.runs).sort((a, b) => a - b);
  const typical = before.length === 6 ? (before[2]! + before[3]!) / 2 : null;
  const weekday = new Intl.DateTimeFormat(localeCode(), { weekday: "short" });
  return (
    <SettingsCard title={words("routineDays")}>
      {card.state === "ok" ? <>
        <div className="t-bars" role="img" aria-label={t("ux.l2a.today.runCost.bars", { list: days.map((day) =>
          `${weekday.format(day.start)} ${day.kind === "uncovered" ? words("unknown") : number(day.runs)}`).join(", ") })}>
          {days.map((day) => <div key={day.start} className="t-bar" aria-hidden="true">
            <span><i data-hollow={day.kind === "uncovered" ? "" : undefined} style={{ height: `${day.kind === "uncovered" ? 30 : day.runs / top * 100}%` }} /></span>
            <span>{weekday.format(day.start)}<br />{day.kind === "uncovered" ? "…" : number(day.runs)}</span>
          </div>)}
        </div>
        <p>{words(card.today.runs === 1 ? "oneRunToday" : "runsToday", { n: number(card.today.runs) })}</p>
        <p className="text-ink-secondary">{typical === null ? t("ux.l2a.today.runCost.noHistory") : words("typicalRuns", { n: number(typical) })}</p>
        <p className="text-ink-secondary">{words("routineOnly")}</p>
      </> : <p className="text-ink-secondary">{card.state === "tooMany" || runs.length >= TODAY_RUNS_HELD ? t("ux.l2a.today.runCost.noHistory") : words("noRuns")}</p>}
    </SettingsCard>
  );
}

interface UsageOverviewProps {
  accounts: SettingsAccount[];
  desktop: boolean;
  loading: boolean;
  known: boolean;
  select: (id: string) => SettingsAccount | undefined;
  month: Month;
  now: number;
}

function UsageOverview({ accounts, desktop, loading, known, select, month, now }: UsageOverviewProps) {
  const { state, dispatch } = useStore();
  const go = (section: AppSettingsSection, anchor?: string) => dispatch({ type: "toggleAppSettings", open: true, section, ...(anchor ? { anchor } : {}) });
  const subscriptions = normalizeSettingsSection("subscriptions");
  const bots = state.bots.filter((bot) => !bot.hidden);
  const rows = monthUsageRows(bots, now);
  const plans = accounts.filter((account) => account.payer === "subscription");
  const signedIn = plans.some(planSignedIn);
  const available = plans.some((account) => planAvailable(account, now));
  const fluxAccount = accounts.find((account) => account.id === "flux");
  const keys = accounts.filter((account) => account.payer === "key");
  const keyBill = (name: string | null) => name ? words("directBilled", { names: name }) : words("directProvider");
  const fluxName = "Flux Router";
  const flux = month.show ? fluxPeriod(month.total, now) : null;
  const fluxPercent = flux ? month.state.percent : null;
  const from = monthCountingStart(rows) ?? new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime();
  const days = Math.max(1, (calendarDay(new Date(now)) - calendarDay(new Date(from))) / 86_400_000 + 1);
  const replies = rows.reduce((sum, row) => sum + row.replies, 0);
  const unclassified = bots.filter((bot) => { const account = select(bot.id); return !account?.payer && account?.id !== "computer"; });
  const summary = (group: SettingsAccount["payer"]) => {
    const n = bots.filter((bot) => select(bot.id)?.payer === group).length;
    const count = rows.reduce((sum, row) => sum + (select(row.bot.id)?.payer === group ? row.replies : 0), 0);
    return words(n === 1 ? "groupOne" : "groupMany", { n: number(n), replies: number(count) });
  };
  const list = (names: string[]) => new Intl.ListFormat(localeCode(), { type: "conjunction" }).format([...new Set(names)]);
  const keyNames = [...new Set(keys.map(keyProvider))];
  const knownKeyNames = keyNames.filter((name): name is string => name !== null);
  const billedBy = keyNames.map((name) => <p key={name ?? ""} className="break-words text-ink-secondary">{keyBill(name)}</p>);
  const reading = flux ? new Date(flux.asOf) : null;
  return <>
    <PlanUsageCard usage={{
      plans: plans.map((account) => {
        const signIn = account.connections[0]?.signIn;
        const tier = signIn?.plan;
        const name = tier ? `${account.name} · ${tier.charAt(0).toUpperCase() + tier.slice(1)}` : account.name;
        return { id: account.id, name, instanceId: account.engines[0]?.instanceId, signIn,
          mark: <RowMark><AccountMark account={account} size={16} /></RowMark>, note: planSource(account) };
      }),
      fluxPercent,
      planAction: desktop ? (targets) => {
        const affected = bots.filter((bot) => {
          const account = select(bot.id);
          if (account?.payer !== "subscription") return false;
          return targets.some((target) => "accountId" in target ? target.accountId === account.id
            : account.engines.some((engine) => engine.instanceId === target.instanceId)
              && planRowFor(target, bot));
        });
        return affected.length > 0 ? <AccountReliefAction bots={affected} /> : null;
      } : undefined,
      extraRows: <>
        {keys.map((account) => <div key={account.id} className="settings-limit-account text-[13px]">
          <p className="flex items-center gap-2 font-medium text-ink"><RowMark><AccountMark account={account} size={16} /></RowMark>{account.name}</p>
          <p className="text-ink-secondary">{keyBill(keyProvider(account))}</p>
        </div>)}
        {month.show && <FluxLimitRow month={month} now={now} percent={fluxPercent} />}
      </>,
    }} />
    <section className="settings-usage-block">
      <h2 className="settings-small-label">{words("whatYouPay")}</h2>
      {(flux || knownKeyNames.length > 0 || available) && <dl className="settings-usage-totals">
        {flux && <div><dt>{fluxName}</dt><dd>{formatDollars(flux.spentUsd)}</dd></div>}
        {knownKeyNames.length > 0 && <div><dt>{words("direct")}</dt><dd>{knownKeyNames.length === 1 ? words("directShort", { name: knownKeyNames[0]! }) : list(knownKeyNames)}</dd></div>}
        {available && <div><dt>{settingsPageLabel("subscriptions")}</dt><dd>{words("covered")}</dd></div>}
      </dl>}
      <div className="settings-usage-tiles" aria-label={words("payerGroups")} role="group">
      <SettingsCard title={words("plans")} className="settings-payer-card">
        {plans.length ? <>
          {(!signedIn || available) && <p className="settings-usage-figure">{words(available ? "covered" : "noPlans")}</p>}
          <p>{summary("subscription")}</p>
          <p className="break-words text-ink-secondary">{list(plans.map((account) => account.name))}</p>
          {signedIn && <p className="text-ink-secondary">{words("planExtras")}</p>}
        </> : <p className="text-ink-secondary">{words(loading ? "checking" : known ? "noPlans" : "unknown")}</p>}
        {desktop && <button className="lk-btn self-start" data-kind="quiet" type="button" onClick={() => go(subscriptions === "general" ? "models" : subscriptions, subscriptions === "general" ? "models-heading" : undefined)}>{sw("settings.route.fix.signIn")}</button>}
      </SettingsCard>
      <SettingsCard title={words("direct")} className="settings-payer-card">
        {keys.length ? <>
          {knownKeyNames.length === 1 && <p className="settings-usage-figure">{words("directShort", { name: knownKeyNames[0]! })}</p>}
          {billedBy}
          <p>{summary("key")}</p>
        </> : <p className="text-ink-secondary">{words(loading ? "checking" : known ? "directEmpty" : "unknown")}</p>}
        {desktop && <button className="lk-btn self-start" data-kind="quiet" type="button" onClick={() => go("providers", "paste-any-keys")}>{t("engineChoice.add")}</button>}
      </SettingsCard>
      <SettingsCard title={fluxName} className="settings-payer-card">
        {flux && <p className="settings-usage-figure">{formatDollars(flux.spentUsd)}</p>}
        <p className="tabular-nums text-ink">{month.show ? fluxLine(month, now) : words(known && !fluxAccount?.payer ? "noFlux" : "unknown")}</p>
        {month.show && <p>{summary("flux")}</p>}
        {flux && <p className="text-ink-secondary">{words("fluxOnlyTotal")}</p>}
        {desktop && <button className="lk-btn self-start" data-kind="quiet" type="button" onClick={() => go("models")}>{fluxName}</button>}
      </SettingsCard>
      </div>
      {unclassified.length > 0 && <p className="text-ink-secondary">{words("unknownPayers", { names: list(unclassified.map(({ name }) => name)) })}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>{words("payerHistory")}</p>
        {desktop && <button className="lk-btn" data-kind="quiet" type="button" onClick={() => go("whoPays")}>{sw("settings.ai.whoPays")}</button>}
      </div>
    </section>
    <section className="settings-usage-block">
      <h2 className="settings-small-label">{words("averageDay")}</h2>
      <div className="settings-usage-tiles" data-columns="2">
      <SettingsCard title={t("settings.l6.usage.colReplies")} className="settings-payer-card">
        {replies ? <>
          <p className="text-base font-semibold">{words("repliesPerDay", { n: number(replies / days) })}</p>
          <p className="text-ink-secondary">{words(days === 1 ? "countedOne" : "counted", { replies: number(replies), days: number(days), date: date(from) })}</p>
        </> : <p className="text-ink-secondary">{words("noReplies")}</p>}
        {flux && reading && <p className="text-ink-secondary">{words("fluxPerDay", {
          amount: formatDollars(flux.spentUsd / reading.getUTCDate()),
          date: new Intl.DateTimeFormat(localeCode(), { month: "long", day: "numeric", timeZone: "UTC" }).format(reading),
        })}</p>}
        {billedBy}
      </SettingsCard>
      <RoutineDays now={now} />
      </div>
    </section>
  </>;
}

/** Registry IDs and anchors stay with their existing controls. */
export function usageCards(overview?: UsageOverviewProps, advanced = false): SettingsPageCard[] {
  const payer = overview && ((id: string) => {
    const account = overview.select(id);
    if (account?.payer === "subscription" && planAvailable(account, overview.now)) return words("coveredBy", { name: account.name });
    if (account?.payer === "key") {
      const provider = keyProvider(account);
      if (provider) return `${account.name} · ${words("directShort", { name: provider })}`;
    }
    return account && (account.payer || account.id === "computer") ? account.name : words("unknown");
  });
  return [
    { id: "usage.account", anchor: "plan-usage-heading", simple: isSimpleCard("usage.account"), render: () => overview ? <UsageOverview {...overview} /> : <PlanUsageCard /> },
    { id: "usage.by-bot", anchor: "usage-heading", simple: isSimpleCard("usage.by-bot"), render: () => <>
      {overview && <h2 className="settings-small-label mb-2">{words("mostReplies")}</h2>}
      <UsageByBotCard payer={payer} advanced={advanced} />
    </> },
    { id: "usage.by-routine", anchor: "usage-by-routine-heading", simple: isSimpleCard("usage.by-routine"), render: () => <div data-setting-control="usage-by-routine-heading"><UsageByRoutineCard payer={payer} advanced={advanced} /></div> },
    { id: "usage.spend-limit", anchor: "spend-limit-heading", simple: isSimpleCard("usage.spend-limit"), render: () => <>
      {overview?.month.show && <h2 className="settings-small-label mb-2">{words("yourLimits")}</h2>}
      {overview ? <SpendLimitEditor month={overview.month} usageLine={fluxLine(overview.month, overview.now)} /> : <SpendLimitCard />}
      <div id="usage-limit-warnings" hidden />
    </> },
    { id: "usage.learning", anchor: "usage-learning-heading", simple: isSimpleCard("usage.learning"), render: () => <>
      {overview && <SettingsCard title={words("sources")}>
        {overview.accounts.filter((account) => account.payer === "subscription" || account.payer === "key").map((account) =>
          <p key={account.id} className="break-words"><strong>{account.name}</strong> · {account.payer === "subscription" ? planSource(account) : words("sourceDirect")}</p>)}
        {overview.month.show && <p><strong>Flux Router</strong> · {words("sourceFlux")}</p>}
        <p className="text-ink-secondary">{words("sourceHelp")}</p>
      </SettingsCard>}
      <UsageLearningCard />
    </> },
    { id: "memory.limit", anchor: "memory-limit-heading", simple: isSimpleCard("memory.limit"), render: () => <LearningLimitCard /> },
  ];
}

export default function UsagePage(props: SettingsPageProps) {
  const { mode } = props;
  const { state } = useStore();
  const ownerDesktop = modelsLive(props) === true;
  const { accounts, connections, loading, known } = useAccounts(ownerDesktop);
  const lookup = new Map(accounts.map((account) => [account.id, account]));
  const assigned = new Map(ownerDesktop ? state.bots.map((bot) => {
    const account = lookup.get(accountOfBot(bot.modelSelection, state.instances, connections ?? []) ?? "");
    const payer = account?.payer;
    const unverified = (payer === "subscription" || payer === "flux")
      && payerOf(bot.modelSelection, botInstances(state.instances, bot), connections ?? []) !== payer;
    return [bot.id, unverified ? undefined : account] as const;
  }) : []);
  const month = useMonthReading();
  return <div className="settings-usage"><PageCards cards={usageCards({
    accounts: ownerDesktop ? accounts : [], desktop: ownerDesktop, select: (id) => assigned.get(id),
    loading: ownerDesktop && loading, known: ownerDesktop && known,
    month: { ...month, show: ownerDesktop && month.show }, now: Date.now(),
  }, mode === "advanced")} mode={mode} /></div>;
}
