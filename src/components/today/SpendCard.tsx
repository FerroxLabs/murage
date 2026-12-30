// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { localeCode, t } from "@/lib/i18n";
import type { RoutineRun } from "@/lib/routines";
import { byPayer, spendCard, spendLines, workTime, type SpendCard as Spend } from "@/lib/today-detail";
import { formatUsd } from "@/lib/usage";
import { formatElapsed } from "@/lib/working-time";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { ROUTINE_PAYERS_SHOWN } from "../../../shared/routine-run";
import { TodayCard } from "./TodayCards";
import { say } from "./say";

type Card = Extract<Spend, { state: "ok" }>;
type Group = ReturnType<typeof byPayer>[number];
type BotNames = Record<string, string>;
const runsText = (n: number) => say({ key: "ux.l2a.today.runCost.runs", params: { n } });
const joinNames = (names: string[]) => new Intl.ListFormat(localeCode()).format([...new Set(names)]);
const work = (runs: RoutineRun[]) => {
  const ms = workTime(runs);
  if (ms === null || !runs.length) return "";
  return ms < 30000 ? t("ux.l2a.today.runCost.shortWork") : t("ux.l2a.today.runCost.work", { n: Math.round(ms / 60000) });
};
const count = (groups: Group[]) => groups.reduce((n, group) => n + group.count, 0);
const comparison = (groups: Group[]) => groups.length && groups.every(group => group.value !== null)
  ? formatUsd(groups.reduce((sum, group) => sum + group.value!, 0)) : "";

function who({ kind, name }: Group) {
  switch (kind) {
    case "subscription": return t("ux.l2a.today.runCost.subscription", { name });
    case "own-key": return t("ux.l2a.today.runCost.yourKey", { name });
    case "flux": return t("modelPicker.fluxCredit");
    case "local": return t("ux.l2a.today.runCost.computer");
    case "unknown": return t("ux.l2a.today.runCost.unknown");
  }
}

function Amount({ group }: { group: Group }) {
  const { kind, value } = group;
  const cost = value === null ? "" : formatUsd(value);
  const unknown = t("ux.l2a.today.runCost.unknown");
  if (kind === "flux") return <b>{cost || unknown}</b>;
  if (kind === "local") return <b>{t("ux.l2a.today.runCost.localModel")}</b>;
  if (kind === "own-key") return cost ? <><b>{t("ux.l2a.today.runCost.about", { cost })}</b><div className="lk-meta">{t("ux.l2a.today.runCost.estimate")}</div></> : <b>{unknown}</b>;
  return <><b>{kind === "subscription" ? t("ux.l2a.today.runCost.covered") : unknown}</b>
    {cost && <div className="lk-meta">{t("ux.l2a.today.runCost.apiPrice", { cost })}</div>}</>;
}

function Breakdown({ card, botNames, plans, metered, close, usage }: {
  card: Card; botNames: BotNames; plans: Group[]; metered: Group[]; close: () => void; usage: () => void;
}) {
  const { receipts, today } = card;
  const rows = new Map<string, RoutineRun[]>();
  for (const run of receipts) {
    const row = rows.get(run.routineId);
    if (row) row.push(run);
    else rows.set(run.routineId, [run]);
  }
  const lines = [...rows.values()].map(runs => ({ runs, groups: byPayer(runs), ms: workTime(runs) }));
  const order = ["flux", "own-key", "subscription", "local", "unknown"];
  lines.sort((a, b) => order.indexOf(a.groups[0]!.kind) - order.indexOf(b.groups[0]!.kind));
  const date = new Intl.DateTimeFormat(localeCode(), { weekday: "long", month: "long", day: "numeric" }).format(today.start);
  const api = comparison(plans);
  const { partial, leftOut, partly } = spendLines(card);
  return <Dialog size={720} onClose={close} title={t("ux.l2a.today.runCost.detail")}
    text={t("ux.l2a.today.runCost.date", { date })}
    actions={<Button kind="quiet" after={ArrowRight} onClick={() => { close(); usage(); }}>{t("ux.l2a.today.runCost.usage")}</Button>}>
    <div className="t-cost-detail">
      <table>
        <thead><tr><th>{t("projects.request.routine")}</th><th>{t("ux.l2a.today.runCost.colRuns")}</th><th>{t("ux.l2a.today.runCost.time")}</th>
          <th>{t("ux.l2a.today.runCost.who")}</th><th>{t("ux.l2a.today.runCost.amount")}</th></tr></thead>
        <tbody>{lines.map(({ runs, groups, ms }) => {
          const first = runs[0]!;
          return <tr key={first.routineId}>
            <th scope="row">{first.routineName}<div className="lk-meta">{botNames[first.botId]}</div></th>
            <td aria-label={runsText(runs.length)}>{runs.length}</td><td>{ms === null ? t("ux.l2a.today.runCost.unknown") : formatElapsed(ms)}</td>
            <td>{groups.map((group, i) => <div key={i}>{who(group)}</div>)}</td>
            <td>{groups.map((group, i) => <div key={i}><Amount group={group} /></div>)}</td>
          </tr>;
        })}</tbody>
      </table>
      <div className="t-cost-totals lk-meta">
        {card.paid && <div>{t("ux.l2a.today.runCost.paid")}<b>{formatUsd(today.total)}</b>
          <span>{joinNames(metered.map(group => group.kind === "own-key" ? t("ux.l2a.today.runCost.key", { name: group.name }) : who(group)))}</span></div>}
        {!!plans.length && <div>{t("ux.l2a.today.runCost.byPlans")}<b>{runsText(count(plans))}</b>
          <span>{api && t("ux.l2a.today.runCost.compare", { cost: api })}</span></div>}
        <div>{t("ux.l2a.today.runCost.all")}<b>{runsText(today.runs)}</b><span>{work(receipts)}</span></div>
      </div>
      <div className="lk-meta">
        {partial && <p>{say(partial)}</p>}
        {leftOut && <p>{say(leftOut)}</p>}
        {partly && <p>{say(partly)}</p>}
        {ROUTINE_PAYERS_SHOWN && <p>{t("ux.l2a.today.runCost.explainPlan")}</p>}
        <p>{t("ux.l2a.today.runCost.explainApi")}</p>
        <p>{t("ux.l2a.today.runCost.explainExtra")}</p>
        <p>{t("ux.l2a.today.runCost.explainKey")}</p>
      </div>
    </div>
  </Dialog>;
}

export function SpendCard({ runs, now, botNames = {}, onOpenUsage }: {
  runs: readonly RoutineRun[]; now: number; botNames?: BotNames; onOpenUsage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const card = spendCard(runs, now);
  if (card.state === "none") return null;
  const title = t("ux.l2a.today.runCost.title");
  const usage = <Button kind="quiet" after={ArrowRight} onClick={onOpenUsage}>{t("ux.l2a.today.runCost.usage")}</Button>;
  if (card.state === "tooMany") return <TodayCard id="today-cost" title={title} aside={usage}><p>{t("ux.l2a.today.runCost.tooMany")}</p></TodayCard>;
  const { days, receipts, today, paid } = card;
  const words = spendLines(card);
  const groups = byPayer(receipts);
  const metered = groups.filter(g => (g.kind === "flux" || g.kind === "own-key") && g.value !== null);
  const plans = groups.filter(g => g.kind === "subscription");
  const local = count(groups.filter(g => g.kind === "local"));
  const unknown = groups.filter(g => g.kind === "unknown");
  const covered = count(plans);
  const allCovered = covered > 0 && covered === today.runs;
  const api = comparison(plans);
  const uncertain = comparison(unknown);
  const nonePaid = !paid && count(unknown) === today.runs;
  const other = [
    covered && say({ key: "ux.l2a.today.runCost.alsoPlans", params: { n: covered } }),
    local && t("ux.l2a.today.runCost.alsoLocal", { n: local }),
    !paid && unknown.length && say({ key: "ux.l2a.today.runCost.alsoUnknown", params: { n: count(unknown) } }),
  ].filter(Boolean).join(", ");
  const top = Math.max(...days.map(day => day.total));
  const dayName = new Intl.DateTimeFormat(localeCode(), { weekday: "short" });
  const list = days.filter(day => day.kind !== "uncovered").map(day => {
    const value = day.kind === "unreported" ? t("ux.l2a.today.done.noCost") : paid ? formatUsd(day.total) : runsText(day.total);
    return `${dayName.format(day.start)} ${value}`;
  }).join(", ");
  const duration = work(receipts);
  return <TodayCard id="today-cost" title={title} aside={receipts.length
    ? <Button kind="quiet" after={ArrowRight} onClick={() => setOpen(true)}>{t("ux.l2a.today.runCost.open")}</Button> : usage}>
    <div data-today="cost">
      <p className="t-money"><b>{say(words.today)}</b> <span className="lk-meta">{paid ? say(words.usual) : !allCovered && duration}</span></p>
      {allCovered && <p className="lk-meta">{say({ key: "ux.l2a.today.runCost.runsToday", params: { n: covered } })}{duration && `, ${duration}`}. {say(words.usual)}</p>}
      {paid && <p className="lk-meta">{metered.map(({ kind, name, value }) => kind === "flux"
        ? t("ux.l2a.today.runCost.fromFlux", { cost: formatUsd(value!) })
        : t("ux.l2a.today.runCost.fromKey", { cost: formatUsd(value!), name })).join(" ")}</p>}
      {words.partial && <p className="lk-meta">{say(words.partial)}</p>}
      {words.leftOut && <p className="lk-meta">{say(words.leftOut)}</p>}
      {words.partly && <p className="lk-meta">{say(words.partly)}</p>}
      {!!unknown.length && nonePaid && <p className="lk-meta">{t("ux.l2a.today.runCost.cannotTell")}</p>}
      {(allCovered || (nonePaid ? uncertain : other)) && <div className="t-cost-note lk-meta">
        {allCovered ? <p>{t("ux.l2a.today.runCost.limits", { names: joinNames(plans.map(g => g.name)) })}</p>
          : other && !nonePaid && <p>{t("ux.l2a.today.runCost.also", { list: other })}</p>}
        {api && <p>{t(allCovered ? "ux.l2a.today.runCost.api" : "ux.l2a.today.runCost.apiMixed", { cost: api })}</p>}
        {uncertain && nonePaid && <p>{t(ROUTINE_PAYERS_SHOWN ? "ux.l2a.today.runCost.apiUnknown" : "ux.l2a.today.runCost.api", { cost: uncertain })}</p>}
      </div>}
      <p className="lk-meta t-cost-unit">{t(paid ? "ux.l2a.today.runCost.paidDay" : "ux.l2a.today.runCost.runsDay")}</p>
      <div role="img" aria-label={t("ux.l2a.today.runCost.bars", { list })} data-cost-bars="" className="t-bars">
        {days.map((day, i) => {
          const hollow = day.kind === "unreported" || day.kind === "uncovered";
          const height = day.kind === "cost" && top > 0 ? Math.max(6, Math.round((day.total / top) * 100)) : hollow ? 30 : 3;
          return <div key={day.start} className="t-bar">
            <span><i data-bar={day.kind} data-on={i === days.length - 1 && !hollow ? "" : undefined} data-hollow={hollow ? "" : undefined} style={{ height: `${height}%` }} /></span>
            <span aria-hidden="true">{dayName.format(day.start)}</span>
          </div>;
        })}
      </div>
      <p className="lk-meta">{t("ux.l2a.today.runCost.sub")}</p>
      {open && receipts.length > 0 && <Breakdown card={card} botNames={botNames} plans={plans} metered={metered} close={() => setOpen(false)} usage={onOpenUsage} />}
    </div>
  </TodayCard>;
}
