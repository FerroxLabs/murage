// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Detailed only (Today slice 1.0.18, designs/TODAY-SLICE-1104.md section 2b D3 and D5), loaded lazily so Calm's first
// paint never carries it. "Reported routine cost": 7 plain div bars (6 days and today, today in the accent), no
// chart library; a day whose runs reported no cost is a hollow bar, never $0.
import { ArrowRight } from "lucide-react";
import { t } from "@/lib/i18n";
import type { RoutineRun } from "@/lib/routines";
import { spendCard, spendLines, type SpendDay } from "@/lib/today-detail";
import { formatUsd } from "@/lib/usage";
import { Button } from "@/components/ui/Button";
import { TodayCard } from "./TodayCards";
import { say } from "./say";

const dayName = (start: number) => new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(start);
const barWords = (day: SpendDay) => day.kind === "cost" || day.kind === "empty" ? formatUsd(day.total) : t("ux.l2a.today.done.noCost");

export function SpendCard({ runs, now, onOpenUsage }: { runs: readonly RoutineRun[]; now: number; onOpenUsage: () => void }) {
  const card = spendCard(runs, now);
  // No routine reported a cost this week: nothing is known, so nothing is drawn.
  if (card.state === "none") return null;
  const words = card.state === "ok" ? spendLines(card) : null;
  const days = card.state === "ok" ? card.days : [];
  const top = Math.max(...days.map((day) => (day.kind === "cost" ? day.total : 0)), 0);
  const list = days.filter((day) => day.kind !== "uncovered").map((day) => `${dayName(day.start)} ${barWords(day)}`).join(", ");
  return (
    <TodayCard id="today-cost" title={t("ux.l2a.today.runCost.title")}
      aside={<Button kind="quiet" after={ArrowRight} onClick={onOpenUsage}>{t("ux.l2a.today.runCost.open")}</Button>}>
      <div data-today="cost">
        {!words ? <p>{t("ux.l2a.today.runCost.tooMany")}</p> : (
          <>
            <p className="t-money"><b>{say(words.today)}</b> <span className="lk-meta">{say(words.usual)}</span></p>
            {words.partial && <p className="lk-meta">{say(words.partial)}</p>}
            <div role="img" aria-label={t("ux.l2a.today.runCost.bars", { list })} data-cost-bars="" className="t-bars">
              {days.map((day, i) => {
                const hollow = day.kind === "unreported" || day.kind === "uncovered";
                const height = day.kind === "cost" && top > 0 ? Math.max(6, Math.round((day.total / top) * 100)) : hollow ? 30 : 3;
                return (
                  <div key={day.start} className="t-bar">
                    <span><i data-bar={day.kind} data-on={i === days.length - 1 && !hollow ? "" : undefined} data-hollow={hollow ? "" : undefined} style={{ height: `${height}%` }} /></span>
                    <span aria-hidden="true">{dayName(day.start)}</span>
                  </div>
                );
              })}
            </div>
          </>
        )}
        <p className="lk-meta">{t("ux.l2a.today.runCost.sub")}</p>
      </div>
    </TodayCard>
  );
}
