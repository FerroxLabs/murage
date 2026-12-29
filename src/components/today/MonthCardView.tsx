// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's "This month" card and the heads-up's buttons (UX-L2C, 1.0.18), loaded on first show so they stay off
// the first paint (MonthCard.tsx keeps the reading, the tag and the Needs you row).
// The figure is Flux's own (src/lib/spend-meter.ts): the key's month to date,
// as of Flux's time, for Flux's month. Not reported yet reads "Spending will
// show here once Flux reports it", never $0. The heads-up at 80% and at the
// limit is a notice only: nothing here holds or refuses work.
import { FluxMark } from "../ProviderIcons";
import { ChevronRight, Wallet } from "lucide-react";
import { Lead } from "@/components/ui/Row";
import { SpendPauseCard } from "../SpendPauseCard";
import { api } from "@/state/store";
import { formatClock } from "@/lib/clock-format";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { useAction } from "@/lib/use-action";
import { ActionButton } from "@/components/ActionButton";
import { formatDollars, SUGGESTED_MONTHLY_LIMIT_USD, type SpendState } from "@/lib/spend-meter";
import type { MonthCardProps } from "@/components/shell/shell-contract";
import { headsUpLine, monthLine, useMonthReading } from "./MonthCard";
import "./today-cards.css";

/** The kit's button (ui/Button.tsx) on the shared ActionButton, whose state machine these keep. */
const smallButton = "lk-btn";

function useLeave(state: SpendState) {
  return useAction(
    async () => {
      if (!state.leaveKey) return;
      await api("/api/config", { method: "PATCH", body: JSON.stringify({ spend: { headsUpLeft: state.leaveKey } }) });
    },
    { idle: t("ux.l2c.headsUp.leave"), pending: t("ux.l2c.headsUp.leaving"), success: t("ux.l2c.headsUp.left"), failure: t("ux.l2c.headsUp.leaveFailed") },
  );
}

/** "As of 14:05, resets 1 Dec", from Flux's own fields. */
export function asOfLine(reading: { asOf: string; resetsAt: string }): string {
  return t("ux.l2c.month.asOf", {
    time: formatClock(new Date(reading.asOf)),
    date: new Date(reading.resetsAt).toLocaleDateString([], { day: "numeric", month: "short" }),
  });
}

/** The same heads-up on the Needs you page, with its two buttons. */
export function MonthNeedsRow({ onOpenUsage }: MonthCardProps) {
  const { show, state, pause, refresh } = useMonthReading();
  const leave = useLeave(state);
  if (show && (pause?.held.length || pause?.headsUpOnlyNotice)) return <SpendPauseCard status={pause} onOpenUsage={onOpenUsage} onRefresh={refresh} />;
  if (!show || !state.headsUp || state.limitUsd === null) return null;
  return <HeadsUp state={state} limit={state.limitUsd} leave={leave} onOpenUsage={onOpenUsage} />;
}

function HeadsUp({ state, limit, leave, onOpenUsage }: { state: SpendState; limit: number; leave: ReturnType<typeof useLeave>; onOpenUsage: () => void }) {
  return (
    <div role="status" data-testid="month-heads-up" className="lk-notice t-headsup">
      <p className="lk-notice-title">{headsUpLine(state, limit)}</p>
      <p className="lk-meta">{t("ux.l2c.headsUp.sub")}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={smallButton} onClick={onOpenUsage}>{t("ux.l2c.headsUp.raise")}</button>
        <ActionButton action={leave} className={smallButton}>{t("ux.l2c.headsUp.leave")}</ActionButton>
      </div>
    </div>
  );
}

export function MonthCardView({ onOpenUsage }: MonthCardProps) {
  const { show, total, state, pause, refresh, noticeMonth } = useMonthReading();
  const leave = useLeave(state);
  if (!show) return null;
  const limit = state.limitUsd;
  const line = monthLine(total, state, pause?.capability === "on");
  const meta = [total.state === "ok" ? asOfLine(total) : "",
    limit === null ? t("ux.l2c.month.noLimit", { suggested: formatDollars(SUGGESTED_MONTHLY_LIMIT_USD) }) : "",
    total.state === "ok" && pause?.capability !== "on" ? t("ux.l2c.month.chatOnly") : ""].filter(Boolean).join(" ");
  // No bar without a Flux figure: an empty bar would read as $0.
  const bar = limit !== null && state.percent !== null;
  const fill = bar ? Math.min(100, state.percent ?? 0) : 0;
  return (
    <div data-testid="month-card" className="t-month">
      <SpendPauseCard noticeMonth={noticeMonth} status={pause} onOpenUsage={onOpenUsage} onRefresh={refresh} />
      <button type="button" onClick={onOpenUsage} className="lk-row t-spend" data-press="" aria-label={`${line}. ${t("ux.l2c.month.open")}`}>
        <Lead icon={Wallet} tone={state.level === "limit" ? "bad" : state.level === "warn" ? "warn" : undefined} />
        <span className="lk-row-main">
          <span data-testid="month-line" className="block"><FluxMark className="me-1 inline-block align-middle" />{line}</span>
          {meta && <span className="lk-meta block">{meta}</span>}
        </span>
        <ChevronRight aria-hidden="true" className="lk-ico lk-row-arrow lk-flip" />
      </button>
      {bar && (
        <div role="progressbar" aria-label={line} aria-valuemin={0} aria-valuemax={100} aria-valuenow={fill} className="mx-2 h-2 overflow-hidden rounded bg-control">
          <div className={cn("h-full", state.level === "limit" ? "bg-danger" : state.level === "warn" ? "bg-warning" : "bg-accent")} style={{ width: `${fill}%` }} />
        </div>
      )}
      {!pause?.held.length && state.headsUp && limit !== null && <HeadsUp state={state} limit={limit} leave={leave} onOpenUsage={onOpenUsage} />}
    </div>
  );
}
