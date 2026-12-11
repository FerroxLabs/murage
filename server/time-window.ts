// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The time window of thread_search and memory_search (`since`, `until`). Each end is an ISO date, an ISO date-time, or plain words
// ("yesterday", "last month", "3 weeks ago", "past 10 days", "last tuesday") resolved here, on the owner's calendar (their chosen
// time zone, ownerTimeZone()), against the server clock: "yesterday" at 6 pm in Los Angeles is the Los Angeles yesterday, not UTC's.
// The answer is a half-open span [since, until) in epoch ms: `since` is its first instant, `until` the first instant after it.
import { ownerTimeZone } from "./owner-time-zone.ts";
import { wallClock, wallInstant } from "../shared/zoned-clock.ts";

export interface TimeWindow { since?: number; until?: number }

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7 };
const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/;
export const TIME_WINDOW_HELP = "an ISO date (YYYY-MM-DD), an ISO date-time, or plain words such as yesterday, last week, last month, 3 days ago, past 10 days, last tuesday";

function bad(name: string, value: string): never {
  throw Object.assign(new Error(`${name} "${value.slice(0, 40)}" is not a time: use ${TIME_WINDOW_HELP}`), { status: 400 });
}

/** One end as a span [from, to): a date is its whole day, a date-time its one millisecond, words the stretch they name. */
function span(name: string, value: string, now: number, timeZone: string): [number, number] {
  const text = value.trim().toLowerCase().replace(/\s+/g, " ");
  const [y, mo, d, h, mi, sec] = wallClock(now, timeZone);
  const at = (year: number, month: number, day: number) => wallInstant(timeZone, year, month, day);
  if (ISO.test(value.trim())) {
    const ms = Date.parse(text.length === 10 ? `${text}T00:00:00.000Z` : value.trim());
    if (!Number.isFinite(ms) || (text.length === 10 && new Date(ms).toISOString().slice(0, 10) !== text)) bad(name, value);
    if (text.length !== 10) return [ms, ms + 1];
    // a plain date is that whole day on the owner's calendar
    const date = new Date(ms);
    return [at(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()), at(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)];
  }
  // days are counted on the owner's calendar, never as 24 hours, so a daylight saving change never moves an edge
  const today = (shift: number): [number, number] => [at(y, mo, d + shift), at(y, mo, d + shift + 1)];
  if (text === "now") return [now, now + 1];
  if (text === "today") return today(0);
  if (text === "yesterday") return today(-1);
  const weekday = new Date(Date.UTC(y, mo, d)).getUTCDay();
  const monday = d - ((weekday + 6) % 7);
  const calendar: Record<string, (shift: number) => [number, number]> = {
    week: shift => [at(y, mo, monday + 7 * shift), at(y, mo, monday + 7 * (shift + 1))],
    month: shift => [at(y, mo + shift, 1), at(y, mo + shift + 1, 1)],
    year: shift => [at(y + shift, 0, 1), at(y + shift + 1, 0, 1)],
  };
  let m = /^(this|last|previous) (week|month|year)$/.exec(text);
  if (m) return calendar[m[2]!]!(m[1] === "this" ? 0 : -1);
  // "past 10 days": a rolling stretch ending now
  m = /^(?:past|last) (\d{1,4}|a|an|one) (day|week|month|year)s?$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1;
    if (n < 1) bad(name, value);
    const back = m[2] === "month" ? wallInstant(timeZone, y, mo - n, d, h, mi, sec)
      : m[2] === "year" ? wallInstant(timeZone, y - n, mo, d, h, mi, sec)
      : now - n * UNIT_DAYS[m[2]!]! * DAY;
    return [back, now + 1];
  }
  // "3 weeks ago": the day that long before today
  m = /^(\d{1,4}|a|an|one) (day|week)s? ago$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1;
    if (n < 1) bad(name, value);
    return today(-n * UNIT_DAYS[m[2]!]!);
  }
  m = /^(\d{1,3}|a|an|one) (month|year)s? ago$/.exec(text);
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : 1;
    if (n < 1) bad(name, value);
    return m[2] === "month" ? [at(y, mo - n, d), at(y, mo - n, d + 1)] : [at(y - n, mo, d), at(y - n, mo, d + 1)];
  }
  // "last tuesday" or "tuesday": the most recent such day before today
  m = /^(?:last |on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(text);
  if (m) {
    return today(-(((weekday - WEEKDAYS.indexOf(m[1]!) + 6) % 7) + 1));
  }
  return bad(name, value);
}

/** The window the two ends name. A bad or empty window is a 400 the caller turns into its own refusal. */
export function resolveTimeWindow(ends: { since?: string; until?: string }, now = Date.now(), timeZone = ownerTimeZone()): TimeWindow {
  const out: TimeWindow = {};
  if (ends.since !== undefined) out.since = span("since", ends.since, now, timeZone)[0];
  if (ends.until !== undefined) out.until = span("until", ends.until, now, timeZone)[1];
  if (out.since !== undefined && out.until !== undefined && out.since >= out.until) throw Object.assign(new Error("since is not before until"), { status: 400 });
  return out;
}
