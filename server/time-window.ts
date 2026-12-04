// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The time window of thread_search and memory_search (`since`, `until`). Each end is an ISO date, an ISO date-time, or plain words
// ("yesterday", "last month", "3 weeks ago", "past 10 days", "last tuesday") resolved here, in UTC, against the server clock.
// The answer is a half-open span [since, until) in epoch ms: `since` is its first instant, `until` the first instant after it.

export interface TimeWindow { since?: number; until?: number }

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7 };
const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/;
export const TIME_WINDOW_HELP = "an ISO date (YYYY-MM-DD), an ISO date-time, or plain words such as yesterday, last week, last month, 3 days ago, past 10 days, last tuesday";

const startOfDay = (ms: number) => Math.floor(ms / DAY) * DAY;
const monthStart = (ms: number, shift = 0) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + shift, 1); };
const yearStart = (ms: number, shift = 0) => Date.UTC(new Date(ms).getUTCFullYear() + shift, 0, 1);
/** Monday 00:00 UTC of the week holding `ms`. */
const weekStart = (ms: number, shift = 0) => { const day = startOfDay(ms); return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY + shift * 7 * DAY; };

function bad(name: string, value: string): never {
  throw Object.assign(new Error(`${name} "${value.slice(0, 40)}" is not a time: use ${TIME_WINDOW_HELP}`), { status: 400 });
}

/** One end as a span [from, to): a date is its whole day, a date-time its one millisecond, words the stretch they name. */
function span(name: string, value: string, now: number): [number, number] {
  const text = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (ISO.test(value.trim())) {
    const ms = Date.parse(text.length === 10 ? `${text}T00:00:00.000Z` : value.trim());
    if (!Number.isFinite(ms) || (text.length === 10 && new Date(ms).toISOString().slice(0, 10) !== text)) bad(name, value);
    return text.length === 10 ? [ms, ms + DAY] : [ms, ms + 1];
  }
  const today = startOfDay(now);
  if (text === "now") return [now, now + 1];
  if (text === "today") return [today, today + DAY];
  if (text === "yesterday") return [today - DAY, today];
  const calendar: Record<string, (shift: number) => [number, number]> = {
    week: shift => [weekStart(now, shift), weekStart(now, shift + 1)],
    month: shift => [monthStart(now, shift), monthStart(now, shift + 1)],
    year: shift => [yearStart(now, shift), yearStart(now, shift + 1)],
  };
  let m = /^(this|last|previous) (week|month|year)$/.exec(text);
  if (m) return calendar[m[2]!]!(m[1] === "this" ? 0 : -1);
  // "past 10 days": a rolling stretch ending now
  m = /^(?:past|last) (\d{1,4}|a|an|one) (day|week|month|year)s?$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1;
    if (n < 1) bad(name, value);
    const d = new Date(now);
    const back = m[2] === "month" ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds())
      : m[2] === "year" ? Date.UTC(d.getUTCFullYear() - n, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds())
      : now - n * UNIT_DAYS[m[2]!]! * DAY;
    return [back, now + 1];
  }
  // "3 weeks ago": the day that long before today
  m = /^(\d{1,4}|a|an|one) (day|week)s? ago$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1;
    if (n < 1) bad(name, value);
    const day = today - n * UNIT_DAYS[m[2]!]! * DAY;
    return [day, day + DAY];
  }
  m = /^(\d{1,3}|a|an|one) (month|year)s? ago$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1, d = new Date(now);
    if (n < 1) bad(name, value);
    const day = m[2] === "month" ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate()) : Date.UTC(d.getUTCFullYear() - n, d.getUTCMonth(), d.getUTCDate());
    return [day, day + DAY];
  }
  // "last tuesday" or "tuesday": the most recent such day before today
  m = /^(?:last |on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(text);
  if (m) {
    const back = ((new Date(today).getUTCDay() - WEEKDAYS.indexOf(m[1]!) + 6) % 7) + 1;
    return [today - back * DAY, today - (back - 1) * DAY];
  }
  return bad(name, value);
}

/** The window the two ends name. A bad or empty window is a 400 the caller turns into its own refusal. */
export function resolveTimeWindow(ends: { since?: string; until?: string }, now = Date.now()): TimeWindow {
  const out: TimeWindow = {};
  if (ends.since !== undefined) out.since = span("since", ends.since, now)[0];
  if (ends.until !== undefined) out.until = span("until", ends.until, now)[1];
  if (out.since !== undefined && out.until !== undefined && out.since >= out.until) throw Object.assign(new Error("since is not before until"), { status: 400 });
  return out;
}
