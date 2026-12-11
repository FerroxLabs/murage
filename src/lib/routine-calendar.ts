import type { Routine, RoutineRun, RoutineSchedule } from "./routines";
import { wallClock, wallInstant } from "../../shared/zoned-clock";

export const CALENDAR_SLOT_MINUTES = 5;
const ROUTINE_MARKER_MINUTES = 30;
/** A new one-time routine's default moment is never closer than this, so filling the form in does not carry it into the past. */
export const DEFAULT_ONCE_LEAD_MINUTES = 2;

/** The default time for a new one-time routine: the next 5-minute mark (local) at least DEFAULT_ONCE_LEAD_MINUTES ahead. */
export function defaultOnceMoment(now: number): number {
  const step = CALENDAR_SLOT_MINUTES * 60_000;
  const offset = new Date(now).getTimezoneOffset() * 60_000;
  return Math.ceil((now + DEFAULT_ONCE_LEAD_MINUTES * 60_000 - offset) / step) * step + offset;
}
const MAX_RECEIPTS_PER_ROUTINE_PER_RANGE = 12;

export type RoutineCalendarItem = {
  id: string;
  at: number;
  durationMinutes: number;
  routine: Routine | null;
  run: RoutineRun | null;
};

export type CalendarCollisionItem = {
  id: string;
  at: number;
  durationMinutes: number;
};

export type CalendarCollisionLayout = {
  column: number;
  columns: number;
};

export function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function addDays(at: number, days: number): number {
  const date = new Date(at);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

export function startOfWeek(at: number): number {
  const date = new Date(startOfDay(at));
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
}

// A daily schedule's "09:00" and weekdays are the owner's clock: the server fires them in the owner's chosen zone
// (server/owner-time-zone.ts). The grid runs in the computer's zone, so with `timeZone` (the owner's) these place and read
// a daily time on that clock; without it, the computer's clock.

/** The moment `time` falls on the date of grid day `day`, on the owner's clock when `timeZone` is given. */
export function atLocalTime(day: number, time: string, timeZone?: string): number {
  const [hour, minute] = time.split(":").map(Number);
  const date = new Date(day);
  if (timeZone) return wallInstant(timeZone, date.getFullYear(), date.getMonth(), date.getDate(), hour, minute);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

/** The moment `time` falls on the owner's date of `at` (an instant, not a grid day), on the owner's clock when `timeZone` is given. */
export function atOwnerTime(at: number, time: string, timeZone?: string): number {
  if (!timeZone) return atLocalTime(at, time);
  const [hour, minute] = time.split(":").map(Number);
  const [year, month, day] = wallClock(at, timeZone);
  return wallInstant(timeZone, year, month, day, hour, minute);
}

/** The weekday (0 = Sunday) of `at` on the owner's clock when `timeZone` is given. */
export function localWeekday(at: number, timeZone?: string): number {
  if (!timeZone) return new Date(at).getDay();
  const [year, month, day] = wallClock(at, timeZone);
  return new Date(Date.UTC(year, month, day)).getUTCDay();
}

export function toLocalDateInput(at: number): string {
  const date = new Date(at - new Date(at).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 10);
}

export function toLocalTimeInput(at: number, timeZone?: string): string {
  if (timeZone) { const [, , , hour, minute] = wallClock(at, timeZone); return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`; }
  const date = new Date(at - new Date(at).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(11, 16);
}

export function fromLocalDateAndTime(date: string, time: string): number {
  return new Date(`${date}T${time}`).getTime();
}

export function snapMinutes(minutes: number, increment = CALENDAR_SLOT_MINUTES): number {
  return Math.max(0, Math.min(24 * 60 - increment, Math.round(minutes / increment) * increment));
}

/**
 * Assign overlapping events to stable, side-by-side columns. Adjacent events can
 * reuse a column, while overlap chains share one column count so cards never
 * cover each other as a cluster grows.
 */
export function packCalendarCollisions(
  items: readonly CalendarCollisionItem[],
): Map<string, CalendarCollisionLayout> {
  // Short events keep a 16px hit target in the renderer. Pack against that
  // same visual footprint so adjacent five-minute cards never cover each other.
  const visualEnd = (item: CalendarCollisionItem) =>
    item.at + Math.max(15, item.durationMinutes) * 60_000;
  const sorted = [...items].sort((left, right) =>
    left.at - right.at
    || visualEnd(left) - visualEnd(right)
    || left.id.localeCompare(right.id),
  );
  const result = new Map<string, CalendarCollisionLayout>();

  for (let cursor = 0; cursor < sorted.length;) {
    const cluster: CalendarCollisionItem[] = [];
    let clusterEnd = sorted[cursor]!.at;
    while (cursor < sorted.length) {
      const item = sorted[cursor]!;
      if (cluster.length > 0 && item.at >= clusterEnd) break;
      cluster.push(item);
      clusterEnd = Math.max(clusterEnd, visualEnd(item));
      cursor += 1;
    }

    const columnEnds: number[] = [];
    const assignments = cluster.map((item) => {
      const available = columnEnds.findIndex((end) => end <= item.at);
      const column = available === -1 ? columnEnds.length : available;
      columnEnds[column] = visualEnd(item);
      return { id: item.id, column };
    });
    const columns = Math.max(1, columnEnds.length);
    for (const assignment of assignments) {
      result.set(assignment.id, { column: assignment.column, columns });
    }
  }

  return result;
}

/** Format a local UTC offset in the compact style used by calendar gutters. */
export function formatGmtOffset(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "GMT+0";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const hours = Math.floor(absolute / 60);
  const minutes = absolute % 60;
  return `GMT${sign}${hours}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}`;
}

export function slotAt(day: number, clientY: number, top: number, hourHeight: number): number {
  const minutes = snapMinutes(((clientY - top) / hourHeight) * 60);
  const date = new Date(day);
  date.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return date.getTime();
}

export function scheduleAt(schedule: RoutineSchedule, occurrenceAt: number, nextAt: number, timeZone?: string): RoutineSchedule {
  if (schedule.type === "once") return { type: "once", at: nextAt };
  // a limit reset is not a time: moving its marker changes nothing
  if (schedule.type === "limit_reset") return { ...schedule };
  // a connected-app routine has no time: dragging it changes nothing (1.0.11 APP-TRIGGERS)
  if (schedule.type === "app_event") return { ...schedule };
  if (schedule.type === "interval") {
    return {
      type: "interval",
      everyMinutes: schedule.everyMinutes,
      anchorAt: schedule.anchorAt + (nextAt - occurrenceAt),
    };
  }
  const dayDelta = localWeekday(nextAt, timeZone) - localWeekday(occurrenceAt, timeZone);
  return {
    type: "daily",
    time: toLocalTimeInput(nextAt, timeZone),
    weekdays: schedule.weekdays.map((weekday) => ((weekday + dayDelta) % 7 + 7) % 7).sort(),
  };
}

export function projectedRoutineItems(
  routines: Routine[],
  runs: RoutineRun[],
  from: number,
  to: number,
  timeZone?: string,
): RoutineCalendarItem[] {
  const routineById = new Map(routines.map((routine) => [routine.id, routine]));
  const receiptCounts = new Map<string, number>();
  const visibleRuns = runs
    .filter((run) => run.scheduledFor >= from && run.scheduledFor < to)
    .sort((left, right) => right.scheduledFor - left.scheduledFor)
    .filter((run) => {
      if (run.status === "queued" || run.status === "running" || run.status === "waiting" || run.status === "needs-you") {
        return true;
      }
      // A routine may later be edited or deleted, so the current definition
      // cannot safely tell us whether its history came from a dense interval.
      // Keep active receipts unbounded above, while trimming terminal history.
      const count = receiptCounts.get(run.routineId) ?? 0;
      if (count >= MAX_RECEIPTS_PER_ROUTINE_PER_RANGE) return false;
      receiptCounts.set(run.routineId, count + 1);
      return true;
    });
  const items: RoutineCalendarItem[] = visibleRuns
    .map((run) => ({
      id: `run-${run.id}`,
      at: run.scheduledFor,
      durationMinutes: ROUTINE_MARKER_MINUTES,
      routine: routineById.get(run.routineId) ?? null,
      run,
    }));

  const hasReceipt = (routineId: string, at: number) =>
    runs.some((run) => run.routineId === routineId && Math.abs(run.scheduledFor - at) < 60_000);

  for (const routine of routines) {
    if (!routine.enabled) continue;
    if (routine.schedule.type === "once") {
      const at = routine.schedule.at;
      if (at >= from && at < to && !hasReceipt(routine.id, at)) {
        items.push({
          id: `next-${routine.id}-${at}`,
          at,
          durationMinutes: ROUTINE_MARKER_MINUTES,
          routine,
          run: null,
        });
      }
      continue;
    }
    // a limit reset routine's only known time is its persisted nextRunAt, as an interval's is
    if (routine.schedule.type === "interval" || routine.schedule.type === "limit_reset") {
      // The scheduler deliberately skips overlapping and stale interval ticks.
      // Its persisted nextRunAt is the only future occurrence users can act on;
      // reconstructing an unreceipted tick would resurrect work it skipped.
      const at = routine.nextRunAt;
      if (at != null && at >= from && at < to && !hasReceipt(routine.id, at)) {
        items.push({
          id: `next-${routine.id}-${at}`,
          at,
          durationMinutes: ROUTINE_MARKER_MINUTES,
          routine,
          run: null,
        });
      }
      continue;
    }
    // a connected-app routine runs when its app sends an event: it has no place on the grid
    if (routine.schedule.type === "app_event") continue;
    // a day either side: on the owner's clock a run can fall on the grid's previous or next date
    for (let day = addDays(startOfDay(from), -1); day < addDays(to, 1); day = addDays(day, 1)) {
      if (!routine.schedule.weekdays.includes(new Date(day).getDay())) continue;
      const at = atLocalTime(day, routine.schedule.time, timeZone);
      if (at >= from && at < to && at >= routine.createdAt && !hasReceipt(routine.id, at)) {
        items.push({
          id: `next-${routine.id}-${at}`,
          at,
          durationMinutes: ROUTINE_MARKER_MINUTES,
          routine,
          run: null,
        });
      }
    }
  }
  return items.sort((left, right) => left.at - right.at);
}

export function calendarRangeLabel(from: number, days: number): string {
  const to = addDays(from, days - 1);
  const start = new Date(from);
  const end = new Date(to);
  if (days === 1) {
    return start.toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" });
  }
  if (start.getMonth() === end.getMonth()) {
    return `${start.toLocaleDateString([], { month: "long" })} ${start.getDate()} to ${end.getDate()}, ${end.getFullYear()}`;
  }
  return `${start.toLocaleDateString([], { month: "short", day: "numeric" })} to ${end.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}`;
}

/** The two time lines under an event's title, each saying what it is: this
 * occurrence (a run that happened says "Ran") and the schedule behind it. A
 * one-off shown at its own scheduled time has one time, said once. */
export function eventTimeCaption(input: {
  ran: boolean;
  at: number;
  when: string;
  schedule: { type: string; at?: number } | null;
  scheduleText: string | null;
}): { occurrence: string; schedule: string | null } {
  const occurrence = input.ran ? `Ran ${input.when}` : input.when;
  if (!input.schedule || !input.scheduleText) return { occurrence, schedule: null };
  if (input.schedule.type === "once") {
    if (!input.ran && input.schedule.at === input.at) return { occurrence, schedule: null };
    return { occurrence, schedule: `Scheduled for ${input.scheduleText}` };
  }
  return { occurrence, schedule: `Repeats: ${input.scheduleText}` };
}
