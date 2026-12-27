// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Detailed only (Today slice 1.0.18, designs/TODAY-SLICE-1104.md section 2b D4 and D2), loaded lazily so Calm's first
// paint never carries it.
//   TeamToday     "Your team today": one row per visible bot, busiest first: its state, last run (or last active) and
//                 next run; the row opens its chat. Replaces the team chips in Detailed; past TEAM_CAP the rest open in place.
//   DoneDetailed  Done today with every run today and the detail line "{bot} · took {dur} · {cost} · runs
//                 on {engine}"; the engine is the bot's engine now, never claimed as the run's.
import { useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import type { LocaleKey } from "@/locales";
import { BotAvatar } from "@/components/Avatar";
import { Badge, type Tone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Row, Rows } from "@/components/ui/Row";
import { t } from "@/lib/i18n";
import type { Routine, RoutineRun } from "@/lib/routines";
import type { DoneRow } from "@/lib/today-model";
import { botLines, doneMeta, type BotLine, type BotState } from "@/lib/today-detail";
import type { Bot, InstanceInfo } from "@/state/store";
import { CardFoot, DoneTodayCard, TodayCard } from "./TodayCards";
import { say, whenLabel } from "./say";

/** Rows before "and {n} more". */
const TEAM_CAP = 4;

const STATE_KEY: Record<BotState, LocaleKey> = {
  working: "ux.l2a.today.bot.working", waiting: "ux.l2a.today.bot.waiting", ready: "ux.l2a.today.bot.ready",
  noSignal: "ux.l2a.today.bot.noSignal", stopped: "ux.l2a.today.bot.stopped",
};
/** Ready is grey: it says no work is open, not that an answer is sure. */
const TONE: Record<BotState, Tone | undefined> = { working: "accent", waiting: "warn", ready: undefined, noSignal: "bad", stopped: "warn" };

function lastWords(line: BotLine, now: number): string {
  if (!line.last) return t("ux.l2a.today.bot.never");
  return t(line.last.kind === "run" ? "ux.l2a.today.bot.last" : "ux.l2a.today.bot.lastActive", { when: whenLabel(line.last.at, now) });
}

export function TeamToday({ bots, routines, runs, now, onOpen, onHire, children }: {
  bots: readonly Bot[]; routines: readonly Routine[]; runs: readonly RoutineRun[]; now: number;
  onOpen: (botId: string) => void; onHire: () => void; children?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const lines = botLines(bots, routines, runs, now);
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const shown = all || lines.length <= TEAM_CAP + 1 ? lines : lines.slice(0, TEAM_CAP);
  return (
    <TodayCard id="today-team" title={t("ux.l2a.today.bots.title")} flush aside={<Button kind="quiet" icon={Plus} onClick={onHire}>{t("ux.l2a.today.hire")}</Button>}>
      {children}
      <div data-today="team-today">
        <Rows>
          {shown.map((line) => (
            <Row key={line.botId} wrap onOpen={() => onOpen(line.botId)} title={line.name} lead={<span aria-hidden="true"><BotAvatar bot={byId.get(line.botId)!} size={28} state="happy" animated={false} trackPointer={false} /></span>}
              meta={`${lastWords(line, now)} · ${line.next !== null ? t("ux.l2a.today.bot.next", { when: whenLabel(line.next, now) }) : t("ux.l2a.today.bot.noNext")}`}
              trail={<span data-bot-state={line.state}><Badge tone={TONE[line.state]}>{t(STATE_KEY[line.state])}</Badge></span>} />
          ))}
        </Rows>
      </div>
      {shown.length < lines.length && <CardFoot expanded={false} onPress={() => setAll(true)}>{t("ux.l2a.today.needs.more", { n: lines.length - shown.length })}</CardFoot>}
    </TodayCard>
  );
}

export function DoneDetailed({ rows, runs, bots, instances, onOpen, onOpenResults }: {
  rows: readonly DoneRow[]; runs: readonly RoutineRun[]; bots: readonly Bot[]; instances: readonly Pick<InstanceInfo, "instanceId" | "displayName">[];
  onOpen: (row: DoneRow) => void; onOpenResults: () => void;
}) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const detailFor = (row: DoneRow): string => {
    const run = byId.get(row.runId);
    return run ? doneMeta(run, { ...row, time: "" }, bots, instances).map(say).join(" · ") : "";
  };
  return <DoneTodayCard rows={rows} onOpen={onOpen} onOpenResults={onOpenResults} limit={Number.POSITIVE_INFINITY} detailFor={detailFor} />;
}
