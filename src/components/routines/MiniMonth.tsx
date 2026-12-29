import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { Card } from "../ui/Card";
import { IconButton } from "../ui/Button";
import { addDays } from "@/lib/routine-calendar";

const WEEKDAY_LABELS = ["M", "T", "W", "T", "F", "S", "S"];

function startOfMonth(value: number | Date) {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), 1);
}
function sameDay(left: Date, right: Date) {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function moveMonth(date: Date, offset: number) {
  return new Date(date.getFullYear(), date.getMonth() + offset, 1);
}

export interface MiniMonthProps {
  anchor: number;
  daysShown: number;
  onSelect: (at: number) => void;
}

/** A compact, Monday-first month picker for the calendar sidebar. */
export function MiniMonth({ anchor, daysShown, onSelect }: MiniMonthProps) {
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(anchor));

  useEffect(() => {
    setVisibleMonth(startOfMonth(anchor));
  }, [anchor]);

  const days = useMemo(() => {
    const first = startOfMonth(visibleMonth);
    const mondayOffset = (first.getDay() + 6) % 7;
    const gridStart = new Date(first);
    gridStart.setDate(first.getDate() - mondayOffset);

    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(gridStart);
      date.setDate(gridStart.getDate() + index);
      return date;
    });
  }, [visibleMonth]);

  const selected = new Date(anchor);
  const today = new Date();
  const monthLabel = visibleMonth.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });

  return (
    <Card className="shrink-0 select-none p-3" >
      <div className="mb-1 flex items-center justify-between">
        <div className="mr-auto text-[13.5px] font-semibold text-ink">{monthLabel}</div>
        <IconButton name="Previous month" icon={ChevronLeft} onClick={() => setVisibleMonth((month) => moveMonth(month, -1))} />
        <IconButton name="Next month" icon={ChevronRight} onClick={() => setVisibleMonth((month) => moveMonth(month, 1))} />
      </div>
      <div className="grid grid-cols-7 text-center text-[12px] tabular-nums">
        {WEEKDAY_LABELS.map((label, index) => <span key={index} className="py-1 font-semibold text-ink-secondary">{label}</span>)}
        {days.map((date) => {
          const isToday = sameDay(date, today);
          const shown = date.getTime() >= anchor && date.getTime() < addDays(anchor, daysShown);
          return <button type="button" key={date.getTime()} onClick={() => onSelect(date.getTime())}
            aria-label={date.toLocaleDateString(undefined, { dateStyle: "full" })}
            aria-current={isToday ? "date" : undefined} aria-pressed={sameDay(date, selected)}
            className={`grid h-8 place-items-center hover:bg-[var(--sel)] ${shown ? "bg-[var(--tile)]" : ""}`}>
            <span className={`grid size-7 place-items-center rounded-full ${isToday ? "bg-ink font-semibold text-app"
              : date.getMonth() === visibleMonth.getMonth() ? "text-ink" : "text-ink-secondary"}`}>{date.getDate()}</span>
          </button>;
        })}
      </div>
    </Card>
  );
}
