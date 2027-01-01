// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { claimLimitWarnings, defaultLimitWarnings, planWarningReadings } from "./limit-warnings.ts";
import { ModelSignIns } from "./model-signin.ts";
import { PlanUsageService } from "./plan-usage.ts";

const MINUTE = 60_000;
const start = Date.parse("2026-12-31T10:00:00Z");
const noFlux = { capability: "off", limitUsd: null, figure: null, headsUpOnlyNotice: false, held: [] } as const;

/** Two bots with their own Codex process each, on one engine's sign-in, and a connected ChatGPT sign-in. */
function plans(thresholds: typeof defaultLimitWarnings.thresholds = "standard") {
  let now = start;
  const service = new PlanUsageService({ now: () => now, setTimeout: () => null, clearTimeout: () => {}, random: () => 0 });
  const signIns = new ModelSignIns({ now: () => now });
  let state = { ...defaultLimitWarnings, thresholds };
  const processes = ["aster", "birch"].map(bot => {
    const subjectKey = `codex:plan:${bot}`;
    const stamp = service.spawnStamp(subjectKey);
    service.register({ subjectKey, credentialRevision: bot, generation: stamp.generation, spawnAccount: stamp.account, reader: null } as unknown as Parameters<typeof service.register>[0]);
    return (usedPercent: number, resetsAt: number | null) => service.publishEvent(subjectKey, bot, stamp.generation,
      { rateLimits: { limitId: "codex", primary: { usedPercent, windowDurationMins: 300, resetsAt: resetsAt === null ? null : resetsAt / 1000 } } });
  });
  return {
    report: (bot: number, usedPercent: number, resetsAt: number | null) => processes[bot]!(usedPercent, resetsAt),
    refuse: () => signIns.pause("chatgpt", null),
    wait: (ms: number) => { now += ms; },
    claim: (focused = true) => {
      const pause = signIns.activePause("chatgpt");
      const readings = planWarningReadings(service, () => true, pause && { id: "chatgpt", resetsAt: pause.reset, expires: pause.expires }, now);
      const { batch, next } = claimLimitWarnings(state, { ...noFlux, held: [] }, { state: "pending" }, readings, now, focused);
      if (next) state = next;
      return batch;
    },
  };
}

it("warns once for a sign-in that several bots share", () => {
  const plan = plans();
  const reset = start + 120 * MINUTE;
  plan.report(0, 82, reset);
  plan.wait(1000);
  plan.report(1, 83, reset + 1000);
  expect.soft(plan.claim().notices).toEqual([expect.objectContaining({ provider: "ChatGPT", threshold: 80, usedPercent: 83 })]);
  plan.wait(MINUTE);
  plan.report(0, 84, reset);
  expect(plan.claim().notices).toEqual([]);
});

it("warns again about a refusal without a reset time once its cooldown is over", () => {
  const plan = plans();
  const reached = [expect.objectContaining({ provider: "ChatGPT", threshold: 100, resetsAt: null })];
  plan.refuse();
  expect.soft(plan.claim().notices).toEqual(reached);
  plan.wait(10 * MINUTE);
  plan.refuse();
  expect.soft(plan.claim().notices).toEqual([]);
  plan.wait(10 * MINUTE);
  expect.soft(plan.claim().notices).toEqual([]);
  plan.wait(6 * MINUTE);
  expect.soft(plan.claim().notices).toEqual([]);
  plan.refuse();
  expect(plan.claim().notices).toEqual(reached);
});

it("warns at a dated limit after an undated refusal gave way to a reading with room", () => {
  const plan = plans();
  const reset = start + 180 * MINUTE;
  plan.report(0, 100, null);
  expect.soft(plan.claim().notices).toEqual([expect.objectContaining({ threshold: 100, resetsAt: null })]);
  plan.wait(MINUTE);
  plan.report(0, 85, reset);
  expect.soft(plan.claim().notices).toEqual([]);
  plan.wait(30 * MINUTE);
  plan.report(0, 100, reset);
  expect(plan.claim().notices).toEqual([expect.objectContaining({ threshold: 100, resetsAt: reset })]);
});

it("still shows the corner note when the person comes back after the reading went stale", () => {
  const plan = plans();
  plan.report(0, 82, start + 120 * MINUTE);
  expect.soft(plan.claim(false)).toMatchObject({ computer: [{ threshold: 80 }], notices: [] });
  plan.wait(60 * MINUTE);
  expect.soft(plan.claim()).toMatchObject({ computer: [], notices: [{ provider: "ChatGPT", threshold: 80 }] });
  expect(plan.claim().notices).toEqual([]);
});

it("drops a refusal's corner note once its waiting time is over", () => {
  const plan = plans();
  const refused = { provider: "ChatGPT", threshold: 100, resetsAt: null };
  plan.refuse();
  expect.soft(plan.claim(false)).toMatchObject({ computer: [refused], notices: [] });
  plan.wait(5 * MINUTE);
  expect.soft(plan.claim()).toMatchObject({ computer: [], notices: [refused] });
  plan.wait(20 * MINUTE);
  plan.refuse();
  expect.soft(plan.claim(false)).toMatchObject({ computer: [refused], notices: [] });
  plan.wait(20 * MINUTE);
  expect(plan.claim()).toMatchObject({ computer: [], notices: [] });
});

it.each([
  ["standard", [82, 100]], ["earlier", [76, 100]], ["reached", [100]],
] as const)("gives a plan the owner's first step and 100 percent with %s", (thresholds, warned) => {
  const plan = plans(thresholds);
  const seen: unknown[] = [];
  for (const used of [74, 76, 82, 96, 100]) {
    plan.report(0, used, start + 120 * MINUTE);
    seen.push(...plan.claim().notices.map(notice => notice.kind === "plan" && notice.usedPercent));
    plan.wait(MINUTE);
  }
  expect(seen).toEqual(warned);
});

it("keeps an owed stop note until the account is read again, and leaves it to the stopped chat's own note", () => {
  const month = { month: "2026-12", asOf: "2026-12-31T10:00:00Z", spentUsd: 100 };
  const stop = { capability: "on" as const, limitUsd: 100, figure: month, headsUpOnlyNotice: false, held: [{ credentialId: "account", holds: [{ kind: "limit" as const }] }] };
  const total = { state: "ok" as const, spentUsd: 100, asOf: month.asOf, resetsAt: "2027-01-01T00:00:00Z" };
  const away = claimLimitWarnings(defaultLimitWarnings, stop, total, [], start, false);
  expect.soft(away.batch).toMatchObject({ computer: [{ threshold: 100, stopped: true }], notices: [] });
  // After a restart the hold is unknown until Flux answers.
  const unread = claimLimitWarnings(away.next!, { ...stop, figure: null, held: [{ credentialId: "account", holds: [{ kind: "unknown" }] }] }, { state: "pending" }, [], start);
  expect.soft(unread.batch.notices).toEqual([]);
  const owed = unread.next ?? away.next!;
  expect.soft(claimLimitWarnings(owed, stop, total, [], start).batch).toMatchObject({ computer: [], notices: [{ threshold: 100, stopped: true }] });
  const chat = { botId: "bot-a", threadId: "work-chat", botName: "Aster", title: "Work" };
  expect(claimLimitWarnings(owed, stop, total, [], start, true, [{ ...chat, told: false }]).batch.notices).toEqual([expect.objectContaining({ stopped: true, chat })]);
});
