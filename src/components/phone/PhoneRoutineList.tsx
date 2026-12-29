// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX L7 part 2: the Routines tab on a phone is a list by day (Today, Tomorrow,
// Later this week) from L5B's model (routineDayBuckets), not the week grid.
// A row opens the routine sheet, which on a phone has Run now only (Edit and
// delete stay on the computer). New routine opens the sentence sheet, which
// hands the words to the bot's chat. Rendered inside the Routines page chunk,
// so it never touches the first paint.

import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Row, Rows } from "../ui/Row";
import { Badge } from "../ui/Badge";
import { CalendarDays, ChevronRight, Plus } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { occurrenceWords, routineDayBuckets, type RoutineDayBuckets } from "@/lib/routine-sheet-model";
import type { LocaleKey } from "@/locales";

export const PHONE_DAY_KEYS = ["today", "tomorrow", "later"] as const satisfies ReadonlyArray<keyof RoutineDayBuckets>;
const DAY_TITLE: Record<(typeof PHONE_DAY_KEYS)[number], LocaleKey> = {
  today: "ux.l5b.day.today",
  tomorrow: "ux.l5b.day.tomorrow",
  later: "ux.l5b.day.later",
};

export interface PhoneRoutineListProps {
  routines: readonly Routine[];
  botName: (botId: string) => string | undefined;
  now: number;
  onOpen: (routine: Routine) => void;
  /** null when there is no bot to ask */
  onNew: (() => void) | null;
}

export function PhoneRoutineList({ routines, botName, now, onOpen, onNew }: PhoneRoutineListProps) {
  const buckets = routineDayBuckets(routines, now);
  const empty = PHONE_DAY_KEYS.every((key) => buckets[key].length === 0);
  const create = onNew && <Button data-phone-routine-new kind="primary" icon={Plus} onClick={onNew}>{t("ux.l5b.new.button")}</Button>;
  return (
    <div data-phone-routine-list className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] md:hidden">
      {empty && <div data-phone-routine-empty><EmptyState icon={CalendarDays} title={t("ux.l7.routines.empty")} actions={create} /></div>}
      {PHONE_DAY_KEYS.map(key => buckets[key].length > 0 && (
        <section key={key} aria-label={t(DAY_TITLE[key])} data-phone-routine-day={key}>
          <Card title={t(DAY_TITLE[key])}>
            <Rows>{buckets[key].map(({ routine, at }) => (
              <Row key={routine.id} wrap title={<span data-phone-routine-row={routine.id}>{routine.name}</span>}
                meta={[botName(routine.botId), occurrenceWords(at, now)].filter(Boolean).join(" · ")}
                trail={<div className="flex items-center gap-1"><Badge>{t("ux.face-g6c.scheduled")}</Badge><ChevronRight aria-hidden="true" size={16} /></div>}
                onOpen={() => onOpen(routine)} />
            ))}</Rows>
          </Card>
        </section>
      ))}
      {!empty && create}
    </div>
  );
}
