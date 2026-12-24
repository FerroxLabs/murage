// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner's wall clock in a named time zone, for code whose own clock is another zone: the server's day words (time-window.ts)
// and the routine calendar, which runs in the computer's zone while the server fires daily routines in the owner's chosen zone.

export type WallClock = [year: number, month: number, day: number, hour: number, minute: number, second: number];

/** The wall clock at `ms` in `timeZone`: year, month (0-11), day, hour, minute, second. */
const formats = new Map<string, Intl.DateTimeFormat>();
export function wallClock(ms: number, timeZone: string): WallClock {
  let format = formats.get(timeZone);
  if (!format) formats.set(timeZone, format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }));
  const parts = Object.fromEntries(format
    .formatToParts(ms).map(part => [part.type, Number(part.value)]));
  return [parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24, parts.minute!, parts.second!];
}

/** The instant `timeZone`'s wall clock reads this time (fields may overflow, as Date.UTC allows), resolved as a local Date
 * resolves it, so it matches a server that runs in that zone: a time read twice (clocks back) is the first, a time that never
 * shows (clocks forward) is read with the offset before the change (02:30 on a spring-forward night is 03:30). */
export function wallInstant(timeZone: string, year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const wanted = Date.UTC(year, month, day, hour, minute, second);
  const offset = (ms: number) => Date.UTC(...wallClock(ms, timeZone)) - Math.floor(ms / 1000) * 1000;
  const before = wanted - offset(wanted - 86_400_000), after = wanted - offset(wanted + 86_400_000);
  const shows = [before, after].filter((at) => Date.UTC(...wallClock(at, timeZone)) === wanted);
  return shows.length ? Math.min(...shows) : before;
}
