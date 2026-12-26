// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Your day (Today slice 1.0.18; the one look 1.0.27): what still runs between now and the viewer's midnight, from
// dayTimeline (src/lib/today-day.ts). No calendar read. A quiet day shows what is due next; with no routines at all it
// offers a first one, which goes into the Tell box to be read and sent. With routines and nothing due at all there is
// nothing to say, so TodayView does not draw the card (dayShows).
import { CalendarDays } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "@/lib/i18n";
import type { DayTimeline } from "@/lib/today-day";
import { Button } from "@/components/ui/Button";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { Skeleton } from "@/components/ui/Skeleton";
import { CardFoot, TodayCard } from "./TodayCards";
import { clockLabel, whenLabel } from "./say";

export interface YourDayProps {
  timeline: DayTimeline;
  now: number;
  botNames: Readonly<Record<string, string>>;
  /** the Chief's name, for "Tell {chief} ..." (empty when there is no Chief) */
  chiefName: string;
  onOpenRoutines: () => void;
  /** H105: the routines read has answered once; until then no empty-day line (absent = answered). */
  loaded?: boolean;
  /** no bot is working, and that is known */
  idle?: boolean;
  avatar?: (botId: string) => ReactNode;
  /** puts the example sentence in the Tell box; absent with no Chief */
  onTry?: (sentence: string) => void;
}

/** Whether the card has something to say or to do. */
export function dayShows(timeline: DayTimeline, loaded: boolean): boolean {
  return !loaded || !timeline.hasRoutines || timeline.next !== null;
}

export function emptyDayLine(timeline: DayTimeline, now: number, chiefName: string): string {
  if (!timeline.hasRoutines) return chiefName ? t("ux.l2a.today.day.none", { chief: chiefName }) : t("ux.l2a.today.routinesEmpty");
  if (timeline.next) return t("ux.l2a.today.day.empty", { name: timeline.next.name, when: whenLabel(timeline.next.at, now) });
  return t("ux.l2a.today.routinesEmpty");
}

export function YourDay({ timeline, now, botNames, chiefName, onOpenRoutines, loaded = true, idle = false, avatar, onTry }: YourDayProps) {
  const title = t("ux.l2a.today.day.title");
  if (!loaded && timeline.rows.length === 0) {
    return <TodayCard id="today-day" title={title} flush><Skeleton shape="rows" label={t("pill.loading")} count={2} /></TodayCard>;
  }
  if (!timeline.hasRoutines) {
    return (
      <TodayCard id="today-day" title={title} arrowLabel={t("ux.l2a.today.openRoutines")} onArrow={onOpenRoutines}>
        <p>{emptyDayLine(timeline, now, chiefName)}</p>
        {onTry && (
          <div className="t-try">
            <p>{t("ux.l2a.today.trySentence")}</p>
            <Button onClick={() => onTry(t("ux.l2a.today.trySentence"))}>{t("ux.l2a.today.tryIt")}</Button>
          </div>
        )}
      </TodayCard>
    );
  }
  return (
    <TodayCard id="today-day" title={title} flush arrowLabel={t("ux.l2a.today.openRoutines")} onArrow={onOpenRoutines}>
      <p className="t-mark" data-now="">{t("ux.l2a.today.day.now")}{idle && <span>{t("ux.l2a.working.none")}</span>}</p>
      <Rows>
        {timeline.rows.length === 0 && timeline.next
          ? <Row wrap lead={<Lead icon={CalendarDays} />} title={emptyDayLine(timeline, now, chiefName)} onOpen={onOpenRoutines} />
          : timeline.rows.map((row) => {
            const bot = botNames[row.botId] ?? "";
            return (
              <Row key={row.id} wrap onOpen={onOpenRoutines} lead={<span className="t-when">{clockLabel(row.at)}</span>} title={row.name}
                meta={row.everyMinutes !== undefined ? t("ux.l2a.today.day.every", { n: row.everyMinutes }) : undefined}
                trail={bot && <span className="t-who">{avatar?.(row.botId)}<span>{bot}</span></span>} />
            );
          })}
      </Rows>
      {timeline.rows.length > 0 && <p className="t-mark">{t("ux.l2a.today.day.midnight")}</p>}
      {timeline.more > 0 && <CardFoot onPress={onOpenRoutines}>{t("ux.l2a.today.day.more", { n: timeline.more })}</CardFoot>}
    </TodayCard>
  );
}
