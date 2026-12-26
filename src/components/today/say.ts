// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A TodayText (src/lib/today-model.ts) as words. The owner's own words pass through; a key goes through t(), and a
// count of exactly 1 uses the key's `...One` form when the catalogue has one (the existing plural rule: needsOne,
// appsOne). Today slice 1.0.18.
import { en, type LocaleKey } from "@/locales";
import { CLOCK_OPTIONS, formatClock } from "@/lib/clock-format";
import { t } from "@/lib/i18n";
import type { TodayText } from "@/lib/today-model";

export function say(text: TodayText): string {
  if ("raw" in text) return text.raw;
  const one = `${text.key}One`;
  const key = text.params?.n === 1 && Object.hasOwn(en, one) ? one : text.key;
  return t(key as LocaleKey, text.params);
}

/** The lead line's parts (leadLine) as one sentence: "{n} need you · {n} working · {n} routines ran, {n} did not
 *  finish." Parts at 0 are already dropped; the quiet line is a sentence of its own. */
export function leadSentence(parts: readonly TodayText[]): string {
  const named = (...names: string[]) => parts.filter((part) => "key" in part && names.some((name) => part.key === `ux.l2a.today.lead.${name}`)).map(say);
  const line = [...named("need"), ...named("working"), named("ran", "failed").join(", ")].filter(Boolean).join(" · ");
  return line ? `${line}.` : named("quiet").join("");
}

/** The time of day in the owner's own format (formatClock), the same on every Today block. */
export function clockLabel(at: number): string {
  return formatClock(at);
}

/** "{when}" for a run: the time today, else the weekday and time. */
export function whenLabel(at: number, now: number): string {
  const a = new Date(at), b = new Date(now);
  const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  return sameDay ? clockLabel(at) : new Intl.DateTimeFormat(undefined, { weekday: "long", ...CLOCK_OPTIONS }).format(at);
}
