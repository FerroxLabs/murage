// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import { z } from "zod";
import { WARNING_THRESHOLDS, type LimitWarning, type LimitWarningBatch, type LimitWarningPreferences, type StoppedLimitChat } from "../shared/limit-warnings.ts";
import type { SpendPauseStatus } from "../shared/spend-pause.ts";
import type { SpendTotal } from "./flux-limits.ts";
import { parsePlanSubject } from "./plan-usage-report.ts";
import type { PlanUsageService } from "./plan-usage.ts";

export const warningPreferencesPatch = z.object({
  enabled: z.boolean().optional(),
  thresholds: z.enum(["standard", "earlier", "reached"]).optional(),
}).strict().refine(value => value.enabled !== undefined || value.thresholds !== undefined);

export const warningClaimInput = z.union([
  z.object({ limitUsd: z.number().finite().positive().nullable(), enabled: z.boolean(), thresholds: z.enum(["standard", "earlier", "reached"]), focused: z.boolean().default(true) }).strict(),
  z.object({}).strict(),
]).transform(value => "limitUsd" in value ? value : undefined);

const receipt = z.object({ resetsAt: z.number().finite().nullable(), threshold: z.number().finite(),
  /** A refusal without a reset time holds its receipt only for its cooldown. */
  expiresAt: z.number().finite().optional() }).strict();
const amount = z.number().finite();
const earlyWarning = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("flux"), threshold: amount, spentUsd: amount, limitUsd: amount, resetsAt: amount, stopped: z.boolean(), willPause: z.boolean() }).strict(),
  z.object({ kind: z.literal("plan"), threshold: amount, provider: z.enum(["ChatGPT", "Claude"]), usedPercent: amount.nullable(), resetsAt: amount.nullable(), windowSeconds: amount.nullable() }).strict(),
]);
export const limitWarningState = z.object({
  enabled: z.boolean(),
  thresholds: z.enum(["standard", "earlier", "reached"]),
  /** The Flux sign-in that `flux` and an owed Flux note belong to: the spend gate's one-way mark, never a key. */
  fluxAccount: z.string().regex(/^[a-f0-9]{16}$/).nullable().optional(),
  flux: receipt.extend({ limitUsd: z.number().finite().positive(), stopped: z.boolean() }).nullable(),
  plans: z.record(z.string().regex(/^[a-f0-9]{32}$/), receipt),
  /** Corner notes still owed to the next window in front, by receipt ("flux" or a plan's). */
  unseen: z.record(z.string(), earlyWarning).optional(),
}).strict();

export type LimitWarningState = z.infer<typeof limitWarningState>;

export const defaultLimitWarnings: LimitWarningState = { enabled: true, thresholds: "standard", flux: null, plans: {} };

export function warningPreferences(state: LimitWarningPreferences): LimitWarningPreferences {
  return { enabled: state.enabled, thresholds: state.thresholds };
}

type PlanReading = Omit<Extract<LimitWarning, { kind: "plan" }>, "threshold"> & { key: string; reached: boolean; expiresAt?: number };

export function planWarningReadings(
  service: Pick<PlanUsageService, "allSubjectKeys" | "observation">,
  live: (instance: string, bot: string | null) => boolean,
  connectedChatGpt: { id: string; resetsAt: number | null; expires: number } | undefined,
  now: number,
): PlanReading[] {
  // Every bot of one engine uses that engine's own sign-in, so the newest report speaks for all of them.
  const newest = new Map<string, { at: number; reading: PlanReading }>();
  for (const subject of service.allSubjectKeys()) {
    const row = parsePlanSubject(subject);
    if (!row || (row.engineKind !== "codex" && row.engineKind !== "claude") || !live(row.instanceId, row.botId)) continue;
    const seen = service.observation(subject);
    if (seen.status !== "current" || seen.freshUntil === null || seen.freshUntil <= now) continue;
    for (const window of seen.windows) {
      if (window.scope !== "account" || (window.resetsAt !== null && window.resetsAt <= now)) continue;
      if (window.usedPercent === null && window.limitKind === null) continue;
      const key = JSON.stringify([row.engineKind, row.instanceId, window.bucketId, window.windowId]);
      const at = seen.observedAt ?? 0;
      if ((newest.get(key)?.at ?? -1) >= at) continue;
      const reached = window.limitKind !== null || window.usedPercent === 100;
      newest.set(key, { at, reading: {
        key, kind: "plan", provider: row.engineKind === "codex" ? "ChatGPT" : "Claude", reached,
        usedPercent: window.usedPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds,
        ...(reached && window.resetsAt === null ? { expiresAt: seen.freshUntil } : {}),
      } });
    }
  }
  const readings = [...newest.values()].map(row => row.reading);
  if (connectedChatGpt) readings.push({
    key: connectedChatGpt.id, kind: "plan", provider: "ChatGPT", reached: true, usedPercent: null,
    resetsAt: connectedChatGpt.resetsAt, windowSeconds: null, ...(connectedChatGpt.resetsAt === null ? { expiresAt: connectedChatGpt.expires } : {}),
  });
  return readings;
}

/** Providers can report the same reset a little apart. */
const SAME_RESET_MS = 5 * 60_000;

/** One synchronous claim, saved before delivery. Only the highest step crossed in a single reading is emitted.
 *  Away from Murage a step sends the computer notification at once and stays owed as a corner note. */
export function claimLimitWarnings(
  state: LimitWarningState,
  pause: SpendPauseStatus,
  total: SpendTotal,
  plans: readonly PlanReading[],
  now: number,
  focused = true,
  chats: ReadonlyArray<StoppedLimitChat & { told: boolean }> = [],
  fluxAccount: string | null = null,
): { batch: LimitWarningBatch; next: LimitWarningState | null } {
  const notices: LimitWarning[] = [];
  const computer: LimitWarning[] = [];
  const unseen = { ...state.unseen };
  /** Owed first. A window in front collects it below, in this same claim. */
  const emit = (id: string, warning: LimitWarning, news = true) => {
    if (state.enabled && news) computer.push(warning);
    unseen[id] = warning;
  };
  const early: readonly number[] = WARNING_THRESHOLDS[state.thresholds];
  // Another Flux sign-in starts fresh: the old one's money is never shown and its receipt silences nothing.
  const sameFlux = (state.fluxAccount ?? null) === fluxAccount;
  if (!sameFlux) delete unseen.flux;
  let flux = sameFlux ? state.flux : null;
  let stopped: LimitWarningBatch["stopped"] = null;
  const limitUsd = pause.limitUsd;
  if (total.state === "ok" && limitUsd !== null) {
    const resetsAt = Date.parse(total.resetsAt);
    const held = pause.held.some(row => row.holds.some(hold => hold.kind === "limit"));
    const unreadable = pause.held.some(row => row.credentialId === "account" && row.holds.some(hold => hold.kind === "unknown"));
    const periodIsCurrent = resetsAt > now;
    if (held && periodIsCurrent) stopped = { limitUsd, resetsAt, chats: chats.map(chat => chat.threadId) };
    const crossed = held ? 100 : state.enabled && !unreadable
      ? [100, ...early.toReversed()].find(step => total.spentUsd >= limitUsd * step / 100) : undefined;
    const news = flux?.limitUsd !== limitUsd || flux.resetsAt !== resetsAt || flux.threshold < (crossed ?? 0);
    if (periodIsCurrent && crossed !== undefined && (news || (held && !flux?.stopped))) {
      flux = { limitUsd, resetsAt, threshold: crossed, stopped: held };
      emit("flux", { kind: "flux", threshold: crossed, spentUsd: total.spentUsd, limitUsd, resetsAt, stopped: held, willPause: pause.capability === "on" }, news);
    }
    if (stopped && focused) for (const { told, ...chat } of chats) if (!told) {
      notices.push({ kind: "flux", threshold: 100, spentUsd: total.spentUsd, limitUsd, resetsAt, stopped: true, willPause: true, chat });
    }
  }

  let keptPlans = state.plans;
  const remove = (key: string) => {
    if (keptPlans === state.plans) keptPlans = { ...state.plans };
    delete keptPlans[key];
  };
  for (const [key, seen] of Object.entries(state.plans)) {
    const ends = seen.resetsAt ?? seen.expiresAt;
    if (ends !== undefined && ends <= now) remove(key);
  }
  if (state.enabled) for (const { key, reached, expiresAt, ...plan } of plans) {
    const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
    const seen = keptPlans[id];
    const threshold = reached ? 100 : early[0];
    if (threshold === undefined || (!reached && (plan.usedPercent === null || plan.usedPercent < threshold))) {
      // A reported drop below the early step ends an episode whose reset was unknown.
      if (seen?.resetsAt === null && plan.usedPercent !== null && plan.usedPercent < (early[0] ?? 80)) remove(id);
      continue;
    }
    const samePeriod = seen && (seen.resetsAt === null || plan.resetsAt === null || Math.abs(seen.resetsAt - plan.resetsAt) <= SAME_RESET_MS);
    if (samePeriod && seen.threshold >= threshold) {
      // Room reported after an undated refusal says when that window resets, not that the refusal lasts until then.
      const refusalOver = seen.expiresAt !== undefined && !reached;
      if (seen.resetsAt === null && !refusalOver && (plan.resetsAt !== null || (seen.expiresAt !== undefined && expiresAt !== undefined && expiresAt > seen.expiresAt))) {
        if (keptPlans === state.plans) keptPlans = { ...state.plans };
        keptPlans[id] = { ...seen, resetsAt: plan.resetsAt, ...(expiresAt !== undefined ? { expiresAt } : {}) };
      }
      continue;
    }
    if (keptPlans === state.plans) keptPlans = { ...state.plans };
    keptPlans[id] = { resetsAt: plan.resetsAt ?? seen?.resetsAt ?? null, threshold, ...(expiresAt !== undefined ? { expiresAt } : {}) };
    emit(id, { ...plan, threshold });
  }
  if (focused) for (const [id, warning] of Object.entries(unseen)) {
    // Until the account is read again, nobody knows whether a stop still holds.
    if (warning.kind === "flux" && warning.stopped && total.state !== "ok") continue;
    delete unseen[id];
    // A plan note without its receipt is about a wait that is over.
    if (warning.kind === "plan" && !keptPlans[id]) continue;
    // The notes of the stopped chats say all the general stop note does.
    if (warning.kind === "flux" && (warning.limitUsd !== limitUsd || warning.stopped !== Boolean(stopped) || (stopped && chats.some(chat => !chat.told)))) continue;
    if ((state.enabled || (warning.kind === "flux" && warning.stopped)) && (warning.resetsAt === null || warning.resetsAt > now)) notices.push(warning);
  }
  const owed = JSON.stringify(unseen) !== JSON.stringify(state.unseen ?? {});
  return {
    batch: { preferences: warningPreferences(state), fluxAccount, notices, computer, stopped },
    next: flux === state.flux && keptPlans === state.plans && !owed ? null : { ...state, fluxAccount, flux, plans: keptPlans, unseen },
  };
}
