// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Health level (Sean 10-30, 11-01), for the dot on the You menu and your name, Today's tag, and the Health screen.
// It reads the engines and the level the owner's Inbox read carries, so it adds no poll of its own. Red means the owner
// must act, and then Needs you has the item. A note that needs nothing adds no colour at all.
import { useStore } from "@/state/store";
import { useEngineReading } from "@/components/today/use-engine-health";
import { t } from "@/lib/i18n";
import { isCloudHome } from "@/lib/cloud-workspace";
import { FLUX_NOT_READY_COPY } from "../../../shared/provider-error";
import { firstRunOwnsMainView } from "@/lib/first-run";
import { useSetupView } from "@/components/FirstRunChrome";
import type { HealthIssueLevel } from "../../../shared/health-levels";
import { isUnseenRoutineProblem } from "../../../shared/routine-problems";
import type { EngineHealthRow, FluxHealthState, HealthStatus } from "@/components/shell/shell-contract";

/** The level from the engine reading alone: a signed-out or missing engine, or Flux used up, is the owner's to fix. */
export function healthFromEngines(engine: EngineHealthRow | null, flux: FluxHealthState, answered: boolean): HealthStatus {
  if (flux === "key-blocked") return { level: "act", line: t("connectedApps.flux.tokenBlocked") };
  if (flux === "allowance-used-up") return { level: "act", line: t("ux.l2a.tag.fluxUsedUp") };
  if (flux === "key-problem") return { level: "act", line: isCloudHome() ? FLUX_NOT_READY_COPY : t("ux.l2a.tag.fluxKey") };
  if (engine?.state === "signed-out") return { level: "act", line: t("ux.l2a.tag.signedOut", { engine: engine.label }) };
  if (engine?.state === "missing") return { level: "act", line: t("ux.l2a.tag.missing", { engine: engine.label }) };
  if (engine?.state === "limit" || engine?.state === "off") return { level: "watch", line: t(engine.state === "limit" ? "ux.l2a.tag.limit" : "ux.l2a.tag.off", { engine: engine.label }) };
  if (engine?.state === "checking") return { level: "unknown", line: t("ux.l2a.tag.checking", { engine: engine.label }) };
  if (!engine && !answered) return { level: "unknown", line: t("ux.l2a.health.unknown") };
  return { level: "ok", line: t("ux.l2a.health.ok") };
}

/** First run owns the screen and holds back the engine and Flux rows in Needs you (engine-need.ts), so the level holds
 * back the red they would raise too: a red dot always has its row. */
export function healthInFirstRun(engines: HealthStatus, firstRun: boolean, answered: boolean): HealthStatus {
  if (!firstRun || engines.level !== "act") return engines;
  return healthFromEngines(null, "none", answered);
}

/** The engines and the checks together. An engine's own words win at the same level; a note leaves the level alone. */
export function healthWithChecks(engines: HealthStatus, checks: HealthIssueLevel | null | undefined): HealthStatus {
  if (engines.level === "act") return engines;
  if (checks === "act") return { level: "act", line: t("ux.l2b.health.lineAct") };
  if (engines.level === "watch") return engines;
  if (checks === "watch") return { level: "watch", line: t("ux.l2b.health.lineWatch") };
  return engines;
}

/** Failed or missed routine runs the owner has not opened (the Routines page's red count, unseenRoutineProblems)
 * raise an all-clear to "watch": the dot is never green beside a red routines count (1.0.20 owner walk: Routines
 * read 178 failures while the Health dot was green). Never "act": red needs a Needs you row, and these have none.
 * The line names what made it yellow: the routine, or how many runs. */
export function healthWithRoutines(status: HealthStatus, runs: readonly { status: string; seenAt?: number | null; routineName?: string }[]): HealthStatus {
  if (status.level === "act" || status.level === "watch") return status;
  const problems = runs?.filter(isUnseenRoutineProblem) ?? [];
  if (problems.length === 0) return status;
  const name = problems[0]!.routineName?.trim();
  return { level: "watch", line: problems.length > 1 ? t("ux.l2a.health.lookRoutines", { n: problems.length }) : name ? t("ux.l2a.health.lookRoutine", { name }) : t("ux.l2b.health.lineWatch") };
}

/** `checks`: the level from the owner's Inbox read (NeedsSummary.healthLevel); absent on a read that did not prove the owner. */
export function useHealthStatus(checks?: HealthIssueLevel | null): HealthStatus {
  const { state } = useStore();
  const reading = useEngineReading();
  const { view } = useSetupView();
  const answered = reading.fromServer || state.instances.length > 0;
  const engines = healthInFirstRun(healthFromEngines(reading.health, reading.flux, answered), Boolean(view && firstRunOwnsMainView(view)), answered);
  return healthWithRoutines(healthWithChecks(engines, checks), state.routineRuns);
}
