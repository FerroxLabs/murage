// Turning banked token/cost figures into something a header chip can show.
// Pure, so the numbers can be tested without the components.
import type { Bot, TaskUsage } from "@/state/store";
import { usageMonthKey, usageMonthTokens, type UsageMonth } from "../../shared/usage-month";

export const EMPTY_USAGE: TaskUsage = { input: 0, output: 0, costUsd: null, turns: 0 };

/** True when a stored cost is a real number (not null, NaN, or Infinity). */
export function hasFiniteCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Sum a set of usages; cost stays null until any of them has one. */
export function sumUsage(items: Array<TaskUsage | undefined>): TaskUsage {
  const out: TaskUsage = { ...EMPTY_USAGE };
  for (const u of items) {
    if (!u) continue;
    out.input += u.input;
    out.output += u.output;
    out.turns += u.turns;
    if (hasFiniteCost(u.cachedInput)) out.cachedInput = (out.cachedInput ?? 0) + u.cachedInput;
    if (hasFiniteCost(u.costUsd)) out.costUsd = (out.costUsd ?? 0) + u.costUsd;
  }
  // A record with input but no cache count leaves the whole split unknown.
  // Treating the missing count as zero would call its input all new text.
  if (items.some((u) => u && u.input > 0 && !cachedKnown(u))) delete out.cachedInput;
  return out;
}

/** The engine reported how much input came from its cache. A missing count
 * is unknown, not zero (upstream OpenMausBot #1673). */
export function cachedKnown(u: Pick<TaskUsage, "cachedInput">): boolean {
  return hasFiniteCost(u.cachedInput);
}

export function botUsage(bot: Pick<Bot, "tasks" | "usageTotal">): TaskUsage {
  // The server sums every task; the list a frame carries is only a window of them.
  const total = bot.usageTotal;
  if (!total) return sumUsage((bot.tasks ?? []).map((t) => t.usage));
  // A cache count the server marks incomplete covers only some of the input; reading it as the whole would call the rest new text.
  // Records saved before the marks carry no mark at all: their split stands by the old rule (cacheUnmarkedOnly).
  if (total.usageAccounting?.cacheComplete === false && !total.cacheUnmarkedOnly && total.cachedInput !== undefined) {
    const { cachedInput: _partial, ...unknownSplit } = total;
    return unknownSplit;
  }
  return total;
}

/** 950 → "950", 12_400 → "12.4k", 2_300_000 → "2.3M" */
export function formatTokens(n: number): string {
  if (!hasFiniteCost(n)) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${trim(n / 1000)}k`;
  return `${trim(n / 1_000_000)}M`;
}
const trim = (x: number) => (x >= 100 ? Math.round(x).toString() : x.toFixed(1).replace(/\.0$/, ""));

/** Task-picker variant: hide unused tasks and spell out small counts. */
export function formatTaskTokens(total: number): string | null {
  if (!Number.isFinite(total) || total < 1) return null;
  const n = Math.trunc(total);
  if (n < 1000) return n === 1 ? "1 token" : `${n} tokens`;
  const kTenths = Math.round(n / 100);
  if (kTenths < 10_000) return `${formatTenths(kTenths)}k`;
  return `${formatTenths(Math.round(n / 100_000))}M`;
}

const formatTenths = (value: number) => {
  const fraction = value % 10;
  return fraction === 0 ? `${value / 10}` : `${(value - fraction) / 10}.${fraction}`;
};

/** Dollars, with enough precision that a cheap turn isn't "$0.00". */
export function formatUsd(usd: number): string {
  if (!hasFiniteCost(usd)) return "";
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/** How much of `input` the provider served from its prompt cache. Clamped to
 * `input` so a provider that reports cache reads outside its input figure
 * can never produce a negative "fresh" number. */
export function cachedInput(u: TaskUsage): number {
  return hasFiniteCost(u.cachedInput) ? Math.min(Math.max(0, u.cachedInput), u.input) : 0;
}

/** Fresh tokens: what this conversation actually consumed, once the context
 * re-read is taken out.
 *
 * The whole thread rides along on every turn, so `input` counts the same
 * text once per turn — thirty turns over a large thread reaches millions
 * without the person having written anything much. That total is arithmetically
 * true and reads as a runaway meter. Cached input is the machine re-reading
 * its own notes; it is not what someone means by "how much have I used". */
export function freshTokens(u: TaskUsage): number {
  return Math.max(0, u.input - cachedInput(u)) + u.output;
}

/** The chip text. Empty string when nothing has been spent — a fresh task
 * shows no chip.
 *
 * A cost figure appears only when the engine is metered, because only then
 * is it money. On a subscription the same number is a tariff comparison
 * nobody is being charged, and a running dollar total in the header of a
 * conversation you are already paying a flat fee for is alarming in a way
 * that changes behaviour: people use the thing less to avoid a bill that
 * does not exist. It stays available in the tooltip and the Usage panel,
 * where there is room to caption it honestly. */
export function usageChip(u: TaskUsage, billing?: "metered" | "subscription"): string {
  if (u.turns === 0 && u.input + u.output === 0) return "";
  const parts = [`${formatTokens(freshTokens(u))} tok`];
  if (billing === "metered" && hasFiniteCost(u.costUsd)) parts.push(formatUsd(u.costUsd));
  return parts.join(" · ");
}

/** One row of "This month by bot". */
export interface MonthUsageRow<B> { bot: B; replies: number; tokens: number; input: number; output: number; cachedInput?: number; since: number }

/** The bots that used anything in `at`'s local month, busiest first. Bots with no bucket for the month are left out. */
export function monthUsageRows<B extends { usageMonths?: Record<string, UsageMonth> }>(bots: readonly B[], at: number = Date.now()): MonthUsageRow<B>[] {
  const key = usageMonthKey(at);
  const rows: MonthUsageRow<B>[] = [];
  for (const bot of bots) {
    const m = bot.usageMonths?.[key];
    if (!m || m.replies <= 0) continue;
    rows.push({ bot, replies: m.replies, tokens: usageMonthTokens(m), input: m.input, output: m.output, ...(typeof m.cachedInput === "number" ? { cachedInput: m.cachedInput } : {}), since: m.since });
  }
  return rows.sort((a, b) => b.tokens - a.tokens || b.replies - a.replies);
}

/** The day this month's counting began when it was after the 1st (the data began mid-month), else null. */
export function monthCountingStart(rows: ReadonlyArray<{ since: number }>): number | null {
  if (rows.length === 0) return null;
  const first = Math.min(...rows.map((r) => r.since));
  return new Date(first).getDate() > 1 ? first : null;
}

/** What the Export file holds: one line per bot, the same numbers the table shows. */
export function usageCsv(rows: Array<{ name: string; replies: number; tokens: number }>): string {
  const cell = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return ["Bot,Replies,Tokens", ...rows.map((row) => `${cell(row.name)},${row.replies},${row.tokens}`)].join("\n") + "\n";
}

