// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DG8 slice 3: Settings > Usage > Plan usage. One row per engine account with what the engine last
// reported. A door the route refuses (or a paused Cloud, which keeps its own offline status) shows
// no card at all, so "not reported on Cloud yet" never covers a paused home.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "@/state/store";
import { ActionButton } from "./ActionButton";
import { Card } from "./SettingsPrimitives";
import { Notice } from "./ui/Notice";
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { HEADS_UP_PERCENT } from "@/lib/spend-meter";
import type { SignInConnectionInfo } from "../../shared/model-signin";
import { useAction } from "@/lib/use-action";
import { readPlanUsage } from "@/lib/plan-usage-read";
import {
  currentPlanWindows, planClock, planDuration, planEmptyLine, planNow, planResetWhen, planWindowLabel, signInPlanReset, planOmittedLine, planRowName, planRowStatus, planRowStale, planWindowLines,
  type PlanClock, type PlanUsageReport, type PlanUsageRow,
} from "@/lib/plan-usage-view";

const button = "min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const TICK_MS = 30_000;

interface UsageLimits {
  extraRows: ReactNode;
  fluxPercent: number | null;
  plans: readonly { id: string; name: string; instanceId?: string; signIn?: SignInConnectionInfo; note?: string; mark?: ReactNode }[];
  planAction?: (targets: readonly ReachedPlanTarget[]) => ReactNode;
}

export type ReachedPlanTarget = Pick<PlanUsageRow, "instanceId" | "bot" | "botId"> | { accountId: string };

function limitHeadline(report: PlanUsageReport | null, now: number, usage: UsageLimits, uncertain: boolean) {
  const limits: { account: string; name: string; percent: number; target?: ReachedPlanTarget; reset?: string }[] = (report?.accounts ?? []).flatMap((row) =>
    currentPlanWindows(row, now).flatMap((window) => {
      if (window.usedPercent === null && !window.limitReached) return [];
      return [{ account: row.id, name: `${planRowName(row)}, ${planWindowLabel(window)}`, percent: window.limitReached ? 100 : window.usedPercent!, target: row,
        reset: window.resetsAt === null ? undefined : planWindowLines(row, window, now, uncertain).reset }];
    }));
  for (const plan of usage.plans) {
    if (signInPlanReset(plan.signIn, now) !== undefined) limits.push({ account: plan.id, name: plan.name, percent: 100, target: { accountId: plan.id } });
  }
  if (usage.fluxPercent !== null) limits.push({ account: "flux", name: "Flux Router", percent: usage.fluxPercent });
  const list = (items: typeof limits) => new Intl.ListFormat(localeCode(), { type: "conjunction" })
    .format([...new Set(items.map(({ name }) => name))]);
  const full = limits.filter(({ percent }) => percent >= 100);
  const close = limits.filter(({ percent }) => percent >= HEADS_UP_PERCENT && percent < 100);
  const highest = limits.sort((a, b) => b.percent - a.percent)[0];
  const text = full.length ? sw("settings.usagePage.reached", { names: list(full) })
    : close.length ? sw("settings.usagePage.close", { names: list(close) })
    : highest ? sw("settings.usagePage.highest", { name: highest.name })
    : sw("settings.usagePage.noCurrent");
  const said = full.length ? full : close;
  // The line under the headline names no account, so it gives a reset only when one account is meant. Each account has its own below.
  const resets = new Set(said.map(({ account }) => account)).size === 1 ? [...new Set(said.flatMap(limit => limit.reset ? [limit.reset] : []))] : [];
  return { text, resets, attention: Boolean(full.length || close.length), targets: full.flatMap((limit) => limit.target ? [limit.target] : []) };
}

export function PlanUsageCard({ usage }: { usage?: UsageLimits } = {}) {
  const [report, setReport] = useState<PlanUsageReport | null>(null);
  const [clock, setClock] = useState<PlanClock | null>(null);
  const [mono, setMono] = useState(() => performance.now());
  const [failed, setFailed] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [pages, setPages] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);

  const take = (next: unknown, requestStarted: number) => {
    const r = next as PlanUsageReport | null;
    if (!r || !Array.isArray(r.accounts) || typeof r.serverNow !== "number") return;
    const at = performance.now();
    setReport(r);
    setClock(planClock(r, Date.now(), requestStarted));
    setMono(at);
  };

  const load = async (refreshing = false, page = cursor) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      await readPlanUsage(api, take, controller.signal, refreshing, page);
    } catch (error) {
      if (!controller.signal.aborted) {
        const status = (error as { status?: number })?.status;
        setHidden(status === 401 || status === 403 || status === 404 || status === 410);
        setFailed(true);
        setReport((previous) => previous && ({ ...previous, accounts: previous.accounts.map((row) => ({
          ...row, refreshing: false, status: row.windows.length ? "stale" : "unavailable",
        })) }));
      }
      throw error;
    } finally {
      if (request.current === controller) setLoading(false);
    }
  };

  useEffect(() => {
    // load() already puts a failed read on the card's own line (the alert below); this logs it too, and a cancelled read stays quiet.
    void load().catch((error: unknown) => { if ((error as { name?: string } | null)?.name !== "AbortError") console.warn("plan usage: the read failed", error); });
    const timer = window.setInterval(() => setMono(performance.now()), TICK_MS);
    return () => { request.current?.abort(); request.current = null; window.clearInterval(timer); };
  }, [cursor]);

  const refresh = useAction(
    () => load(true),
    { idle: t("settings.l6.usage.plan.refresh"), pending: t("settings.l6.usage.plan.refreshing"), success: t("settings.l6.usage.plan.refreshed"), failure: t("settings.l6.usage.plan.refreshFailed"), describeError: (_cause, fallback) => fallback },
  );

  const navigate = (next: number, history: number[]) => {
    request.current?.abort();
    refresh.dismiss();
    setReport(null);
    setClock(null);
    setFailed(false);
    setPages(history);
    setCursor(next);
  };
  if (hidden) return usage ? <>{usage.extraRows}</> : null;
  const now = clock ? planNow(clock, mono) : Date.now();
  const omitted = report ? planOmittedLine(report.omitted) : null;
  const absentPlans = !usage || report?.cloud || cursor !== 0 ? [] : usage.plans.filter((plan) =>
    !plan.instanceId || (!report?.omitted && !report?.accounts.some((row) => row.instanceId === plan.instanceId && row.bot === null)));
  const headline = usage ? limitHeadline(report, now, usage, clock?.uncertain ?? true) : null;

  const refreshControl = !report?.cloud && <ActionButton data-setting-control="plan-usage-heading" action={refresh} blocked={loading} slowHint={t("memorySettings.stillWorking")} retryLabel={t("providerError.retry")} className={usage ? "lk-btn" : button}>{t("settings.l6.usage.plan.refresh")}</ActionButton>;
  const contents = (
      <div className={usage ? "settings-limit-accounts" : "flex flex-col gap-3"}>
        {!usage && refreshControl && <div className="flex justify-end">{refreshControl}</div>}
        {failed && !refresh.error && <div role="alert">{t("settings.l6.usage.plan.refreshFailed")}</div>}
        {!report ? loading && absentPlans.length === 0 && <div>{t("settings.l6.usage.plan.checking")}</div> : report.accounts.length === 0 ? (
          absentPlans.length === 0 && <div className="text-[13px] text-ink-secondary">{planEmptyLine(report)}</div>
        ) : report.accounts.map((row) => {
          const stale = planRowStale(row, now);
          return (
            <div key={row.id} className={usage ? "settings-limit-account" : "flex flex-col gap-2 border-b border-hairline/20 pb-3"}>
              <div className="flex items-center gap-2 break-words text-[13px] font-medium text-ink">{row.instanceId && usage?.plans.find((plan) => plan.instanceId === row.instanceId)?.mark}<span className="min-w-0 break-words">{planRowName(row)}</span></div>
              <div className="space-y-2">
              {row.windows.map((w, i) => {
                const pastReset = usage && w.resetsAt !== null && w.resetsAt <= now;
                const current = !stale && !pastReset && row.status === "current";
                const window = usage && w.usedPercent !== null ? { ...w, usedPercent: Math.floor(w.usedPercent) } : w;
                const reading = pastReset ? { ...row, status: "stale" as const } : row;
                const lines = planWindowLines(reading, window, now, clock?.uncertain ?? true);
                const accent = usage ? current && (w.limitReached || (w.usedPercent !== null && w.usedPercent >= HEADS_UP_PERCENT)) : !stale;
                return (
                  <div key={i} className={`flex flex-col gap-1 ${stale && !usage ? "opacity-70" : ""}`}>
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px] text-ink-secondary">
                      <span>{lines.label}</span>
                      <span className="tabular-nums"><strong className="font-semibold text-ink">{lines.used}</strong>{usage && lines.reset && <> · <span title={lines.resetUtc ?? undefined}>{lines.reset}</span></>}</span>
                    </div>
                    {lines.percent !== null && (
                      <div role="progressbar" aria-label={usage ? `${planRowName(row)}, ${lines.label}` : lines.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={lines.percent} aria-valuetext={lines.used} className="meter-track h-2 overflow-hidden rounded">
                        <div className={`h-full ${accent ? "bg-accent" : "bg-ink-secondary"}`} style={{ width: `${Math.min(100, lines.percent)}%` }} />
                      </div>
                    )}
                    {lines.limitReached && (!usage || current) && <div className="text-[13px] text-ink">{lines.limitReached}</div>}
                    {!usage && <div className="text-[12px] text-ink-secondary" title={lines.resetUtc ?? undefined}>{lines.reset}</div>}
                  </div>
                );
              })}
              <div className="text-[12px] text-ink-secondary">{planRowStatus(row, now)}</div>
              </div>
            </div>
          );
        })}
        {absentPlans.map((plan) => {
          const reset = signInPlanReset(plan.signIn, now);
          return <div key={plan.id} className="settings-limit-account text-[13px]">
            <div className="flex items-center gap-2 font-medium text-ink">{plan.mark}<span className="min-w-0 break-words">{plan.name}</span></div>
            <div className="space-y-1">
            {reset === undefined ? (
              <div className="text-ink-secondary">{t(!report && loading ? "settings.l6.usage.plan.checking" : "settings.l6.usage.plan.notAvailableRow")}</div>
            ) : <>
              <div className="text-ink">{t("settings.l6.usage.plan.limitReached")}</div>
              <div className="text-ink-secondary">{reset === null ? t("settings.l6.usage.plan.resetUnknown") : t("settings.l6.usage.plan.resetsIn", {
                time: planDuration(reset - now), when: planResetWhen(reset, now, clock?.uncertain ?? true),
              })}</div>
            </>}
            {plan.note && <div className="text-ink-secondary">{plan.note}</div>}
            </div>
          </div>;
        })}
        {usage?.extraRows}
        {(pages.length > 0 || report?.nextCursor != null) && <div className="flex flex-wrap justify-between gap-2">
          {pages.length > 0 && <button className={button} disabled={loading || refresh.pending} onClick={() => navigate(pages[pages.length - 1], pages.slice(0, -1))}>{t("memorySettings.previousPage")}</button>}
          {report?.nextCursor != null && <button className={button} disabled={loading || refresh.pending} onClick={() => navigate(report.nextCursor!, [...pages, cursor])}>{t("memorySettings.nextPage")}</button>}
        </div>}
        {usage && refreshControl && <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary">
          {refreshControl}
          {report && sw("settings.usagePage.refreshHint")}
        </div>}
        {omitted && <div className="text-[12px] text-ink-secondary">{omitted}</div>}
      </div>
  );
  if (!usage) return <Card title={t("settings.l6.usage.plan.title")} subtitle={t("settings.l6.usage.plan.hint")}>{contents}</Card>;
  return <div className="settings-usage-block">
    {headline && <Notice tone={headline.attention ? "warn" : undefined} title={headline.text}
      text={<>{headline.resets.length ? headline.resets.join(" · ") : sw("settings.usagePage.closeHelp", { percent: HEADS_UP_PERCENT })}
        {(omitted || cursor > 0) && <> {sw("settings.usagePage.visibleReadings")}</>}</>}
      action={headline.targets.length ? usage.planAction?.(headline.targets) : undefined} />}
    <h2 className="settings-small-label">{sw("settings.usagePage.limits")}</h2>
    <div className="lk-card settings-limit-card">{contents}</div>
  </div>;
}
