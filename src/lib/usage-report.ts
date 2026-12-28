// The whole report behind a usage figure. The bot's Usage page shows it (BotUsagePage.tsx), so it loads with
// Settings and stays out of the first paint (lib/usage.ts, which holds the figure itself).
import type { Bot, TaskUsage } from "@/state/store";
import { cachedInput, cachedKnown, formatTokens, formatUsd, freshTokens, hasFiniteCost } from "@/lib/usage";

/** The in/out breakdown behind the headline figure, with the cached share
 * called out when there is one: "88.2k in (79k cached) · 1.2k out". The
 * headline counts every token the model processed — five short messages
 * on a thread with a system prompt and tool schemas really do cost the
 * model ~17k tokens of reading each turn — so the breakdown is where the
 * "was that really 100k?" question gets answered. */
export function usageDetail(u: TaskUsage): string {
  const input = cachedKnown(u) ? `${formatTokens(u.input)} in (${formatTokens(cachedInput(u))} cached)` : `${formatTokens(u.input)} in`;
  return `${input} · ${formatTokens(u.output)} out`;
}

/** How to caption a cost figure given how the engine is billed. */
export function costCaption(billing: "metered" | "subscription" | undefined): string {
  if (billing === "subscription") return "equivalent: on your subscription, not billed";
  if (billing === "metered") return "billed to your API key";
  return "as reported by the engine";
}

/** One line of the usage report. The `id` is what a test — or a later
 * redesign — names a line by, so the prose can be improved without
 * rewriting the assertions that guard it. */
export interface UsageReportLine {
  id: "stale" | "turns" | "breakdown" | "fresh" | "cache-note" | "no-cache" | "cost" | "no-cost";
  text: string;
}

export interface UsageReportContext {
  billing?: "metered" | "subscription";
  /** A turn is in flight. `usage` is banked once per SETTLED turn, so while
   * this is true every figure below is the one from before the current turn
   * started. Saying so is the difference between a stale number and a lie. */
  busy?: boolean;
  activity?: Bot["activity"];
}

/** True when the bot has a turn running, so the banked figures are behind. */
export function isMidTurn(context: UsageReportContext): boolean {
  return Boolean(context.busy) || context.activity === "working";
}

/** The whole report behind the chip, as lines.
 *
 * ALWAYS THE SAME SHAPE. The old `title` assembled this list with `.filter`,
 * so an engine that reports no cache and no cost silently rendered a two-line
 * stub — measured live as "4 turns / 313k in · 1.3k out" against five lines on
 * a Claude bot — with nothing saying why three lines were missing. Absence is
 * a fact about the engine and it is now stated, not omitted. */
export function usageReport(u: TaskUsage, context: UsageReportContext = {}): UsageReportLine[] {
  const lines: UsageReportLine[] = [];
  if (isMidTurn(context)) {
    lines.push({
      id: "stale",
      text: "Working now; these are the last settled turn's figures. They update when this turn finishes.",
    });
  }
  lines.push({ id: "turns", text: `${u.turns} turn${u.turns === 1 ? "" : "s"}` });
  // The headline is fresh tokens; this is the full arithmetic behind it, so
  // the two can be reconciled instead of looking like a discrepancy.
  lines.push({ id: "breakdown", text: usageDetail(u) });
  if (cachedKnown(u)) {
    lines.push({ id: "fresh", text: `${formatTokens(freshTokens(u))} tok new: the figure on the chip` });
    // the whole thread rides along on every turn, so most of "in" is the
    // model re-reading what it already saw — say so, or the figure reads as
    // a bug (issue #527)
    lines.push({ id: "cache-note", text: "cached = context re-read each turn, not new text" });
  } else {
    // Not silence. Without this line the two above simply vanish and the
    // reader is left to guess whether the engine has no cache or the app
    // lost the number.
    lines.push({
      id: "no-cache",
      text: "no cached input reported by this engine; the chip is the whole in + out figure",
    });
  }
  lines.push(
    hasFiniteCost(u.costUsd)
      // Kept here whatever the billing, because there is room to say what it
      // is. Only the chip itself withholds it on a subscription.
      ? { id: "cost", text: `${formatUsd(u.costUsd)} ${costCaption(context.billing)}` }
      : { id: "no-cost", text: "no cost reported by this engine" },
  );
  return lines;
}
