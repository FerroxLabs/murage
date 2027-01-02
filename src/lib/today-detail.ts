// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's Detailed view (Today slice 1.0.18, designs/TODAY-SLICE-1104.md section 2b): pure models, no reads, no
// timers, no model call. Every block reads data the store already holds.
//   spendCard     D3: paid amounts or run counts by local day. Coverage follows the store's trim (2,000 runs, terminal runs trimmed oldest first).
//   botLines      D4: one line per visible bot: state, last run (or last active), next run.
//   doneMeta      D2: run duration and payer from the receipt.
//   routinesLine  D5: ran, failed and the next run.
// One clock for the whole page: the viewer's (days are local calendar days, right on 23 and 25 hour days).
import { ROUTINE_PAYERS_SHOWN } from "../../shared/routine-run";
import type { Routine, RoutineRun } from "@/lib/routines";
import type { TodayText } from "@/lib/today-model";
import { formatUsd } from "@/lib/usage";
import { workingNow } from "@/lib/working-now";
import { formatElapsed } from "@/lib/working-time";
import type { Bot } from "@/state/store";

/** The store keeps this many routine runs (`MAX_ROUTINE_RUNS`, store.tsx); at the cap the oldest terminal runs are gone. */
export const TODAY_RUNS_HELD = 2_000;
/** Bars on the spend card: 6 days and today. */
export const SPEND_BAR_DAYS = 7;
/** Days before today the usual is taken from, and how many of them must report a cost. */
const USUAL_DAYS = 7;
const USUAL_MIN = 3;

const TERMINAL = new Set<RoutineRun["status"]>(["completed", "failed", "cancelled", "missed"]);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** A run that ended while it still waited in line for its first folder, computer or browser did nothing. */
const startedWork = (run: Pick<RoutineRun, "status" | "startedAt" | "seatWait">) =>
  run.status === "completed" || (run.status !== "missed" && finite(run.startedAt) && !run.seatWait);
const runAt = (run: RoutineRun) => run.finishedAt ?? run.scheduledFor;
const dayStart = (at: number, offset = 0) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime(); };
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

type CostRun = Pick<RoutineRun, "cost" | "payer">;
const amount = (cost?: number | null) => finite(cost) && cost >= 0 ? cost : null;

function payment(run: CostRun) {
  const payer = ROUTINE_PAYERS_SHOWN ? run.payer : undefined;
  if (payer && payer.kind !== "unknown" && typeof payer.name === "string" && payer.name.trim()) {
    if (payer.kind === "flux") return { kind: payer.kind, name: payer.name, value: amount(payer.charge) };
    if (payer.kind === "subscription" || payer.kind === "own-key" || payer.kind === "local")
      return { kind: payer.kind, name: payer.name, value: payer.kind === "local" ? null : amount(run.cost) };
  }
  return { kind: "unknown" as const, name: "", value: amount(run.cost) };
}

/** What is proven paid for some of a run whose payer as a whole is not known. */
function paidParts(run: CostRun) {
  const parts = ROUTINE_PAYERS_SHOWN && run.payer?.kind === "unknown" && Array.isArray(run.payer.parts) ? run.payer.parts : [];
  return parts.filter(part => (part.kind === "flux" || part.kind === "own-key") && typeof part.name === "string" && part.name.trim() && amount(part.amount))
    .map(({ kind, name, amount: value }) => ({ kind, name, value }));
}

export function workTime(runs: readonly RoutineRun[]) {
  let ms = 0;
  for (const { startedAt, finishedAt } of runs) {
    if (!finite(startedAt) || !finite(finishedAt) || finishedAt < startedAt) return null;
    ms += finishedAt - startedAt;
  }
  return ms;
}

export function byPayer(runs: readonly RoutineRun[]) {
  const groups = new Map<string, ReturnType<typeof payment> & { count: number }>();
  // A part adds its amount, not a run: its run is counted under "unknown".
  for (const [item, one] of runs.flatMap(run => [[payment(run), 1] as const, ...paidParts(run).map(part => [part, 0] as const)])) {
    const key = JSON.stringify([item.kind, item.name, item.value === null]);
    const group = groups.get(key);
    if (!group) groups.set(key, { ...item, count: one });
    else {
      group.count += one;
      if (group.value !== null && item.value !== null) group.value += item.value;
    }
  }
  const rank = { flux: 0, "own-key": 1, subscription: 2, local: 3, unknown: 4 };
  return [...groups.values()].sort((a, b) => rank[a.kind] - rank[b.kind]);
}

export interface SpendDay {
  start: number;
  kind: "cost" | "unreported" | "empty" | "uncovered";
  total: number;
  runs: number;
  /** Metered runs without a usable amount. */
  unreportedRuns: number;
}

export type SpendCard =
  | { state: "tooMany" }
  | { state: "none" }
  | { state: "ok"; days: SpendDay[]; today: SpendDay; usual: number | null; paid: boolean; receipts: RoutineRun[] };

/** D3. `runs` is the whole held list (`state.routineRuns`). */
export function spendCard(runs: readonly RoutineRun[], now: number): SpendCard {
  const todayStart = dayStart(now);
  // At the cap the store dropped the oldest terminal runs: days start covered the day after the oldest one still held.
  let coveredFrom = Number.NEGATIVE_INFINITY;
  if (runs.length >= TODAY_RUNS_HELD) {
    let oldest = Number.POSITIVE_INFINITY;
    for (const run of runs) if (TERMINAL.has(run.status) && finite(run.scheduledFor)) oldest = Math.min(oldest, run.scheduledFor);
    if (Number.isFinite(oldest)) coveredFrom = dayStart(oldest, 1);
    if (coveredFrom > todayStart) return { state: "tooMany" };
  }
  // Today and the USUAL_DAYS before it, oldest first.
  const starts = Array.from({ length: USUAL_DAYS + 1 }, (_, i) => dayStart(now, i - USUAL_DAYS));
  const index = new Map(starts.map((start, i) => [start, i]));
  const receipts: RoutineRun[] = [];
  const sums = starts.map(() => ({ total: 0, runs: 0, finite: 0, missing: 0, unknown: false }));
  for (const run of runs) {
    if (!TERMINAL.has(run.status) || !startedWork(run)) continue;
    const at = runAt(run);
    if (!finite(at) || at > now) continue;
    const i = index.get(dayStart(at));
    if (i === undefined) continue;
    const day = sums[i]!;
    day.runs += 1;
    if (starts[i] === todayStart) receipts.push(run);
    const { kind, value } = payment(run);
    if (kind === "unknown") day.unknown = true;
    for (const part of paidParts(run)) { day.total += part.value; day.finite++; }
    if (kind !== "flux" && kind !== "own-key") continue;
    if (value === null) day.missing++;
    else { day.total += value; day.finite++; }
  }
  const paid = sums.at(-1)!.finite > 0;
  const days: SpendDay[] = starts.map((start, i) => {
    const sum = sums[i]!;
    const kind = start < coveredFrom ? "uncovered" : !sum.runs ? "empty"
      : paid && !sum.finite && (sum.missing || sum.unknown) ? "unreported" : "cost";
    return { start, kind, total: kind === "cost" ? paid ? sum.total : sum.runs : 0, runs: sum.runs, unreportedRuns: sum.missing };
  });
  if (!days.some(day => day.runs && day.kind !== "uncovered")) return { state: "none" };
  const before = days.slice(0, USUAL_DAYS).filter(day => day.kind === "cost").map(day => day.total);
  return {
    state: "ok", paid, receipts,
    days: days.slice(days.length - SPEND_BAR_DAYS),
    today: days[days.length - 1]!,
    usual: before.length >= USUAL_MIN ? median(before) : null,
  };
}

/** The spend card's words, as TodayText: the today line, the partial line, the usual line. */
export function spendLines(card: Extract<SpendCard, { state: "ok" }>): { today: TodayText; partial: TodayText | null; leftOut: TodayText | null; partly: TodayText | null; usual: TodayText } {
  const { today, receipts, paid, usual } = card;
  const groups = byPayer(receipts);
  const plans = groups.filter(group => group.kind === "subscription");
  const names = new Set(plans.map(group => group.name));
  const partly = receipts.filter(run => paidParts(run).length).length;
  const unknown = groups.reduce((n, group) => group.kind === "unknown" ? n + group.count : n, 0) - partly;
  const allCovered = plans.length > 0 && plans.length === groups.length;
  return {
    today: paid ? { key: "ux.l2a.today.runCost.today", params: { cost: formatUsd(today.total) } }
      : !allCovered ? { key: "ux.l2a.today.runCost.runsToday", params: { n: today.runs } }
      : names.size === 1 ? { key: "ux.l2a.today.runCost.plan", params: { name: plans[0]!.name } }
      : { key: "ux.l2a.today.runCost.plans" },
    partial: today.unreportedRuns ? { key: "ux.l2a.today.runCost.partial", params: { n: today.unreportedRuns } } : null,
    leftOut: paid && unknown ? { key: "ux.l2a.today.runCost.notInTotal", params: { n: unknown } } : null,
    partly: partly ? { key: "ux.l2a.today.runCost.partlyInTotal", params: { n: partly } } : null,
    usual: usual === null ? { key: "ux.l2a.today.runCost.noHistory" }
      : paid ? { key: "ux.l2a.today.runCost.usual", params: { usual: formatUsd(usual) } }
      : { key: "ux.l2a.today.runCost.usualRuns", params: { n: Math.round(usual) } },
  };
}

export type BotState = "working" | "waiting" | "ready" | "noSignal" | "stopped";

/** D4: one visible bot. `last` is its newest finished routine run, else its newest task activity ("Last active"). */
export interface BotLine {
  botId: string;
  name: string;
  state: BotState;
  last: { kind: "run" | "active"; at: number } | null;
  next: number | null;
}

type BotSource = Pick<Bot, "id" | "name" | "threadId" | "busy" | "activity" | "turnStartedAt" | "tasks" | "hidden">;
const STATE_ORDER: Record<BotState, number> = { working: 0, waiting: 1, ready: 2, noSignal: 2, stopped: 2 };

/** D4. Order: working, waiting for you, then by next run (soonest first, none last), then name. */
export function botLines(
  bots: readonly BotSource[],
  routines: readonly Pick<Routine, "botId" | "enabled" | "nextRunAt">[],
  runs: readonly Pick<RoutineRun, "botId" | "finishedAt">[],
  now: number,
): BotLine[] {
  const visible = bots.filter((bot) => !bot.hidden);
  const working = new Set(workingNow(visible).map((item) => item.botId));
  const lastRun = new Map<string, number>();
  for (const run of runs) if (finite(run.finishedAt) && run.finishedAt > (lastRun.get(run.botId) ?? Number.NEGATIVE_INFINITY)) lastRun.set(run.botId, run.finishedAt);
  const next = new Map<string, number>();
  for (const routine of routines) {
    if (!routine.enabled || !finite(routine.nextRunAt) || routine.nextRunAt < now) continue;
    if (routine.nextRunAt < (next.get(routine.botId) ?? Number.POSITIVE_INFINITY)) next.set(routine.botId, routine.nextRunAt);
  }
  const lines = visible.map((bot): BotLine => {
    const state: BotState = working.has(bot.id) ? "working"
      : bot.activity === "waiting-on-you" ? "waiting"
      : bot.activity === "no-signal" ? "noSignal"
      : bot.activity === "dead" ? "stopped"
      : "ready";
    const ran = lastRun.get(bot.id);
    const active = (bot.tasks ?? []).reduce<number | null>((best, task) => (finite(task.lastActivityAt) && task.lastActivityAt > 0 && (best === null || task.lastActivityAt > best) ? task.lastActivityAt : best), null);
    return {
      botId: bot.id, name: bot.name, state,
      last: ran !== undefined ? { kind: "run", at: ran } : active !== null ? { kind: "active", at: active } : null,
      next: next.get(bot.id) ?? null,
    };
  });
  return lines.sort((a, b) =>
    STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || (a.next ?? Number.POSITIVE_INFINITY) - (b.next ?? Number.POSITIVE_INFINITY)
    || a.name.localeCompare(b.name));
}

type EngineBot = { id: string; name: string; modelSelection?: { instanceId: string } };
type RunEngine = { instanceId: string; displayName: string; driverKind?: string };

/** A receipt has no historical engine. Show the routine's current destination. */
export function runEngine(
  run: Pick<RoutineRun, "botId" | "executionThreadId" | "threadId"> & Partial<Pick<RoutineRun, "runOn">>,
  bots: readonly EngineBot[],
  instances: readonly RunEngine[],
): string | null {
  const bot = bots.find(entry => entry.id === run.botId);
  if (!bot) return null;
  const engine = run.runOn === "cloud" ? instances.find(entry => entry.driverKind === "boxAgent")
    : instances.find(entry => entry.instanceId === bot.modelSelection?.instanceId);
  return engine?.displayName.trim() || null;
}

/** D2: the second line of a Done today row in Detailed, unknown parts dropped; a null cost says "no cost reported". */
export function doneMeta(
  run: Pick<RoutineRun, "status" | "seatWait" | "botId" | "startedAt" | "finishedAt" | "cost" | "payer" | "runOn">,
  row: { botName: string; time: string },
  bots: readonly EngineBot[],
  instances: readonly RunEngine[],
): TodayText[] {
  const parts: TodayText[] = [];
  if (row.botName) parts.push({ raw: row.botName });
  if (row.time) parts.push({ raw: row.time });
  if (!startedWork(run)) return parts;
  if (finite(run.startedAt) && finite(run.finishedAt) && run.finishedAt >= run.startedAt) {
    parts.push({ key: "ux.l2a.today.done.took", params: { dur: formatElapsed(run.finishedAt - run.startedAt) } });
  }
  const { kind, name, value } = payment(run);
  const cost = value === null ? "" : formatUsd(value);
  if (kind === "subscription") parts.push({ key: "ux.l2a.today.runCost.donePlan", params: { name } });
  if (kind === "local") parts.push({ key: "ux.l2a.today.runCost.doneLocal" });
  if (kind === "own-key") parts.push({ key: cost ? "ux.l2a.today.runCost.doneKey" : "ux.l2a.today.runCost.key", params: { cost, name } });
  if (kind === "flux") parts.push({ key: cost ? "ux.l2a.today.runCost.doneFlux" : "modelPicker.fluxCredit", params: { cost } });
  const some = paidParts(run);
  for (const part of some) parts.push({ key: part.kind === "flux" ? "ux.l2a.today.runCost.doneFlux" : "ux.l2a.today.runCost.doneKey", params: { cost: formatUsd(part.value), name: part.name } });
  if (value === null && kind !== "local" && kind !== "subscription" && !some.length) parts.push({ key: "ux.l2a.today.done.noCost" });
  const engine = (kind === "flux" || kind === "unknown") && runEngine(run, bots, instances);
  if (engine) parts.push({ key: "ux.l2a.today.done.engine", params: { engine } });
  if (kind === "unknown") parts.push({ key: some.length ? "ux.l2a.today.runCost.doneRest" : "ux.l2a.today.runCost.doneUnknown" });
  return parts;
}

/** D5: ran = completed today, failed = failed + missed today, next = the earliest finite `nextRunAt >= now` over
 *  enabled routines (may be tomorrow). Null with no routines at all (the line is hidden). */
export function routinesLine(
  routines: readonly Pick<Routine, "name" | "enabled" | "nextRunAt">[],
  runs: readonly Pick<RoutineRun, "status" | "finishedAt" | "scheduledFor">[],
  now: number,
): { ran: number; failed: number; next: { name: string; at: number } | null } | null {
  if (!routines.length) return null;
  const today = dayStart(now);
  let ran = 0, failed = 0;
  for (const run of runs) {
    const at = run.finishedAt ?? run.scheduledFor;
    if (!finite(at) || dayStart(at) !== today) continue;
    if (run.status === "completed") ran += 1;
    else if (run.status === "failed" || run.status === "missed") failed += 1;
  }
  let next: { name: string; at: number } | null = null;
  for (const routine of routines) {
    if (!routine.enabled || !finite(routine.nextRunAt) || routine.nextRunAt < now) continue;
    if (!next || routine.nextRunAt < next.at) next = { name: routine.name, at: routine.nextRunAt };
  }
  return { ran, failed, next };
}
