// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today (UX 1.0.13, lane L2A; mockup Desktop.dc.html Today board, copy
// verbatim). Pure: everything Today shows is decided here from state the app
// already holds, so each scenario is a plain test (today-model.test.ts).
//
// Status tags, in this order (plan 1.1):
//   1. the engine: "Claude signed in" / "Flux Router: allowance used up" /
//      "Offline · bots on this computer keep working"
//   2. anything unhealthy the owner must act on (Health "act")
//   3. needs: "3 things need you" / "Nothing needs you"
//   4. the month tag (L2C) and the clients tag (L6C), when they have one
//   5. apps: "4 apps connected"
//   6. quiet hours
// During first run there is exactly one tag, "Getting set up" (FIRSTRUN 1.2).
//
// Today slice (1.0.18, designs/TODAY-SLICE-1104.md sections 1 and 2). Exported for the view:
//   type TodayText = { key: string; params? } | { raw: string }   a line as a string key (design section 4,
//        `ux.l2a.today.*`) plus params, or the owner's own words (an Inbox title, a run's error); the view calls t()
//   needsTag(count, state)                 "ok" only when fresh, 0 and no line; checking only before the first read
//   engineNotice(tag)                      an engine tag that stops the bots is a notice with a button, not a chip
//   plainReason(text)                      a failure in the owner's words, the raw text kept for Details
//   lastResult(runs, botNames, now)        the newest finished run from before today, for a quiet day
//   todayEngine(fallback, engines, botEngineIds)   Fuigo first when any visible bot runs on a Fuigo engine
//   engineTag(...)                         a ready Fuigo engine reads "Flux connected"
//   leadLine({ needs, working, ran, failed })  the lead line's parts, zero parts dropped
//   routinesRanToday(runs, now)            runs that ran today and those that did not finish (the lead line's numbers)
//   doneToday(runs, botNames, now)         Done today rows: title = routine name, failed and missed first
import { healthEngineLabel } from "../../shared/local-models";
import { formatClock } from "@/lib/clock-format";
import { t } from "@/lib/i18n";
import { plainText } from "@/lib/plain-text";
import { plainError } from "@/lib/plain-error";
import { isCloudHome } from "@/lib/cloud-workspace";
import { FLUX_NOT_READY_COPY } from "../../shared/provider-error";
import type { Connectivity } from "@/lib/connectivity";
import type { Routine, RoutineRun } from "@/lib/routines";
import { routineErrorText } from "@/lib/routine-error";
import type { EngineHealthRow, FluxHealthState, HealthLevel, TodayTag } from "@/components/shell/shell-contract";

/** What a tag does when pressed; TodayView maps each to a store action. */
export type TodayAction = "engines" | "flux" | "needs" | "health" | "apps" | "notifications" | "setup";

export interface TodayTagModel extends Omit<TodayTag, "onClick"> {
  action?: TodayAction;
}

export interface EngineReading {
  instanceId: string;
  displayName: string;
  enabled?: boolean;
  /** Fuigo signs in through Flux, so its own signed-out flag is not a problem (the server's engineRow rule). */
  driverKind?: string;
  snapshot: { state: "available" | "unavailable"; authenticated?: boolean; authUnverified?: true };
}

export interface TodayRow {
  id: string;
  botId?: string;
  threadId?: string;
  routineId?: string;
  line: string;
  meta: string;
  /** "ran": it finished, and its record does not say whether the work was done */
  tone: "ok" | "bad" | "next" | "ran";
}

export interface TodayInput {
  now: Date;
  ownerName: string;
  firstRun: boolean;
  /** UX-L6A part 2: during first run, nothing on this computer can answer yet (setup view `nothingCanAnswer`). */
  firstRunBare?: boolean;
  connectivity: Connectivity;
  /** the engine Today names first, from GET /api/engine-health or the client's own reading */
  engine: EngineHealthRow | null;
  flux: FluxHealthState;
  needsCount: number | undefined;
  /** what the Needs you block below knows, so the head never says less than it (needsTag) */
  needsState?: NeedsTagState;
  health: { level: HealthLevel; line: string };
  monthTag: TodayTag | null;
  clientsTag: TodayTag | null;
  appsConnected: number | null;
  quiet: { active: boolean; until: string | null };
  routines: readonly Routine[];
  runs: readonly RoutineRun[];
  botNames: Readonly<Record<string, string>>;
}

export interface TodayModel {
  greeting: string;
  dateLine: string;
  firstRun: boolean;
  tags: TodayTagModel[];
  routinesToday: TodayRow[];
  finished: TodayRow[];
  /** Done today (1.0.18): replaces `routinesToday` and `finished` on the board. */
  done: DoneRow[];
}

/** A line Today shows: a string key of design section 4 (`ux.l2a.today.*`) with its params, or words that are
 *  already the owner's (an Inbox title, a run's error). The view turns a key into words with t(). */
export type TodayText = { key: string; params?: Record<string, string | number> } | { raw: string };

/** One Done today row (design section 2). */
export interface DoneRow {
  id: string;
  runId: string;
  routineId: string;
  botId: string;
  /** where the run worked: `executionThreadId ?? threadId` */
  threadId?: string;
  /** the routine's name */
  title: string;
  /** failed or missed: `run.error` (first line), else `ux.l2a.today.look.failedGeneric`; completed: the output's
   *  first line, or null when it left none */
  line: TodayText | null;
  /** the raw words of a failure, when `line` says it in the owner's words */
  details?: string;
  status: "completed" | "failed" | "missed" | "cancelled";
  /** runTone: "ok" only when the record proves it */
  tone: "ok" | "bad" | "ran" | "stopped";
  botName: string;
  /** `finishedAt ?? scheduledFor`, epoch ms, and the same as a time of day (formatClock) */
  at: number;
  time: string;
}

/** "Good morning" before 12, "Good afternoon" before 18, else "Good evening". */
export function greetingFor(now: Date, ownerName: string): string {
  const h = now.getHours();
  const part = h < 12 ? 0 : h < 18 ? 1 : 2;
  const name = ownerName.trim();
  if (name) return t((["ux.l2a.today.greet.morningName", "ux.l2a.today.greet.afternoonName", "ux.l2a.today.greet.eveningName"] as const)[part], { name });
  return t((["ux.l2a.today.greet.morning", "ux.l2a.today.greet.afternoon", "ux.l2a.today.greet.evening"] as const)[part]);
}

/** The engine tag: Flux allowance first (it stops every Flux bot), then offline, then the engine itself. */
export function engineTag(input: Pick<TodayInput, "engine" | "flux" | "connectivity">): TodayTagModel | null {
  if (input.flux === "key-blocked") return { key: "engine", tone: "bad", text: t("connectedApps.flux.tokenBlocked") };
  if (input.flux === "allowance-used-up") return { key: "engine", tone: "bad", text: t("ux.l2a.tag.fluxUsedUp"), action: "flux" };
  if (input.connectivity === "offline") return { key: "engine", tone: "warn", text: t("ux.l2a.tag.offline") };
  if (input.flux === "key-problem") return { key: "engine", tone: "bad", text: isCloudHome() ? FLUX_NOT_READY_COPY : t("ux.l2a.tag.fluxKey"), ...(isCloudHome() ? {} : { action: "flux" as const }) };
  const engine = input.engine;
  if (!engine) return null;
  const name = engine.label;
  switch (engine.state) {
    case "ready":
      // Fuigo is the engine, Flux is what the owner connected. Nothing is said when Flux is not known to be connected.
      if (engine.fuigo && input.flux !== "ok") return null;
      return { key: "engine", tone: "ok", text: engine.fuigo ? t("ux.l2a.today.tag.fuigoFlux") : t("ux.l2a.tag.signedIn", { engine: name }), action: "engines" };
    case "checking": return { key: "engine", tone: "info", text: t("ux.l2a.tag.checking", { engine: name }), action: "engines" };
    case "signed-out": return { key: "engine", tone: "bad", text: t("ux.l2a.tag.signedOut", { engine: name }), action: "engines" };
    case "limit": return { key: "engine", tone: "warn", text: t("ux.l2a.tag.limit", { engine: name }), action: "engines" };
    case "off": return { key: "engine", tone: "warn", text: t("ux.l2a.tag.off", { engine: name }), action: "engines" };
    case "missing": return { key: "engine", tone: "bad", text: t("ux.l2a.tag.missing", { engine: name }), action: "engines" };
  }
}

/** What the Needs you block knows beyond the count (TodayView passes the same values NeedsBlock gets). */
export interface NeedsTagState {
  /** the count could not be refreshed (`useNeedsSummary().stale`) */
  stale?: boolean;
  /** the lines Today holds (Decide + Worth a look, `needsLines().all.length`) */
  lines?: number;
  /** this surface reads Needs you (not the browser door): an unknown count reads "Checking" rather than nothing */
  reads?: boolean;
  /** the Needs you block is on the page and says the count itself, so no chip repeats it (S4: said once) */
  block?: boolean;
}

/** The head's Needs you tag, on the same conditions as NeedsBlock: "Nothing needs you" in green only when the count
 *  is fresh, 0, and no Worth a look line exists. Leave loading and old-data warnings to the block when drawn. */
export function needsTag(count: number | undefined, state: NeedsTagState = {}): TodayTagModel | null {
  if (count === undefined) return state.reads && !state.block && !state.lines
    ? { key: "needs", tone: "info", text: t("ux.l2a.today.needsChecking"), action: "needs" } : null;
  if (state.stale) return state.block && (count || state.lines) ? null
    : { key: "needs", tone: "info", text: t("ux.l2a.door.needsStale", { label: t("ux.l2a.today.needs.title") }), action: "needs" };
  if (count === 0) return { key: "needs", tone: "ok", text: t((state.lines ?? 0) > 0 ? "ux.l2a.today.tag.nothingToDecide" : "ux.l2a.tag.needsNone"), action: "needs" };
  if (state.block) return null;
  return { key: "needs", tone: "info", text: count === 1 ? t("ux.l2a.tag.needsOne") : t("ux.l2a.tag.needsMany", { n: count }), action: "needs" };
}

/** An engine tag that stops the bots (signed out, missing, no allowance, a refused key) is the page's first notice with
 *  its button, so it is not a chip as well. */
export function engineNotice(tags: readonly TodayTagModel[]): TodayTagModel | null {
  return tags.find((tag) => tag.key === "engine" && tag.tone === "bad" && tag.action) ?? null;
}

/** Words only a program would write: codes, statuses, stacks, JSON. */
const MACHINE = /^[\w.]*Error\b|\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\bE[A-Z]{4,}\b|\b(?:HTTP|status|code)[ :=]*[1-5]\d{2}\b|\b[45]\d{2} [A-Z][a-z]+|exit(?:ed)? (?:with )?(?:code|status)|^\s*[{[<]|\bat \S+:\d+/;
const BUSY = /\b429\b|too many requests|rate.?limit/i;

/** A failure in the owner's words. A sentence stays as it is; a code or a status becomes a plain line, and the raw text
 *  is kept for Details. */
export function plainReason(text: string): { line: TodayText; details: string | null } {
  if (BUSY.test(text)) return { line: { key: "ux.l2a.today.look.busy" }, details: text };
  const plain = plainError(text);
  if (plain.details !== null) return { line: { raw: plain.line }, details: plain.details };
  if (MACHINE.test(text)) return { line: { key: "ux.l2a.today.look.failedGeneric" }, details: text };
  return { line: { raw: text }, details: null };
}

function strip(tag: TodayTag | null): TodayTagModel | null {
  if (!tag) return null;
  return { key: tag.key, tone: tag.tone, text: tag.text };
}

/** Pick the engine Today names: the one most visible bots use, then the first ready one, then the first at all. */
export function primaryEngine(engines: readonly EngineReading[], botEngineIds: readonly string[]): EngineHealthRow | null {
  if (engines.length === 0) return null;
  const counts = new Map<string, number>();
  for (const id of botEngineIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const used = [...engines].filter((e) => counts.has(e.instanceId)).sort((a, b) => (counts.get(b.instanceId) ?? 0) - (counts.get(a.instanceId) ?? 0));
  const pick = used[0] ?? engines.find((e) => engineState(e) === "ready") ?? engines[0];
  return { id: pick.instanceId, label: healthEngineLabel(pick), state: engineState(pick), line: "" };
}

const HEALTH_RANK: Record<EngineHealthRow["state"], number> = { missing: 5, "signed-out": 5, limit: 3, off: 3, checking: 1, ready: 0 };

/** The engine the Health dot, headline and Needs you read (HEALTH-HEADLINE-FALLBACK): the worst of the chosen default
 * and every engine a bot runs on. An engine nobody chose and no bot uses never sets the level, so a missing engine that
 * is not in use cannot turn Health red. Null when there is no such engine. */
export function healthEngine(rows: readonly EngineHealthRow[], defaultId: string | null): EngineHealthRow | null {
  const counted = rows.filter((row) => row.id === defaultId || (row.usedBy ?? 0) > 0);
  let pick: EngineHealthRow | null = null;
  for (const row of counted) {
    if (!pick || HEALTH_RANK[row.state] > HEALTH_RANK[pick.state] || (HEALTH_RANK[row.state] === HEALTH_RANK[pick.state] && row.id === defaultId)) pick = row;
  }
  return pick;
}

/** Today's engine (1.0.18): Fuigo first when any visible bot runs on a Fuigo engine (driver fuigoAgent), marked
 *  `fuigo: true` so its tag reads "Flux connected"; otherwise `fallback` (the server's primary, or
 *  `primaryEngine`) unchanged. `serverRows` are the server's own rows when it answered, so the state stays the
 *  server's. Today only: the badge's engine reading (`useEngineReading`) is not changed by this. */
export function todayEngine(fallback: EngineHealthRow | null, engines: readonly EngineReading[], botEngineIds: readonly string[], serverRows: readonly EngineHealthRow[] | null = null): EngineHealthRow | null {
  const used = new Set(botEngineIds);
  const fuigo = engines.find((engine) => engine.driverKind === "fuigoAgent" && used.has(engine.instanceId));
  if (!fuigo) return fallback;
  const server = serverRows?.find((row) => row.id === fuigo.instanceId);
  const row = server ?? (fallback?.id === fuigo.instanceId ? fallback : null) ?? { id: fuigo.instanceId, label: healthEngineLabel(fuigo), state: engineState(fuigo), line: "" };
  return { ...row, fuigo: true };
}

export function engineState(engine: EngineReading): EngineHealthRow["state"] {
  if (engine.enabled === false) return "off";
  if (engine.snapshot.state !== "available") return engine.snapshot.authUnverified ? "checking" : "missing";
  if (engine.snapshot.authenticated === false && engine.driverKind !== "fuigoAgent") return "signed-out";
  if (engine.snapshot.authUnverified === true) return "checking";
  return "ready";
}

function sameDay(a: number, now: Date): boolean {
  const d = new Date(a);
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

const clock = (at: number): string => formatClock(at);

/** What a settled run's record really knows. "completed" only means its last turn ended by itself: the bot may have said
 *  it could not do the work, and its words are never read for that. Two records do prove it: a room goal's own outcome
 *  (one only posted to the project chat keeps its `attention` and proves nothing) and a watch's finished check. */
export function runTone(run: Pick<RoutineRun, "status" | "goalStatus" | "attention" | "watch">): DoneRow["tone"] {
  if (run.status === "failed" || run.status === "missed") return "bad";
  if (run.status === "cancelled") return "stopped";
  if (run.goalStatus === "completed" && !run.attention) return "ok";
  const check = run.watch?.outcome;
  return check === "baseline" || check === "unchanged" || check === "changed" ? "ok" : "ran";
}

function took(run: RoutineRun): string {
  if (!run.startedAt || !run.finishedAt || run.finishedAt < run.startedAt) return "";
  const s = Math.round((run.finishedAt - run.startedAt) / 1000);
  return s < 60 ? t("ux.l2a.routines.tookSeconds", { n: s }) : t("ux.l2a.routines.tookMinutes", { n: Math.round(s / 60) });
}

/** Today's routines: what ran today (newest first), then what is still to come today. At most `limit`. */
export function routinesToday(routines: readonly Routine[], runs: readonly RoutineRun[], botNames: Readonly<Record<string, string>>, now: Date, limit = 3): TodayRow[] {
  const name = (botId: string) => botNames[botId] ?? "";
  const ran: TodayRow[] = runs
    .filter((run) => (run.status === "completed" || run.status === "failed" || run.status === "missed") && sameDay(run.finishedAt ?? run.scheduledFor, now))
    .sort((a, b) => (b.finishedAt ?? b.scheduledFor) - (a.finishedAt ?? a.scheduledFor))
    .map((run) => {
      const at = clock(run.startedAt ?? run.scheduledFor);
      const ok = run.status === "completed";
      const parts = [name(run.botId), ok ? t("ux.l2a.routines.ranAt", { time: at }) : t("ux.l2a.routines.needsLook")];
      const length = ok ? took(run) : "";
      if (length) parts.push(length);
      return { id: run.id, botId: run.botId, routineId: run.routineId, threadId: run.threadId, line: run.routineName, meta: parts.filter(Boolean).join(" · "), tone: runTone(run) as TodayRow["tone"] };
    });
  // One row per routine: the newest run says how it went today.
  const seen = new Set<string>();
  const ranOnce = ran.filter((row) => {
    if (!row.routineId) return true;
    if (seen.has(row.routineId)) return false;
    seen.add(row.routineId);
    return true;
  });
  const next: TodayRow[] = routines
    .filter((routine) => routine.enabled && routine.nextRunAt !== null && routine.nextRunAt > now.getTime() && sameDay(routine.nextRunAt, now) && !seen.has(routine.id))
    .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
    .map((routine) => ({ id: `next:${routine.id}`, botId: routine.botId, routineId: routine.id, threadId: routine.threadId, line: routine.name, meta: [name(routine.botId), t("ux.l2a.routines.at", { time: clock(routine.nextRunAt ?? 0) })].filter(Boolean).join(" · "), tone: "next" as const }));
  return [...ranOnce, ...next].slice(0, limit);
}

/** Finished in the background: completed runs in the last day that left a result, newest first. */
export function finishedInBackground(runs: readonly RoutineRun[], botNames: Readonly<Record<string, string>>, now: Date, limit = 3): TodayRow[] {
  const dayAgo = now.getTime() - 24 * 3_600_000;
  return runs
    .filter((run) => run.status === "completed" && (run.finishedAt ?? 0) >= dayAgo && (run.output ?? "").trim().length > 0)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, limit)
    .map((run) => ({
      id: `done:${run.id}`,
      botId: run.botId,
      threadId: run.threadId,
      routineId: run.routineId,
      line: firstLine(run.output ?? "") || run.routineName,
      meta: [botNames[run.botId] ?? "", clock(run.finishedAt ?? run.scheduledFor)].filter(Boolean).join(" · "),
      tone: runTone(run) as TodayRow["tone"],
    }));
}

function firstLine(text: string): string {
  // Plain text, as every other one-line preview. A bold run cut by the line break leaves a lone mark touching a word, and
  // a table row reads as its cells.
  const line = text.split(/\r?\n/).filter((part) => !part.trim().startsWith("```"))
    .map((part) => {
      const row = part.trim();
      const cells = /^\|.*\|$/.test(row) ? row.slice(1, -1).split("|").map((cell) => cell.trim()).filter((cell) => cell && !/^:?-+:?$/.test(cell)).join(" · ") : part;
      return plainText(cells).replace(/^[#>*\-\s]+/, "").replace(/(?<=^|[\s(])\*{2,}(?=\S)|(?<=\S)\*{2,}(?=\s|$)/g, "").trim();
    }).find(Boolean) ?? "";
  return line.length > 90 ? `${line.slice(0, 89).trimEnd()}…` : line;
}

/** The lead line's numbers. */
export interface LeadInput {
  /** the Needs you page's own count; 0 where it is not known, so nothing is claimed */
  needs: number;
  /** distinct bots, including hidden ones */
  working: number;
  ran: number;
  failed: number;
  /** nothing else happened today and the engine can answer: the quiet line may be said */
  quiet: boolean;
}

/** "{n} bots working · {n} need you · {n} routines ran, {n} did not finish." as parts in that order, each part at 0 dropped
 *  (leadSentence joins them). With no part at all, the quiet line, and only where it is known to be true. What comes
 *  next is said once, in Your day. */
export function leadLine(input: LeadInput): TodayText[] {
  const part = (name: string, n: number): TodayText[] => Number.isFinite(n) && n > 0 ? [{ key: `ux.l2a.today.lead.${name}`, params: { n: Math.floor(n) } }] : [];
  const parts = [...part("bots", input.working), ...part("need", input.needs), ...part("ran", input.ran), ...part("failed", input.failed)];
  return parts.length || !input.quiet ? parts : [{ key: "ux.l2a.today.lead.quiet" }];
}

/** The lead counts routines. Individual attempts stay in the results below it. */
export function routinesRanToday(runs: readonly RoutineRun[], now: Date): { ran: number; failed: number } {
  const today = runs.filter((run) => sameDay(run.finishedAt ?? run.scheduledFor, now));
  const count = (...statuses: RoutineRun["status"][]) => new Set(today.filter(run => statuses.includes(run.status)).map(run => run.routineId)).size;
  return { ran: count("completed", "failed"), failed: count("failed", "missed") };
}

/** Done today (design section 2): runs `completed`, `failed`, `missed` or stopped after they started, whose `finishedAt ?? scheduledFor` is today.
 *  Title = the routine's name. Failed and missed first, then newest first. No cap: the view decides. */
export function doneToday(runs: readonly RoutineRun[], botNames: Readonly<Record<string, string>>, now: Date): DoneRow[] {
  const rows = runs.filter((run) => sameDay(run.finishedAt ?? run.scheduledFor, now)).flatMap((run) => doneRow(run, botNames) ?? []);
  return rows.sort((a, b) => Number(b.tone === "bad") - Number(a.tone === "bad") || b.at - a.at);
}

/** The newest run that finished before today: what a quiet day still has to show. Null when none is held. */
export function lastResult(runs: readonly RoutineRun[], botNames: Readonly<Record<string, string>>, now: Date): DoneRow | null {
  let last: RoutineRun | null = null;
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  for (const run of runs) if (run.status === "completed" && run.finishedAt && run.finishedAt < midnight && run.finishedAt > (last?.finishedAt ?? 0)) last = run;
  return last && doneRow(last, botNames);
}

function doneRow(run: RoutineRun, botNames: Readonly<Record<string, string>>): DoneRow | null {
  // A watch check Murage itself sets aside never started, so it has no startedAt and is no stop.
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "missed" && !(run.status === "cancelled" && run.startedAt)) return null;
  const at = run.finishedAt ?? run.scheduledFor;
  if (!Number.isFinite(at)) return null;
  const tone = runTone(run);
  const error = firstLine(routineErrorText(run.error) ?? "");
  const output = firstLine(run.output ?? "");
  const failure = (tone === "bad" || (tone === "stopped" && !output)) && error ? plainReason(error) : null;
  const line: TodayText | null = failure ? failure.line : tone === "bad" ? { key: "ux.l2a.today.look.failedGeneric" } : output ? { raw: output } : null;
  const threadId = run.executionThreadId ?? run.threadId;
  return {
    id: `done:${run.id}`, runId: run.id, routineId: run.routineId, botId: run.botId, ...(threadId ? { threadId } : {}),
    title: run.routineName, line, ...(failure?.details ? { details: failure.details } : {}), status: run.status, tone, botName: botNames[run.botId] ?? "", at, time: clock(at),
  };
}

export function todayModel(input: TodayInput): TodayModel {
  const greeting = greetingFor(input.now, input.ownerName);
  const dateLine = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" }).format(input.now);
  if (input.firstRun) {
    // FIRSTRUN 1.9: a machine with nothing to think with says so first.
    const setup: TodayTagModel = input.firstRunBare === true
      ? { key: "setup", tone: "warn", text: t("ux.l6a.today.tagBare"), action: "setup" }
      : { key: "setup", tone: "info", text: t("ux.l2a.tag.gettingSetUp"), action: "setup" };
    return { greeting, dateLine, firstRun: true, tags: [setup], routinesToday: [], finished: [], done: [] };
  }
  const tags: TodayTagModel[] = [];
  const engine = engineTag(input);
  if (engine) tags.push(engine);
  // Health "act" gets its own tag unless the engine tag already says the same thing in red.
  if (input.health.level === "act" && input.health.line && engine?.tone !== "bad") tags.push({ key: "health", tone: "bad", text: input.health.line, action: "health" });
  const needs = needsTag(input.needsCount, input.needsState);
  if (needs) tags.push(needs);
  for (const extra of [strip(input.monthTag), strip(input.clientsTag)]) if (extra) tags.push(extra);
  if (input.appsConnected !== null && input.appsConnected > 0) {
    tags.push({ key: "apps", tone: "ok", text: input.appsConnected === 1 ? t("ux.l2a.tag.appsOne") : t("ux.l2a.tag.appsMany", { n: input.appsConnected }), action: "apps" });
  }
  if (input.quiet.active) tags.push({ key: "quiet", tone: "neutral", text: input.quiet.until ? t("ux.l2a.tag.quietUntil", { time: input.quiet.until }) : t("ux.l2a.tag.quiet"), action: "notifications" });
  return {
    greeting,
    dateLine,
    firstRun: false,
    tags,
    routinesToday: routinesToday(input.routines, input.runs, input.botNames, input.now),
    finished: finishedInBackground(input.runs, input.botNames, input.now),
    done: doneToday(input.runs, input.botNames, input.now),
  };
}

