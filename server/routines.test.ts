import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { historyInside } from "./testing/routine-history-fixture.ts";
import { ASK_STOP_NOTE } from "./drivers/ask-stop.ts";
import { foldRoutineStateForDowngrade, readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GroupGoalRunStatus } from "../shared/group-goal-run.ts";
import { CLOUD_ROUTINE_NOT_YET, type RoutineRunCardData } from "../shared/routine-run.ts";
import { autoVerdict, type AutoApprover, type AutoVerdict } from "./auto-approve.ts";
import * as routinePermissions from "./routine-permissions.ts";
import * as routineExports from "./routines.ts";
import {
  nextOccurrence,
  routineInstructionRevision,
  routineOnceInPastRefusal,
  routineRecoveredLine,
  RoutineManager,
  type RoutineManagerOptions,
  type RoutineRun,
  type RoutineSchedule,
} from "./routines.ts";
import { DatabaseBusyError } from "./db-busy.ts";
import { SleepClock } from "./sleep-clock.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const dirs: string[] = [];

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "murage-routines-"));
  dirs.push(dir);
  return join(dir, "routines.json");
}

function harness(start = new Date(2026, 7, 17, 8, 0, 0).getTime()) {
  let now = start;
  let bot: "ready" | "busy" | "missing" = "ready";
  let goal: "ready" | "busy" | "missing" = "ready";
  let task = 0;
  let goalTask = 0;
  const started: Array<{ botId: string; threadId: string; prompt: string }> = [];
  const startedGoals: Array<{
    groupId: string;
    threadId: string;
    prompt: string;
    coordinatorBotId: string;
    runId: string;
    onDispatchError: (message: string) => void;
  }> = [];
  const runOns: string[] = [];
  const triggerSources: string[] = [];
  const taskActivations: boolean[] = [];
  const goalTasks: Array<{ groupId: string; title: string }> = [];
  const interruptedTurns: Array<{ botId: string; threadId: string; runOn: string }> = [];
  const interruptedGoals: Array<{
    groupId: string;
    threadId: string;
    outcome?: { status: "stopped" | "limit-reached"; detail: string };
  }> = [];
  const emitted: any[] = [];
  const changed: any[] = [];
  const failed: any[] = [];
  const options: RoutineManagerOptions = {
    file: tempFile(),
    now: () => now,
    emit: (payload) => emitted.push(payload),
    botState: () => bot,
    goalState: () => goal,
    createTask: (_botId, _title, activate = false) => {
      taskActivations.push(activate);
      return { threadId: `thread-${++task}` };
    },
    createGoalTask: (groupId, title) => {
      goalTasks.push({ groupId, title });
      return { threadId: `goal-thread-${++goalTask}` };
    },
    startTurn: async (botId, threadId, prompt, runOn, triggerSource) => {
      started.push({ botId, threadId, prompt });
      runOns.push(runOn);
      triggerSources.push(triggerSource);
    },
    startGoal: async (groupId, threadId, prompt, coordinatorBotId, runId, onDispatchError) => {
      startedGoals.push({ groupId, threadId, prompt, coordinatorBotId, runId, onDispatchError });
    },
    interruptTurn: async (botId, threadId, runOn) => {
      interruptedTurns.push({ botId, threadId, runOn });
    },
    interruptGoal: async (groupId, threadId, outcome) => {
      interruptedGoals.push({ groupId, threadId, ...(outcome ? { outcome } : {}) });
    },
    onRunChanged: (run) => changed.push(run),
    onRunFailed: (run) => failed.push(run),
  };
  const manager = new RoutineManager(options);
  return {
    manager,
    options,
    emitted,
    started,
    startedGoals,
    runOns,
    triggerSources,
    taskActivations,
    goalTasks,
    interruptedTurns,
    interruptedGoals,
    changed,
    failed,
    setNow: (value: number) => (now = value),
    nowValue: () => now,
    setBot: (value: typeof bot) => (bot = value),
    setGoal: (value: typeof goal) => (goal = value),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

it('looks up an approval routine name without inspecting retained runs or computing health', () => {
  const h = harness();
  const routine = h.manager.create({
    name: 'Approval routine', prompt: 'Synthetic work', botId: 'bot-a', enabled: false,
    schedule: { type: 'interval', everyMinutes: 30, anchorAt: h.nowValue() },
  });
  Object.defineProperty(h.manager, 'runs', { get() { throw new Error('retained run history read'); } });
  expect(h.manager.routineName(routine.id)).toBe('Approval routine');
  expect(h.manager.routineName('missing-routine')).toBeUndefined();
});

describe("versioned routine instructions", () => {
  const create = (h: ReturnType<typeof harness>) => h.manager.create({
    name: "Versioned routine", prompt: "Original verified method", botId: "bot-a", target: "bot",
    runOn: "ember", enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() },
    durationMinutes: 15, timeoutMinutes: 5,
    attachments: [{ id: "procedure-context", kind: "file", name: "Context", path: "/synthetic/context.txt", size: 12 }],
  });
  it("pins queued execution while a validated instruction-only promotion changes the next invocation", async () => {
    const h = harness(); h.setBot("busy");
    h.options.validateInstructionPromotion = vi.fn(() => true);
    h.options.validateInstructionEvidence = () => true;
    const routine = create(h), queued = h.manager.runNow(routine.id)!;
    const proposal = { expectedRevision: routineInstructionRevision(routine), expectedUpdatedAt: routine.updatedAt, prompt: "Improved verified method", evaluationReceiptId: "synthetic-evaluated-1", evidence: [{ kind: "source" as const, id: "verified-trajectory", revision: 1, scopeId: "private" }] };
    const promoted = h.manager.promoteInstructions(routine.id, proposal)!;
    const fixed = ({ prompt: _prompt, instructionRevision: _revision, instructionHistory: _history, updatedAt: _updated, ...rest }: typeof routine) => rest;
    expect(fixed(promoted)).toEqual(fixed(routine));
    expect(h.manager.listRuns().find(run => run.id === queued.id)).toMatchObject({ prompt: routine.prompt, instructionRevision: routine.instructionRevision });
    h.setBot("ready"); await h.manager.tick();
    expect(h.started[0].prompt).toContain(routine.prompt);
    const next = h.manager.runNow(routine.id)!;
    expect(next).toMatchObject({ prompt: promoted.prompt, instructionRevision: promoted.instructionRevision });
    await h.manager.tick();
    expect(h.started.at(-1)?.prompt).toContain(promoted.prompt);
    expect(h.options.validateInstructionPromotion).toHaveBeenCalledOnce();
  });
  it("requires a host-validated evaluation and rejects stale proposals after owner edits", () => {
    const h = harness(), routine = create(h);
    const proposal = { expectedRevision: routineInstructionRevision(routine), expectedUpdatedAt: routine.updatedAt, prompt: "Candidate", evaluationReceiptId: "not-proof-by-itself", evidence: [{ kind: "source" as const, id: "source", revision: 1, scopeId: "private" }] };
    expect(() => h.manager.promoteInstructions(routine.id, proposal)).toThrow("ROUTINE_EVALUATION_REQUIRED");
    h.options.validateInstructionPromotion = () => true;
    h.manager.update(routine.id, { prompt: "Owner correction wins" });
    expect(() => h.manager.promoteInstructions(routine.id, proposal)).toThrow("ROUTINE_INSTRUCTION_CONFLICT");
    expect(h.manager.listRoutines()[0].prompt).toBe("Owner correction wins");
  });
  it("retains rollback history across restart without changing old run receipts", () => {
    const h = harness(); h.setBot("busy"); h.options.validateInstructionPromotion = () => true;
    const routine = create(h), original = routineInstructionRevision(routine), queued = h.manager.runNow(routine.id)!;
    const promoted = h.manager.promoteInstructions(routine.id, { expectedRevision: original, expectedUpdatedAt: routine.updatedAt, prompt: "Evaluated replacement", evaluationReceiptId: "synthetic-evaluated-2", evidence: [{ kind: "source", id: "source", revision: 1, scopeId: "private" }] })!;
    const restored = new RoutineManager(h.options);
    const rollback = restored.rollbackInstructions(routine.id, routineInstructionRevision(promoted), promoted.updatedAt, original)!;
    expect(rollback.prompt).toBe(routine.prompt);
    expect(rollback.instructionHistory?.map(item => item.author)).toEqual(["owner", "learned", "rollback"]);
    expect(restored.listRuns().find(run => run.id === queued.id)).toMatchObject({ prompt: routine.prompt, instructionRevision: original });
    rollback.instructionHistory![0].prompt = "external mutation";
    expect(restored.listRoutines()[0].instructionHistory![0].prompt).toBe(routine.prompt);
    expect(() => restored.rollbackInstructions(routine.id, original, routine.updatedAt, original)).toThrow("ROUTINE_INSTRUCTION_CONFLICT");
  });
  it("refuses a queued learned instruction after its supporting evidence is revoked", async () => {
    const h = harness(); h.setBot("busy"); h.options.validateInstructionPromotion = () => true;
    let current = true; h.options.validateInstructionEvidence = () => current;
    const routine = create(h);
    const promoted = h.manager.promoteInstructions(routine.id, { expectedRevision: routineInstructionRevision(routine), expectedUpdatedAt: routine.updatedAt, prompt: "Learned method", evaluationReceiptId: "scoped-proof", evidence: [{ kind: "source", id: "source", revision: 1, scopeId: "private" }] })!;
    const queued = h.manager.runNow(routine.id)!;
    expect(queued.instructionEvidence).toEqual(promoted.instructionHistory?.at(-1)?.evidence);
    current = false; h.setBot("ready"); await h.manager.tick();
    expect(h.started).toHaveLength(0);
    expect(h.manager.listRuns().find(run => run.id === queued.id)).toMatchObject({ status: "failed", error: expect.stringContaining("evidence supporting") });
  });
});

describe("nextOccurrence", () => {
  it("finds the next selected weekday in local wall-clock time", () => {
    const monday = new Date(2026, 7, 17, 10, 0, 0).getTime();
    const next = nextOccurrence({ type: "daily", time: "09:30", weekdays: [1, 3] }, monday)!;
    const d = new Date(next);
    expect(d.getDay()).toBe(3);
    expect([d.getHours(), d.getMinutes()]).toEqual([9, 30]);
  });

  it("returns a one-off only while it is still in the future", () => {
    expect(nextOccurrence({ type: "once", at: 200 }, 100)).toBe(200);
    expect(nextOccurrence({ type: "once", at: 100 }, 100)).toBeNull();
  });

  it("keeps interval schedules aligned to their anchor", () => {
    const anchorAt = Date.parse("2026-08-17T08:05:00Z");
    const schedule: RoutineSchedule = { type: "interval", everyMinutes: 5, anchorAt };

    expect(nextOccurrence(schedule, anchorAt - 1)).toBe(anchorAt);
    expect(nextOccurrence(schedule, anchorAt)).toBe(anchorAt + 5 * 60_000);
    expect(nextOccurrence(schedule, anchorAt + 12 * 60_000)).toBe(anchorAt + 15 * 60_000);
    expect(nextOccurrence({
      type: "interval",
      everyMinutes: 5,
      anchorAt: 8_640_000_000_000_000,
    }, 8_640_000_000_000_000)).toBeNull();
  });
});

describe("RoutineManager", () => {
  // Gap 2: refuse cloud dispatch at every level and carry the refusal into its card.
  it("refuses cloud routine runs at every level at dispatch and shows the reason in the routine card", async () => {
    // SEAM: export routineRunCard(run) from routines.ts, extracting the existing index.ts card projection used by syncRoutineRunToSource.
    const cardFor = (routineExports as typeof routineExports & {
      routineRunCard?: (run: RoutineRun) => RoutineRunCardData;
    }).routineRunCard;
    const cases = [
      { ceiling: "ask", botAtStart: "unlimited", refused: true },
      { ceiling: "unlimited", botAtStart: "ask", refused: true },
      { ceiling: "auto", botAtStart: "unlimited", refused: true },
      { ceiling: "full", botAtStart: "unlimited", refused: true },
      { ceiling: "unlimited", botAtStart: "unlimited", refused: true },
    ] as const;
    for (const { ceiling, botAtStart, refused } of cases) {
      const h = harness();
      let currentMode: routinePermissions.RoutinePermissionMode = "ask";
      h.options.botMode = () => currentMode;
      const routine = h.manager.create({
        name: "Cloud check", prompt: "Read the archive", botId: "cloud-bot", enabled: false,
        runOn: "cloud", permissionMode: ceiling,
        schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() },
      });
      const queued = h.manager.runNow(routine.id)!;
      expect(queued.status).toBe("queued");
      // The decision belongs at dispatch, after the bot's mode can change.
      currentMode = botAtStart;
      await h.manager.tick();
      const run = h.manager.listRuns().find((run) => run.id === queued.id)!;
      if (!refused) {
        expect(h.started).toHaveLength(1);
        expect(h.runOns).toEqual(["cloud"]);
        expect(run.status).toBe("running");
        continue;
      }
      expect(h.started, `${ceiling} cloud turn must not reach the driver`).toEqual([]);
      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/cloud/i);
      expect(run.error).not.toMatch(/[\r\n\u2014]/);
      expect(run.error!.length).toBeLessThanOrEqual(280);
      expect(h.failed).toEqual([expect.objectContaining({ id: run.id, error: run.error })]);
      expect(h.changed).toContainEqual(expect.objectContaining({ id: run.id, status: "failed", error: run.error }));
      expect(cardFor, "the source card must project the dispatch refusal").toBeTypeOf("function");
      const card = cardFor!(run);
      expect(card).toMatchObject({ runId: run.id, status: "failed", error: run.error });
      expect(card.error).toBe(CLOUD_ROUTINE_NOT_YET);
    }
  });

  // Gap 3: an Ask room routine must judge its Auto speaker at Ask and open a permission card.
  it("judges an Ask room routine's Auto speaker at Ask", async () => {
    // SEAM: routineTurnApproval({bot, speaker, run, tool, summary}) in routine-permissions.ts, extracted from index.ts request.opened for both direct and room turns; returns mode/verdict.
    const approval = (routinePermissions as typeof routinePermissions & {
      routineTurnApproval?: (input: {
        bot?: AutoApprover; speaker?: AutoApprover;
        run: ReturnType<RoutineManager["routineRunForThread"]>;
        tool: string; summary: string;
      }) => { mode: routinePermissions.RoutinePermissionMode; verdict: AutoVerdict };
    }).routineTurnApproval;
    const h = harness();
    h.options.botMode = () => "auto";
    const speaker = { autoApprove: true, fullAccess: false, noLimits: false, alwaysAllow: [] };
    const routine = h.manager.create({
      name: "Room archive", prompt: "Read the archive", target: "room-goal", groupId: "room-1", botId: "chief-1",
      enabled: false, permissionMode: "ask", schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() },
    });
    h.manager.runNow(routine.id);
    await h.manager.tick();
    expect(h.started).toEqual([]);
    expect(h.startedGoals).toHaveLength(1);
    const threadId = h.startedGoals[0]!.threadId;
    const run = h.manager.routineRunForThread(threadId);
    expect(run).toMatchObject({ routineId: routine.id, botId: "chief-1", permissionMode: "ask", alwaysAllow: [] });
    expect(autoVerdict(speaker, "Bash", "echo routine")).toMatchObject({ source: "auto-mode", approve: expect.any(String) });
    expect(approval, "a room speaker must reach the routine permission decision without a direct-thread bot").toBeTypeOf("function");
    const result = approval!({ bot: undefined, speaker, run, tool: "Bash", summary: "echo routine" });
    expect(result).toMatchObject({ mode: "ask", verdict: { approve: null, source: "no-grant" } });
    // A null approval is the request.opened branch that retains the owner's card.
    h.manager.handleRuntimeEvent({ type: "request.opened", threadId, requestId: "room-ask", requestType: "permission", tool: "Bash", summary: "echo routine" } as never);
    expect(h.manager.listRuns()[0]?.status).toBe("waiting");
  });

  it("still enforces the run limit while a dispatch is wedged", async () => {
    // The run-limit scan used to sit inside `if (this.ticking) return`. One
    // dispatch that never settles — a provider wedged mid-handshake — left
    // that flag true forever, so every later tick returned immediately and the
    // wall-clock kill switch never fired again for ANY routine. The mechanism
    // whose whole job is stopping a runaway was disabled by exactly the stuck
    // call it exists to survive. Found by an external audit, 2026-09-05.
    const h = harness();

    // 1. A limited routine starts normally and is RUNNING.
    const limited = h.manager.create({
      botId: "bot-b", name: "Limited", prompt: "work",
      runOn: "ember", enabled: true, timeoutMinutes: 5,
      schedule: { type: "once", at: h.nowValue() + 1_000 },
    });
    h.setNow(h.nowValue() + 2_000);
    await h.manager.tick();
    expect(h.manager.listRuns().find((run) => run.routineId === limited.id)?.status).toBe("running");

    // 2. A second dispatch wedges and never settles.
    let release: (() => void) | undefined;
    h.options.startTurn = () => new Promise<void>((resolve) => { release = resolve; });
    h.manager.create({
      botId: "bot-a", name: "Wedger", prompt: "hang",
      runOn: "ember", enabled: true,
      schedule: { type: "once", at: h.nowValue() + 1_000 },
    });
    h.setNow(h.nowValue() + 2_000);
    const stuck = h.manager.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf("function")); // genuinely stuck inside startTurn

    // 3. The limited run passes its deadline while that tick is still wedged.
    h.setNow(h.nowValue() + 6 * 60_000);
    await h.manager.tick();

    expect(h.manager.listRuns().find((run) => run.routineId === limited.id)?.status).toBe("failed");
    expect(h.interruptedTurns.some((entry) => entry.botId === "bot-b")).toBe(true);

    release?.();
    await stuck;
  });

  // SP11: the run limit counts working time. A 30-minute routine 5 minutes in
  // when the lid closes for an hour is still running on wake, and still stops
  // at its limit once 30 working minutes have passed. The sleep is the server's
  // own SleepClock (sleep-clock.ts), wired as index.ts wires it.
  it("SP11 a laptop sleep mid-run does not stop the run for its limit", async () => {
    const h = harness();
    const clock = new SleepClock({ now: () => h.nowValue() });
    clock.start();
    try {
      h.options.slept = () => clock.sleptMs();
      const awake = (ms: number) => { for (let t = 0; t < ms; t += 2_000) { h.setNow(h.nowValue() + 2_000); clock.observe(); } };
      const status = () => h.manager.listRuns().find((run) => run.routineId === limited.id);
      const limited = h.manager.create({
        botId: "bot-b", name: "Lunch report", prompt: "work",
        runOn: "ember", enabled: true, timeoutMinutes: 30,
        schedule: { type: "once", at: h.nowValue() + 1_000 },
      });
      awake(2_000);
      await h.manager.tick();
      expect(status()?.status).toBe("running");
      awake(5 * 60_000);
      await h.manager.tick();
      clock.suspend(); h.setNow(h.nowValue() + 60 * 60_000); clock.resume();
      await h.manager.tick();
      expect(status()?.status).toBe("running");
      awake(60_000);
      await h.manager.tick();
      expect(status()?.status).toBe("running");
      awake(25 * 60_000);
      await h.manager.tick();
      expect(status()).toMatchObject({ status: "failed" });
      expect(JSON.stringify(status())).toContain("30-minute run limit");
    } finally { clock.stop(); }
  });

  // SP11 (review Medium): sleep from before a run's limit window opened is not that run's. A run answered on wake
  // (needs-you -> running restarts the limit at resumedAt) still stops 30 working minutes after the answer.
  it("SP11 a sleep before the owner answers is not credited to the limit that restarts at the answer", async () => {
    const h = harness();
    const clock = new SleepClock({ now: () => h.nowValue() });
    clock.start();
    try {
      h.options.slept = () => clock.sleptMs();
      const awake = (ms: number) => { for (let t = 0; t < ms; t += 2_000) { h.setNow(h.nowValue() + 2_000); clock.observe(); } };
      const routine = h.manager.create({ name: "Answer on wake", prompt: "Wait", botId: "ember-limit", timeoutMinutes: 30, schedule: { type: "daily", time: "23:59", weekdays: [1] } });
      const run = h.manager.runNow(routine.id)!;
      const status = () => h.manager.listRuns().find((item) => item.id === run.id)?.status;
      await h.manager.tick();
      const base = { provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString() };
      h.manager.handleRuntimeEvent({ ...base, eventId: "o1", type: "request.opened", requestId: "a", requestType: "permission", tool: "write", summary: "Approve" } as never);
      awake(31 * 60_000);
      await h.manager.tick();
      expect(status()).toBe("needs-you");
      clock.suspend(); h.setNow(h.nowValue() + 60 * 60_000); clock.resume();
      h.manager.handleRuntimeEvent({ ...base, eventId: "d1", type: "request.resolved", requestId: "a", behavior: "allow", source: "user" } as never);
      await h.manager.tick();
      expect(status()).toBe("running");
      awake(31 * 60_000);
      await h.manager.tick();
      expect(status()).toBe("failed");
    } finally { clock.stop(); }
  });

  it("accepts five-minute windows and preserves the manager's clamping semantics", () => {
    const h = harness();
    const create = (name: string, durationMinutes?: number) => h.manager.create({
      name,
      prompt: "Check the queue",
      botId: "ember-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
      durationMinutes,
    });

    expect(create("Minimum", 5).durationMinutes).toBe(5);
    expect(create("Below minimum", 4).durationMinutes).toBe(5);
    expect(create("Default").durationMinutes).toBe(30);
    expect(create("Above maximum", 241).durationMinutes).toBe(240);
  });

  it("validates, preserves, and clears the optional safety timeout", () => {
    const h = harness();
    const input = {
      name: "Bounded routine",
      prompt: "Check the queue",
      botId: "ember-1",
      schedule: { type: "daily" as const, time: "09:00", weekdays: [1] },
    };
    const routine = h.manager.create({ ...input, timeoutMinutes: 5 });
    expect(routine.timeoutMinutes).toBe(5);
    expect(h.manager.update(routine.id, { timeoutMinutes: null })).not.toHaveProperty("timeoutMinutes");
    expect(h.manager.create({ ...input, name: "Unlimited" })).not.toHaveProperty("timeoutMinutes");
    expect(() => h.manager.create({ ...input, timeoutMinutes: 4 })).toThrow(/5 to 240/);
    expect(() => h.manager.create({ ...input, timeoutMinutes: 241 })).toThrow(/5 to 240/);
  });

  it("validates interval cadence and preserves its explicit anchor", () => {
    const h = harness();
    const anchorAt = new Date(2026, 7, 17, 8, 5).getTime();
    const routine = h.manager.create({
      name: "Frequent check",
      prompt: "Check the queue",
      botId: "ember-1",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });

    expect(routine.schedule).toEqual({ type: "interval", everyMinutes: 5, anchorAt });
    expect(routine.nextRunAt).toBe(anchorAt);
    expect(() => h.manager.create({
      name: "Too frequent",
      prompt: "Check too often",
      botId: "ember-1",
      schedule: { type: "interval", everyMinutes: 4, anchorAt },
    })).toThrow(/5 to 1440/);
    for (const invalidAnchor of [1.5, Number.MAX_SAFE_INTEGER, Number.NaN]) {
      expect(() => h.manager.create({
        name: "Bad anchor",
        prompt: "Check later",
        botId: "ember-1",
        schedule: { type: "interval", everyMinutes: 5, anchorAt: invalidAnchor },
      })).toThrow(/valid interval start time/);
    }
  });

  it("stores routine data with owner-only permissions", () => {
    const h = harness();
    h.manager.create({
      name: "Private routine",
      prompt: "Keep this private",
      botId: "ember-private",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });

    if (process.platform !== "win32") {
      expect(statSync(h.options.file!).mode & 0o777).toBe(0o600);
    }
  });

  it("persists definitions separately from permanent run receipts", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Morning brief",
      prompt: "Summarize what changed",
      botId: "ember-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() },
      timeoutMinutes: 15,
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    const routineFile = h.options.file;
    if (!routineFile) throw new Error("test harness did not configure routine persistence");
    let failureWasPersistedBeforeCallback = false;
    h.options.onRunFailed = (run) => {
      h.failed.push(run);
      failureWasPersistedBeforeCallback = JSON.stringify(readRoutinesWithRuns(routineFile).runs).includes('"status":"failed"');
    };
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toHaveLength(1);
    expect(reloaded.listRuns()).toMatchObject([
      {
        routineId: routine.id,
        routineName: "Morning brief",
        status: "failed",
        threadId: "thread-1",
        timeoutMinutes: 15,
      },
    ]);
    // Reload recovery truthfully marks an in-process run as interrupted.
    expect(reloaded.listRuns()[0]!.error).toContain("restarted");
    expect(failureWasPersistedBeforeCallback).toBe(true);
    expect(h.failed).toMatchObject([
      {
        routineId: routine.id,
        routineName: "Morning brief",
        status: "failed",
        threadId: "thread-1",
        error: "Murage restarted while this routine was running",
      },
    ]);
  });

  it("migrates optional attachment and timeout metadata without losing legacy records", () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Review attachment",
      prompt: "Review the supplied context",
      botId: "ember-attachments",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
      attachments: [{
        id: "file-1",
        kind: "file",
        name: "brief.pdf",
        path: "/tmp/brief.pdf",
        size: 4_096,
      }],
    });
    h.manager.runNow(routine.id);

    const persisted = new RoutineManager(h.options);
    expect(persisted.listRoutines()[0]?.attachments).toEqual([{
      id: "file-1",
      kind: "file",
      name: "brief.pdf",
      path: "/tmp/brief.pdf",
      size: 4_096,
    }]);
    expect(persisted.listRuns()[0]?.attachments).toEqual(persisted.listRoutines()[0]?.attachments);

    const file = h.options.file!;
    const oldFile = readRoutinesWithRuns(file) as unknown as {
      routines: Array<{ attachments?: unknown; timeoutMinutes?: unknown }>;
      runs: Array<{ attachments?: unknown; timeoutMinutes?: unknown }>;
    };
    delete oldFile.routines[0]!.attachments;
    delete oldFile.runs[0]!.attachments;
    oldFile.routines[0]!.timeoutMinutes = 2;
    oldFile.runs[0]!.timeoutMinutes = "invalid";
    writeFileSync(file, JSON.stringify(oldFile));

    const migrated = new RoutineManager(h.options);
    expect(migrated.listRoutines()[0]?.attachments).toEqual([]);
    expect(migrated.listRuns()[0]?.attachments).toEqual([]);
    expect(migrated.listRoutines()[0]).not.toHaveProperty("timeoutMinutes");
    expect(migrated.listRuns()[0]).not.toHaveProperty("timeoutMinutes");
  });

  it("migrates routines and run receipts without a target to bot execution", () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Legacy bot routine",
      prompt: "Keep running as a bot",
      botId: "ember-legacy",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    h.manager.runNow(routine.id);

    const stored = readRoutinesWithRuns(h.options.file!) as unknown as {
      routines: Array<{ target?: unknown; groupId?: unknown }>;
      runs: Array<{ target?: unknown; groupId?: unknown }>;
    };
    delete stored.routines[0]!.target;
    delete stored.runs[0]!.target;
    stored.routines[0]!.groupId = "stale-room";
    stored.runs[0]!.groupId = "stale-room";
    writeFileSync(h.options.file!, JSON.stringify(stored));

    const migrated = new RoutineManager(h.options);
    expect(migrated.listRoutines()[0]).toMatchObject({ target: "bot", botId: "ember-legacy" });
    expect(migrated.listRoutines()[0]?.groupId).toBeUndefined();
    expect(migrated.listRuns()[0]).toMatchObject({ target: "bot", botId: "ember-legacy" });
    expect(migrated.listRuns()[0]?.groupId).toBeUndefined();
  });

  it("ignores one malformed persisted interval without hiding valid routines", () => {
    const h = harness();
    const anchorAt = new Date(2026, 7, 17, 8, 5).getTime();
    const malformed = h.manager.create({
      name: "Malformed interval",
      prompt: "Never load this cadence",
      botId: "ember-legacy",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });
    const valid = h.manager.create({
      name: "Valid interval",
      prompt: "Keep this cadence",
      botId: "ember-valid",
      schedule: { type: "interval", everyMinutes: 15, anchorAt },
    });
    const stored = readRoutinesWithRuns(h.options.file!) as unknown as {
      routines: Array<{ id: string; schedule: { anchorAt?: unknown } }>;
    };
    stored.routines.find((routine) => routine.id === malformed.id)!.schedule.anchorAt = Number.MAX_SAFE_INTEGER;
    writeFileSync(h.options.file!, JSON.stringify(stored));

    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toMatchObject([{ id: valid.id, name: "Valid interval" }]);
  });

  it("persists confirmation receipts with the scheduler mutation and removes them after settlement", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Before",
      prompt: "Review the queue",
      botId: "ember-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const request = {
      requestId: "request-update-1",
      messageId: "message-1",
      botId: "ember-1",
      threadId: "thread-1",
      action: "update" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "a".repeat(64),
    };
    h.manager.update(routine.id, { name: "After" }, request);

    const reloaded = new RoutineManager(h.options);
    expect(reloaded.routineRequestReceipt(request.requestId)).toMatchObject({
      ...request,
      resultId: routine.id,
    });
    expect(reloaded.routineRequestReceiptOwners()).toEqual([{
      requestId: request.requestId,
      messageId: request.messageId,
      botId: request.botId,
      threadId: request.threadId,
    }]);
    expect(() => reloaded.update(routine.id, { name: "Never applied" }, {
      ...request,
      fingerprint: "b".repeat(64),
    })).toThrow(/does not match/);
    expect(reloaded.listRoutines()[0]!.name).toBe("After");

    expect(reloaded.reconcileRoutineRequestReceipts([request])).toBe(0);
    expect(reloaded.forgetRoutineRequestReceipt(request)).toBe(true);
    expect(new RoutineManager(h.options).routineRequestReceipt(request.requestId)).toBeNull();
  });

  it("persists trusted chat provenance and snapshots it onto detached runs", async () => {
    const h = harness();
    const request = {
      requestId: "request-source-thread",
      messageId: "message-source-thread",
      botId: "ember-1",
      threadId: "conversation-that-created-it",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "e".repeat(64),
    };
    const routine = h.manager.create({
      name: "Source report",
      prompt: "Summarize the queue",
      botId: "ember-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() },
    }, request);

    expect(routine.sourceThreadId).toBe(request.threadId);
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()[0]?.sourceThreadId).toBe(request.threadId);

    h.setNow(routine.nextRunAt!);
    await reloaded.tick();
    const run = reloaded.listRuns()[0]!;
    expect(run).toMatchObject({
      sourceThreadId: request.threadId,
      threadId: "thread-1",
      status: "running",
    });
    expect(run.threadId).not.toBe(run.sourceThreadId);
    expect(h.changed.map(({ status, sourceThreadId, threadId }) => ({ status, sourceThreadId, threadId })))
      .toEqual([
        { status: "queued", sourceThreadId: request.threadId, threadId: undefined },
        { status: "running", sourceThreadId: request.threadId, threadId: "thread-1" },
      ]);
  });

  it("does not trust a calendar payload to choose another conversation", () => {
    const h = harness();
    const schedule: RoutineSchedule = { type: "daily", time: "09:00", weekdays: [1] };
    const calendarPayload = {
      name: "Calendar-owned",
      prompt: "Run without a chat source",
      botId: "ember-1",
      schedule,
      sourceThreadId: "forged-thread",
    };
    const routine = h.manager.create(calendarPayload);
    expect(routine.sourceThreadId).toBeUndefined();
  });

  it("keeps routine history when a persisted source thread is malformed", () => {
    const h = harness();
    const request = {
      requestId: "request-malformed-source",
      messageId: "message-malformed-source",
      botId: "ember-1",
      threadId: "trusted-source",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "2".repeat(64),
    };
    h.manager.create({
      name: "Survives malformed provenance",
      prompt: "Keep this routine",
      botId: "ember-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    }, request);
    const file = h.options.file;
    if (!file) throw new Error("test harness did not configure routine persistence");
    foldRoutineStateForDowngrade(file);
    const stored = readFileSync(file, "utf8");
    const malformed = stored.replace(`"sourceThreadId": "${request.threadId}"`, '"sourceThreadId": 42');
    expect(malformed).not.toBe(stored);
    writeFileSync(file, malformed);

    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toMatchObject([{
      name: "Survives malformed provenance",
      sourceThreadId: undefined,
    }]);
  });

  it("reports a chat-confirmed run-now to its invoking thread without rebinding the routine", () => {
    const h = harness();
    const createRequest = {
      requestId: "request-create-origin",
      messageId: "message-create-origin",
      botId: "ember-1",
      threadId: "original-thread",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "f".repeat(64),
    };
    const routine = h.manager.create({
      name: "Daily source",
      prompt: "Review it",
      botId: "ember-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    }, createRequest);
    const runRequest = {
      ...createRequest,
      requestId: "request-run-now-elsewhere",
      messageId: "message-run-now-elsewhere",
      threadId: "invoking-thread",
      action: "run_now" as const,
      fingerprint: "1".repeat(64),
    };

    const run = h.manager.runNow(routine.id, runRequest)!;
    expect(run.sourceThreadId).toBe("invoking-thread");
    expect(h.manager.listRoutines()[0]?.sourceThreadId).toBe("original-thread");
  });

  it("removes unreachable recovery receipts when their conversation is deleted", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Cleanup",
      prompt: "Clean unreachable confirmations",
      botId: "ember-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const request = {
      requestId: "request-orphaned-thread",
      messageId: "message-orphaned-thread",
      botId: "ember-1",
      threadId: "thread-deleted",
      action: "pause" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "d".repeat(64),
    };
    h.manager.update(routine.id, { enabled: false }, request);

    expect(h.manager.forgetRoutineRequestReceiptsForThread("another-thread")).toBe(0);
    expect(h.manager.forgetRoutineRequestReceiptsForThread("thread-deleted")).toBe(1);
    expect(new RoutineManager(h.options).routineRequestReceipt(request.requestId)).toBeNull();
  });

  it("rolls back an uncommitted confirmation when the atomic file write fails", () => {
    const h = harness();
    const file = h.options.file!;
    // A directory at the destination makes the final atomic rename fail
    // after the temporary file has been written. Fresh managers now pin a baseline file.
    rmSync(file, { force: true });
    mkdirSync(file);
    const request = {
      requestId: "request-create-write-failure",
      messageId: "message-write-failure",
      botId: "ember-1",
      threadId: "thread-1",
      action: "create" as const,
      fingerprintVersion: 1 as const,
      fingerprint: "c".repeat(64),
    };
    const input = {
      name: "Retry safely",
      prompt: "Check the queue",
      botId: "ember-1",
      schedule: { type: "daily" as const, time: "09:00", weekdays: [1] },
    };

    expect(() => h.manager.create(input, request)).toThrow();
    expect(h.manager.listRoutines()).toEqual([]);
    expect(h.manager.routineRequestReceipt(request.requestId)).toBeNull();
    expect(h.emitted).toEqual([]);

    removeTempDirSync(file);
    rmSync(`${file}.tmp`, { force: true });
    h.manager.recoverPersistence();
    expect(h.manager.listRoutines()).toEqual([]);
    expect(h.manager.routineRequestReceipt(request.requestId)).toBeNull();
    const routine = h.manager.create(input, request);
    expect(h.manager.listRoutines()).toHaveLength(1);
    expect(h.manager.routineRequestReceipt(request.requestId)).toMatchObject({
      ...request,
      resultId: routine.id,
    });
  });

  it("queues behind a busy bot, then dispatches into a detached task", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Review queue",
      prompt: "Review the queue",
      botId: "ember-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      durationMinutes: 45,
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]!.status).toBe("queued");
    expect(h.started).toHaveLength(0);

    h.setBot("ready");
    await h.manager.tick();
    expect(h.started).toEqual([{ botId: "ember-2", threadId: "thread-1", prompt: "Review the queue" }]);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", threadId: "thread-1" });
    expect(h.manager.activeRunForBot("ember-2")?.threadId).toBe("thread-1");
    expect(h.manager.isActiveThread("thread-1")).toBe(true);
    expect(h.taskActivations).toEqual([false]);
  });

  it("skips interval ticks while the previous run is still active", async () => {
    const h = harness();
    const anchorAt = new Date(2026, 7, 17, 8, 5).getTime();
    h.manager.create({
      name: "Frequent check",
      prompt: "Check the queue",
      botId: "ember-interval",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
      durationMinutes: 30,
    });

    h.setNow(anchorAt);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: anchorAt });

    h.setNow(anchorAt + 5 * 60_000);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRoutines()[0]?.nextRunAt).toBe(anchorAt + 10 * 60_000);

    h.manager.failThread("thread-1", "Finished test run");
    h.setNow(anchorAt + 10 * 60_000);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(2);
    expect(h.started).toHaveLength(2);
  });

  // The overlap guard only covered intervals, so a daily routine whose run
  // was still working (a long delegation, an approval nobody answered) piled
  // up one more copy every single day, forever.
  it("skips daily occurrences while the previous run is still active", async () => {
    const h = harness();
    const monday = new Date(2026, 7, 17, 9, 0, 0).getTime();
    const tuesday = new Date(2026, 7, 18, 9, 0, 0).getTime();
    const wednesday = new Date(2026, 7, 19, 9, 0, 0).getTime();
    h.manager.create({
      name: "Daily brief",
      prompt: "Summarize the queue",
      botId: "ember-daily",
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      durationMinutes: 30,
    });

    h.setNow(monday);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: monday });

    h.setNow(tuesday);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRoutines()[0]?.nextRunAt).toBe(wednesday);

    h.manager.failThread("thread-1", "Finished test run");
    h.setNow(wednesday);
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(2);
    expect(h.started).toHaveLength(2);
  });

  // Upstream #1564 (e7e20663): skipping is the right default, but a routine
  // that must not lose an occurrence can queue ONE behind the active run, and
  // either way the owner can see how many occurrences were skipped.
  describe("overlap: queue, skipped runs and failure streak", () => {
    const monday = new Date(2026, 7, 17, 9, 0, 0).getTime();
    const day = 24 * 60 * 60_000;
    const daily = (h: ReturnType<typeof harness>, overlap?: "skip" | "queue") => h.manager.create({
      name: "Daily brief", prompt: "Summarize", botId: "ember-daily",
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, ...(overlap ? { overlap } : {}),
    });

    it("counts each skipped occurrence and when the last one was due", async () => {
      const h = harness();
      daily(h);
      h.setNow(monday); await h.manager.tick();
      h.setNow(monday + day); await h.manager.tick();
      h.setNow(monday + 2 * day); await h.manager.tick();
      expect(h.manager.listRuns()).toHaveLength(1);
      expect(h.manager.listRoutines()[0]).toMatchObject({ skippedRuns: 2, lastSkippedAt: monday + 2 * day });
      expect(h.manager.listRoutines()[0]).not.toHaveProperty("overlap");
      expect(new RoutineManager({ ...h.options, emit: () => {} }).listRoutines()[0]).toMatchObject({ skippedRuns: 2 });
    });

    it("queues at most one scheduled run, and starts it only after the active one settles", async () => {
      const h = harness();
      const routine = daily(h, "queue");
      expect(routine.overlap).toBe("queue");
      h.setNow(monday); await h.manager.tick();
      h.setNow(monday + day); await h.manager.tick();
      // The bot has free slots, but the queued run waits for its own routine.
      expect(h.manager.listRuns().map((run) => run.status)).toEqual(["queued", "running"]);
      expect(h.started).toHaveLength(1);
      h.setNow(monday + 2 * day); await h.manager.tick();
      expect(h.manager.listRuns()).toHaveLength(2);
      expect(h.manager.listRoutines()[0]).toMatchObject({ skippedRuns: 1, lastSkippedAt: monday + 2 * day });

      h.manager.failThread("thread-1", "Finished test run");
      await h.manager.tick();
      expect(h.started).toHaveLength(2);
      expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: monday + day });
    });

    it("stores skip as absence, and switching back to skip removes the key", () => {
      const h = harness();
      const routine = daily(h, "queue");
      expect(JSON.parse(readFileSync(h.options.file!, "utf8")).routines[0].overlap).toBe("queue");
      expect(h.manager.update(routine.id, { overlap: "skip" })).not.toHaveProperty("overlap");
      expect(JSON.parse(readFileSync(h.options.file!, "utf8")).routines[0]).not.toHaveProperty("overlap");
      expect(() => h.manager.update(routine.id, { overlap: "backlog" as never })).toThrow("Choose skip or queue");
    });

    it("loads older and hand-edited files safely", () => {
      const h = harness();
      daily(h);
      const file = JSON.parse(readFileSync(h.options.file!, "utf8"));
      file.routines[0] = { ...file.routines[0], overlap: "backlog", skippedRuns: -3, lastSkippedAt: "yesterday", failureStreak: 99 };
      writeFileSync(h.options.file!, JSON.stringify(file));
      const loaded = new RoutineManager({ ...h.options, emit: () => {} }).listRoutines()[0]!;
      for (const key of ["overlap", "skippedRuns", "lastSkippedAt", "failureStreak"]) expect(loaded).not.toHaveProperty(key);
    });

    it("derives the failure streak from settled runs, ignoring cancelled and missed ones", async () => {
      const h = harness();
      const routine = h.manager.create({ name: "Flaky", prompt: "Try", botId: "ember-flaky", enabled: false, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
      const settle = async (ok: boolean) => {
        h.manager.runNow(routine.id);
        await h.manager.tick();
        const threadId = h.started.at(-1)!.threadId;
        h.manager.handleRuntimeEvent({ eventId: threadId, provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok, ...(ok ? {} : { stopReason: "crashed" }) });
        h.setNow(h.nowValue() + 60_000);
      };
      await settle(false);
      await settle(true);
      expect(h.manager.listRoutines()[0]).not.toHaveProperty("failureStreak");
      await settle(false);
      await settle(false);
      const cancelled = h.manager.runNow(routine.id)!;
      await h.manager.cancelRun(cancelled.id);
      expect(h.manager.listRoutines()[0]).toMatchObject({ failureStreak: 2 });
      const frames = h.emitted.filter((frame) => frame.kind === "routine" && frame.routine.id === routine.id);
      expect(frames.at(-1).routine.failureStreak).toBe(2);
      expect(JSON.parse(readFileSync(h.options.file!, "utf8")).routines[0]).not.toHaveProperty("failureStreak");
      await settle(true);
      expect(h.manager.listRoutines()[0]).not.toHaveProperty("failureStreak");
    });
  });

  // #988 subset (adapted from OpenMausBot 1e6737b0): an edit that leaves the
  // schedule and the enabled state alone keeps the routine's cursor.
  // Recomputing it from "now" silently skipped an occurrence that had become
  // due since the last tick, or erased an offline catch-up.
  it("keeps a due occurrence when only the name or instructions change", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Daily work", prompt: "Original", botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const due = routine.nextRunAt!;
    // due, but the scheduler has not ticked since
    h.setNow(due + 60_000);
    const edited = h.manager.update(routine.id, { name: "Renamed", prompt: "Updated" })!;
    expect(edited.nextRunAt).toBe(due);
    expect(edited.updatedAt).toBeGreaterThan(routine.updatedAt);

    // The kept cursor is the durable one, before anything dispatches.
    expect(JSON.parse(readFileSync(h.options.file!, "utf8")).routines[0]).toMatchObject({ name: "Renamed", nextRunAt: due });
    expect(new RoutineManager({ ...h.options, emit: () => {} }).listRoutines()[0]).toMatchObject({ name: "Renamed", nextRunAt: due });

    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ scheduledFor: due, status: "running", routineName: "Renamed" });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.prompt).toBe("Updated");
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBeGreaterThan(due);
  });

  it.each([
    ["daily", { type: "daily", time: "09:00", weekdays: [1, 3] }],
    ["interval", { type: "interval", everyMinutes: 30, anchorAt: new Date(2026, 7, 17, 8, 5).getTime() }],
    ["one-time", { type: "once", at: new Date(2026, 7, 17, 8, 30, 15, 123).getTime() }],
  ] satisfies Array<[string, RoutineSchedule]>)(
    "keeps a due %s occurrence when the same schedule and enabled state are saved again",
    async (_kind, schedule) => {
      const h = harness();
      const routine = h.manager.create({ name: "Resaved", prompt: "Check it", botId: "maus-1", schedule });
      const due = routine.nextRunAt!;
      h.setNow(due + 60_000);
      const resaved = h.manager.update(routine.id, { name: "Resaved again", schedule: structuredClone(schedule), enabled: true })!;
      expect(resaved.nextRunAt).toBe(due);
      expect(resaved.schedule).toEqual(schedule);
      await h.manager.tick();
      expect(h.manager.listRuns()).toHaveLength(1);
      expect(h.manager.listRuns()[0]).toMatchObject({ scheduledFor: due, status: "running" });
    },
  );

  it("recalculates the cursor when the schedule itself changes", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Moved", prompt: "Check it", botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    h.setNow(routine.nextRunAt! + 60_000);
    const later = { type: "daily", time: "10:00", weekdays: [1] } satisfies RoutineSchedule;
    expect(h.manager.update(routine.id, { schedule: later })?.nextRunAt).toBe(nextOccurrence(later, h.nowValue()));
    const interval = { type: "interval", everyMinutes: 45, anchorAt: new Date(2026, 7, 17, 7, 0).getTime() } satisfies RoutineSchedule;
    const moved = h.manager.update(routine.id, { schedule: interval })!;
    expect(moved.nextRunAt).toBe(nextOccurrence(interval, h.nowValue()));
    expect(moved.nextRunAt).toBeGreaterThan(h.nowValue());
    await h.manager.tick();
    expect(h.manager.listRuns()).toEqual([]);
  });

  it("clears the cursor on pause and recalculates it on resume instead of reviving a stale occurrence", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Paused", prompt: "Check it", botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1, 2] },
    });
    const due = routine.nextRunAt!;
    h.setNow(due + 60_000);
    expect(h.manager.update(routine.id, { enabled: false })?.nextRunAt).toBeNull();
    // an edit while paused keeps it paused
    expect(h.manager.update(routine.id, { name: "Still paused" })?.nextRunAt).toBeNull();
    const resumed = h.manager.update(routine.id, { enabled: true })!;
    expect(resumed.nextRunAt).toBe(nextOccurrence(resumed.schedule, h.nowValue()));
    expect(resumed.nextRunAt).toBeGreaterThan(due);
    await h.manager.tick();
    expect(h.manager.listRuns()).toEqual([]);
  });

  it("keeps the previous definition and cursor when an edit cannot be saved", () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Durable", prompt: "Original", botId: "maus-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const due = routine.nextRunAt!;
    h.setNow(due + 60_000);
    const file = h.options.file!;
    // A directory at the destination makes the final atomic rename fail
    // after the temporary file has been written.
    rmSync(file, { force: true });
    mkdirSync(file);
    expect(() => h.manager.update(routine.id, { schedule: { type: "daily", time: "10:00", weekdays: [1] } })).toThrow();
    expect(() => h.manager.update(routine.id, { name: "Renamed" })).toThrow();
    expect(h.manager.listRoutines()[0]).toMatchObject({
      name: "Durable", nextRunAt: due, updatedAt: routine.updatedAt,
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });

    removeTempDirSync(file);
    rmSync(`${file}.tmp`, { force: true });
    expect(h.manager.update(routine.id, { name: "Renamed" })).toMatchObject({ name: "Renamed", nextRunAt: due });
  });

  it("catches up at most the latest interval occurrence without a backlog", async () => {
    const h = harness();
    const anchorAt = new Date(2026, 7, 17, 8, 5).getTime();
    h.manager.create({
      name: "Frequent check",
      prompt: "Check the queue",
      botId: "ember-interval",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });

    h.setNow(anchorAt + 12 * 60_000);
    await h.manager.tick();

    expect(h.manager.listRuns()).toMatchObject([{
      status: "running",
      scheduledFor: anchorAt + 10 * 60_000,
    }]);
    expect(h.manager.listRoutines()[0]?.nextRunAt).toBe(anchorAt + 15 * 60_000);
  });

  it("rebases a scheduled interval queued behind a busy bot before dispatch", async () => {
    const h = harness();
    h.setBot("busy");
    const anchorAt = new Date(2026, 7, 17, 8, 5).getTime();
    h.manager.create({
      name: "Frequent check",
      prompt: "Check the latest queue",
      botId: "ember-interval",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });

    h.setNow(anchorAt);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued", scheduledFor: anchorAt });

    const readyAt = anchorAt + 12 * 60 * 60_000 + 7 * 60_000;
    const latestAt = anchorAt + 12 * 60 * 60_000 + 5 * 60_000;
    h.setNow(readyAt);
    h.setBot("ready");
    await h.manager.tick();

    expect(h.manager.listRuns()).toMatchObject([{
      status: "running",
      scheduledFor: latestAt,
      threadId: "thread-1",
    }]);
    expect(h.started).toEqual([{
      botId: "ember-interval",
      threadId: "thread-1",
      prompt: "Check the latest queue",
    }]);
  });

  it("preserves exact timestamps for manual and webhook interval work", async () => {
    const start = new Date(2026, 7, 17, 8, 0).getTime();
    const manualHarness = harness(start);
    manualHarness.setBot("busy");
    const manualRoutine = manualHarness.manager.create({
      name: "Manual interval check",
      prompt: "Run exactly when requested",
      botId: "ember-manual",
      schedule: { type: "interval", everyMinutes: 5, anchorAt: start },
    });
    const manual = manualHarness.manager.runNow(manualRoutine.id)!;
    manualHarness.setNow(start + 13 * 60 * 60_000);
    manualHarness.setBot("ready");
    await manualHarness.manager.tick();
    expect(manualHarness.manager.listRuns().find((run) => run.id === manual.id)).toMatchObject({
      triggerSource: "manual",
      scheduledFor: start,
      status: "running",
    });

    const webhookHarness = harness(start);
    webhookHarness.setBot("busy");
    const webhookRoutine = webhookHarness.manager.create({
      name: "Webhook id collision",
      prompt: "Keep the delivery timestamp",
      botId: "ember-webhook",
      schedule: { type: "interval", everyMinutes: 5, anchorAt: start },
    });
    const webhook = webhookHarness.manager.enqueueWebhook({
      webhookId: webhookRoutine.id,
      webhookName: "Incoming delivery",
      prompt: "Handle the delivery",
      botId: "ember-webhook",
      runOn: "ember",
      deliveryId: "delivery-exact",
      receivedAt: start,
    });
    webhookHarness.setNow(start + 13 * 60 * 60_000);
    webhookHarness.setBot("ready");
    await webhookHarness.manager.tick();
    expect(webhookHarness.manager.listRuns().find((run) => run.id === webhook.id)).toMatchObject({
      triggerSource: "webhook",
      scheduledFor: start,
      status: "running",
    });
  });

  it("a run with two cards open stays waiting until the last closes", async () => {
    const h = harness();
    const routine = h.manager.create({ name: "Two cards", prompt: "Wait", botId: "ember-two", schedule: { type: "daily", time: "23:59", weekdays: [1] } });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const base = { provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString() };
    const opened = (requestId: string) => h.manager.handleRuntimeEvent({ ...base, eventId: `open-${requestId}`, type: "request.opened", requestId, requestType: "permission", tool: "write", summary: "Approve" } as never);
    const resolved = (requestId: string) => h.manager.handleRuntimeEvent({ ...base, eventId: `done-${requestId}`, type: "request.resolved", requestId, behavior: "allow", source: "user" } as never);
    opened("a"); opened("b");
    resolved("a");
    expect(h.manager.listRuns().find((item) => item.id === run.id)?.status).toBe("waiting");
    resolved("b");
    expect(h.manager.listRuns().find((item) => item.id === run.id)?.status).toBe("running");
  });

  it("a run at its limit keeps needs-you through a further card, and the limit restarts only when the last closes", async () => {
    const h = harness();
    const routine = h.manager.create({ name: "Limit cards", prompt: "Wait", botId: "ember-limit", schedule: { type: "daily", time: "23:59", weekdays: [1] } });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const base = { provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString() };
    const internal = (h.manager as unknown as { runs: RoutineRun[] }).runs.find((item) => item.id === run.id)!;
    h.manager.handleRuntimeEvent({ ...base, eventId: "o1", type: "request.opened", requestId: "a", requestType: "permission", tool: "write", summary: "Approve" } as never);
    internal.status = "needs-you";
    h.manager.handleRuntimeEvent({ ...base, eventId: "o2", type: "request.opened", requestId: "b", requestType: "permission", tool: "write", summary: "Approve" } as never);
    expect(internal.status).toBe("needs-you");
    h.manager.handleRuntimeEvent({ ...base, eventId: "d1", type: "request.resolved", requestId: "a", behavior: "allow", source: "user" } as never);
    expect(internal.resumedAt).toBeUndefined();
    h.manager.handleRuntimeEvent({ ...base, eventId: "d2", type: "request.resolved", requestId: "b", behavior: "allow", source: "user" } as never);
    expect(internal.status).toBe("running");
    expect(internal.resumedAt).toBeDefined();
  });

  it("retains an old waiting run when trimming terminal receipt history", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Waiting approval",
      prompt: "Wait for approval",
      botId: "ember-waiting",
      schedule: { type: "daily", time: "23:59", weekdays: [1] },
    });
    const waiting = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    h.manager.handleRuntimeEvent({
      eventId: "waiting-request",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date().toISOString(),
      type: "request.opened",
      requestType: "permission",
      tool: "write",
      summary: "Approve the write",
    });

    // Seed terminal history directly so this capacity regression does not do
    // two thousand quadratic fixture writes. The final enqueue still crosses
    // the real manager save/retention path that used to evict index zero.
    const internal = h.manager as unknown as { runs: RoutineRun[] };
    const base = internal.runs.find((run) => run.id === waiting.id)!;
    internal.runs = [base, ...Array.from({ length: 1_999 }, (_, index) => ({
      ...base,
      id: `terminal-${index}`,
      status: "completed" as const,
      attention: undefined,
      finishedAt: index + 1,
    }))];
    h.setBot("busy");
    const queued = h.manager.enqueueWebhook({
      webhookId: "hook-capacity",
      webhookName: "Capacity check",
      prompt: "Keep active receipts",
      botId: "ember-capacity",
      runOn: "ember",
      deliveryId: "delivery-capacity",
      receivedAt: 2_001,
    });

    expect(h.manager.listRuns()).toHaveLength(2_001); // A scoped append never retires unrelated history.
    await h.manager.tick(); // The next ordinary maintenance tick services the one eligible victim.
    const retained = h.manager.listRuns();
    expect(retained).toHaveLength(2_000);
    expect(retained.some((run) => run.id === waiting.id && run.status === "waiting")).toBe(true);
    expect(retained.some((run) => run.id === queued.id && run.status === "queued")).toBe(true);
    expect(retained.some((run) => run.id === "terminal-0")).toBe(false);
  });

  it("enforces only the optional run limit from the actual start time", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Bounded check",
      prompt: "Check the queue",
      botId: "ember-timeout",
      schedule: { type: "daily", time: "23:59", weekdays: [1] },
      durationMinutes: 90,
      timeoutMinutes: 5,
    });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const startedAt = h.manager.listRuns().find((candidate) => candidate.id === run.id)?.startedAt;
    expect(startedAt).toBeDefined();

    h.setNow(startedAt! + 5 * 60_000);
    await h.manager.tick();

    expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)).toMatchObject({
      status: "failed",
      error: "Stopped after reaching the 5-minute run limit",
      finishedAt: startedAt! + 5 * 60_000,
    });
    expect(h.interruptedTurns).toEqual([
      { botId: "ember-timeout", threadId: "thread-1", runOn: "ember" },
    ]);
  });

  it("keeps legacy duration metadata without imposing a timeout", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Unbounded check",
      prompt: "Keep checking",
      botId: "ember-unbounded",
      schedule: { type: "daily", time: "23:59", weekdays: [1] },
      durationMinutes: 5,
    });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const startedAt = h.manager.listRuns().find((candidate) => candidate.id === run.id)?.startedAt;
    h.setNow(startedAt! + 6 * 60_000);
    await h.manager.tick();

    expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)).toMatchObject({
      status: "running",
      durationMinutes: 5,
    });
    expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)).not.toHaveProperty("timeoutMinutes");
    expect(h.interruptedTurns).toEqual([]);
  });

  it("reports a timed-out room goal as limit-reached", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Bounded team goal",
      prompt: "Coordinate until the limit",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "daily", time: "23:59", weekdays: [1] },
      timeoutMinutes: 5,
    });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const startedAt = h.manager.listRuns().find((candidate) => candidate.id === run.id)?.startedAt;
    h.setNow(startedAt! + 5 * 60_000);
    await h.manager.tick();

    expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)).toMatchObject({
      status: "failed",
      goalStatus: "limit-reached",
      error: "Stopped after reaching the 5-minute run limit",
    });
    expect(h.interruptedGoals).toEqual([{
      groupId: "room-1",
      threadId: "goal-thread-1",
      outcome: {
        status: "limit-reached",
        detail: "Stopped after reaching the 5-minute run limit",
      },
    }]);
  });

  it("distinguishes direct bot work from room goals coordinated by the same bot", async () => {
    const h = harness();
    const roomRoutine = h.manager.create({
      name: "Coordinate launch",
      prompt: "Coordinate the room",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const roomRun = h.manager.runNow(roomRoutine.id)!;
    await h.manager.tick();

    expect(h.manager.activeRunForBot("chief-1")?.id).toBe(roomRun.id);
    expect(h.manager.activeBotRunForBot("chief-1")).toBeNull();

    const botRoutine = h.manager.create({
      name: "Private brief",
      prompt: "Prepare the private brief",
      botId: "chief-1",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const botRun = h.manager.runNow(botRoutine.id)!;
    await h.manager.tick();

    expect(h.manager.activeRunForBot("chief-1")?.id).toBe(roomRun.id);
    expect(h.manager.activeBotRunForBot("chief-1")?.id).toBe(botRun.id);
    expect(h.manager.activeBotRunForBot("another-bot")).toBeNull();
  });

  it("queues behind a busy room goal, then dispatches it into a detached room task", async () => {
    const h = harness();
    h.setGoal("busy");
    const routine = h.manager.create({
      name: "Team launch",
      prompt: "Prepare and verify the launch",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "queued",
      target: "room-goal",
      groupId: "room-1",
      botId: "chief-1",
    });
    expect(h.startedGoals).toHaveLength(0);

    h.manager.update(routine.id, { target: "bot", groupId: null });
    h.setGoal("ready");
    await h.manager.tick();
    const run = h.manager.listRuns()[0]!;
    expect(h.goalTasks).toEqual([{ groupId: "room-1", title: "Team launch" }]);
    expect(h.startedGoals[0]).toMatchObject({
      groupId: "room-1",
      threadId: "goal-thread-1",
      prompt: "Prepare and verify the launch",
      coordinatorBotId: "chief-1",
      runId: run.id,
    });
    expect(run).toMatchObject({ status: "running", threadId: "goal-thread-1" });
    expect(h.manager.listRoutines()[0]).toMatchObject({ target: "bot", groupId: undefined });
    expect(h.taskActivations).toEqual([]);
  });

  it("fails a queued room goal when its room or coordinator disappears", async () => {
    const h = harness();
    h.setGoal("busy");
    const routine = h.manager.create({
      name: "Team launch",
      prompt: "Prepare the launch",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.setGoal("missing");
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "failed",
      error: "The assigned room or coordinator no longer exists",
    });
    expect(h.startedGoals).toHaveLength(0);
  });

  it("cancels queued work when a routine is paused", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Pauseable check",
      prompt: "Check later",
      botId: "ember-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    h.manager.update(routine.id, { enabled: false });
    h.setBot("ready");
    await h.manager.tick();

    expect(h.manager.listRuns()[0]).toMatchObject({ status: "cancelled" });
    expect(h.started).toHaveLength(0);
  });

  it("disables a deleted room's routines and cancels only that room's active run snapshots", async () => {
    const h = harness();
    const schedule = { type: "daily" as const, time: "23:59", weekdays: [1] };
    const roomRoutine = h.manager.create({
      name: "Room one goal",
      prompt: "Work together",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule,
    });
    const pausedRoomRoutine = h.manager.create({
      name: "Already paused",
      prompt: "Stay paused",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      enabled: false,
      schedule,
    });
    const otherRoomRoutine = h.manager.create({
      name: "Room two goal",
      prompt: "Keep working elsewhere",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-2",
      schedule,
    });
    const botRoutine = h.manager.create({
      name: "Chief's private task",
      prompt: "Keep the direct task running",
      botId: "chief-1",
      schedule,
    });

    const waitingRun = h.manager.runNow(roomRoutine.id)!;
    await h.manager.tick();
    h.manager.handleRuntimeEvent({
      eventId: "room-waiting",
      provider: "fake",
      threadId: "goal-thread-1",
      createdAt: new Date().toISOString(),
      type: "request.opened",
      requestType: "question",
      tool: "ask",
      summary: "Choose an approach",
    });
    const runningRun = h.manager.runNow(roomRoutine.id)!;
    await h.manager.tick();
    const otherRoomRun = h.manager.runNow(otherRoomRoutine.id)!;
    await h.manager.tick();
    const botRun = h.manager.runNow(botRoutine.id)!;
    await h.manager.tick();
    h.setGoal("busy");
    const queuedRun = h.manager.runNow(roomRoutine.id)!;
    await h.manager.tick();

    const pausedBefore = h.manager.listRoutines().find((routine) => routine.id === pausedRoomRoutine.id)!;
    h.emitted.length = 0;
    h.changed.length = 0;
    h.interruptedGoals.length = 0;
    h.manager.disableForGroup("room-1");

    const routines = new Map(h.manager.listRoutines().map((routine) => [routine.id, routine]));
    expect(routines.get(roomRoutine.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(routines.get(pausedRoomRoutine.id)).toEqual(pausedBefore);
    expect(routines.get(otherRoomRoutine.id)).toMatchObject({ enabled: true, groupId: "room-2" });
    expect(routines.get(botRoutine.id)).toMatchObject({ enabled: true, target: "bot" });

    const runs = new Map(h.manager.listRuns().map((run) => [run.id, run]));
    for (const id of [waitingRun.id, runningRun.id, queuedRun.id]) {
      expect(runs.get(id)).toMatchObject({
        status: "cancelled",
        error: "The assigned room was deleted",
        finishedAt: expect.any(Number),
      });
      expect(runs.get(id)?.attention).toBeUndefined();
    }
    expect(runs.get(otherRoomRun.id)).toMatchObject({ status: "running", groupId: "room-2" });
    expect(runs.get(botRun.id)).toMatchObject({ status: "running", target: "bot" });

    expect(h.interruptedGoals).toEqual([
      { groupId: "room-1", threadId: "goal-thread-1" },
      { groupId: "room-1", threadId: "goal-thread-2" },
    ]);
    expect(h.interruptedTurns).toEqual([]);
    expect(h.changed.map((run) => run.id)).toEqual([waitingRun.id, runningRun.id, queuedRun.id]);
    expect(h.emitted.filter((payload) => payload.kind === "routine").map((payload) => payload.routine.id))
      .toEqual([roomRoutine.id]);
    expect(h.emitted.filter((payload) => payload.kind === "routine.run").map((payload) => payload.run.id))
      .toEqual([waitingRun.id, runningRun.id, queuedRun.id]);
  });

  it("snapshots queued instructions so later edits do not rewrite a receipt", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Original brief",
      prompt: "Use the original instructions",
      botId: "ember-2",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.update(routine.id, { name: "Edited brief", prompt: "Use the new instructions" });

    h.setBot("ready");
    await h.manager.tick();

    expect(h.started[0]?.prompt).toBe("Use the original instructions");
    expect(h.manager.listRuns()[0]).toMatchObject({
      routineName: "Original brief",
      prompt: "Use the original instructions",
    });
  });

  it("snapshots attachment context and deep-clones it across public boundaries", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "Original context",
      prompt: "Use the original attachment",
      botId: "ember-context",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      attachments: [{
        id: "original",
        kind: "file",
        name: "original.txt",
        path: "/tmp/original.txt",
        size: 12,
      }],
    });
    const emittedRoutine = h.emitted.find((payload) => payload.kind === "routine").routine;
    emittedRoutine.attachments[0].path = "/tmp/tampered-emission.txt";
    expect(h.manager.listRoutines()[0]?.attachments?.[0]?.path).toBe("/tmp/original.txt");
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.update(routine.id, {
      attachments: [{
        id: "replacement",
        kind: "file",
        name: "replacement.txt",
        path: "/tmp/replacement.txt",
        size: 24,
      }],
    });

    const publicRun = h.manager.listRuns()[0]!;
    publicRun.attachments![0]!.path = "/tmp/tampered.txt";
    expect(h.manager.listRuns()[0]?.attachments?.[0]?.path).toBe("/tmp/original.txt");

    h.setBot("ready");
    await h.manager.tick();
    expect(h.started[0]?.prompt).toBe(
      'Use the original attachment\n\n<attached-file path="/tmp/original.txt" />',
    );
    expect(h.manager.listRuns()[0]?.attachments?.[0]?.path).toBe("/tmp/original.txt");
    expect(h.manager.listRoutines()[0]?.attachments?.[0]?.path).toBe("/tmp/replacement.txt");
  });

  it("escapes attachment paths only in the ephemeral dispatch prompt", async () => {
    const h = harness();
    const unusualPath = '/tmp/a"&<>\t\n\r.png';
    const routine = h.manager.create({
      name: "Inspect image",
      prompt: "Inspect it",
      botId: "ember-image",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      attachments: [{
        id: "image-1",
        kind: "image",
        name: "image.png",
        path: unusualPath,
        size: 128,
      }],
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    expect(h.started[0]?.prompt).toBe(
      'Inspect it\n\n<attached-image path="/tmp/a&quot;&amp;&lt;&gt;&#9;&#10;&#13;.png" />',
    );
    expect(h.manager.listRoutines()[0]?.prompt).toBe("Inspect it");
    expect(h.manager.listRoutines()[0]?.attachments?.[0]?.path).toBe(unusualPath);
    expect(h.manager.listRuns()[0]?.prompt).toBe("Inspect it");
  });

  it("rejects local attachment context on cloud routines", () => {
    const h = harness();
    const attachment = {
      id: "file-1",
      kind: "file" as const,
      name: "private.pdf",
      path: "/tmp/private.pdf",
      size: 42,
    };
    expect(() => h.manager.create({
      name: "Cloud review",
      prompt: "Review this",
      botId: "ember-cloud",
      runOn: "cloud",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
      attachments: [attachment],
    })).toThrow(/only run on this computer/i);

    const local = h.manager.create({
      name: "Local review",
      prompt: "Review this",
      botId: "ember-local",
      runOn: "ember",
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
      attachments: [attachment],
    });
    expect(() => h.manager.update(local.id, { runOn: "cloud" })).toThrow(/cloud file staging/i);
    expect(h.manager.listRoutines()[0]).toMatchObject({ runOn: "ember", attachments: [attachment] });
  });

  it("keeps room goals local and attachment-free", () => {
    const h = harness();
    const base = {
      name: "Team review",
      prompt: "Review this together",
      target: "room-goal" as const,
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "daily" as const, time: "09:00", weekdays: [1] },
    };
    expect(() => h.manager.create({ ...base, runOn: "cloud" })).toThrow(/only run on this computer/i);
    expect(() => h.manager.create({
      ...base,
      attachments: [{ id: "brief", kind: "file", name: "brief.txt", path: "/tmp/brief.txt", size: 10 }],
    })).toThrow(/do not support attachments/i);

    const routine = h.manager.create(base);
    expect(() => h.manager.update(routine.id, { groupId: null })).toThrow(/choose a room/i);
    const botRoutine = h.manager.update(routine.id, { target: "bot", groupId: null });
    expect(botRoutine).toMatchObject({ target: "bot", botId: "chief-1" });
    expect(botRoutine?.groupId).toBeUndefined();
  });

  it("rejects malformed or unbounded attachment metadata", () => {
    const h = harness();
    const base = {
      name: "Validate context",
      prompt: "Review this",
      botId: "ember-local",
      schedule: { type: "daily" as const, time: "09:00", weekdays: [1] },
    };
    expect(() => h.manager.create({
      ...base,
      attachments: [{ id: "bad", kind: "file", name: "bad.txt", path: "/tmp/bad.txt", size: -1 }],
    })).toThrow(/valid attachment/i);
    expect(() => h.manager.create({
      ...base,
      attachments: Array.from({ length: 51 }, (_, index) => ({
        id: `file-${index}`,
        kind: "file" as const,
        name: `${index}.txt`,
        path: `/tmp/${index}.txt`,
        size: index,
      })),
    })).toThrow(/no more than 50 attachments/i);
  });

  it("snapshots and dispatches the selected execution machine", async () => {
    const h = harness();
    h.setBot("busy");
    const routine = h.manager.create({
      name: "VM review",
      prompt: "Review the project on the virtual machine",
      botId: "ember-cloud",
      runOn: "ember",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.update(routine.id, { runOn: "cloud" });

    h.setBot("ready");
    await h.manager.tick();

    expect(h.runOns).toEqual(["ember"]);
    expect(h.manager.listRuns()[0]).toMatchObject({ runOn: "ember" });
    expect(h.manager.listRoutines()[0]).toMatchObject({ runOn: "cloud" });
  });

  it("opens webhook jobs in the assigned bot's live chat", async () => {
    const h = harness();
    const receivedAt = new Date(2026, 7, 17, 8, 2).getTime();
    const queued = h.manager.enqueueWebhook({
      webhookId: "hook-1",
      webhookName: "New ticket",
      prompt: "Handle ticket 42",
      botId: "ember-webhook",
      runOn: "ember",
      deliveryId: "delivery-42",
      receivedAt,
    });
    await h.manager.tick();

    expect(queued).toMatchObject({
      routineId: "hook-1",
      webhookId: "hook-1",
      deliveryId: "delivery-42",
      triggerSource: "webhook",
      scheduledFor: receivedAt,
    });
    expect(queued).not.toHaveProperty("durationMinutes");
    expect(h.started).toEqual([{ botId: "ember-webhook", threadId: "thread-1", prompt: "Handle ticket 42" }]);
    expect(h.runOns).toEqual(["ember"]);
    expect(h.triggerSources).toEqual(["webhook"]);
    expect(h.taskActivations).toEqual([true]);
  });

  it("folds provider lifecycle events into the calendar receipt", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Ship report",
      prompt: "Write the report",
      botId: "ember-3",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = {
      eventId: "event-1",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date(h.manager.listRuns()[0]!.startedAt!).toISOString(),
    };
    const secret = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    h.manager.handleRuntimeEvent({
      ...base,
      type: "request.opened",
      requestType: "question",
      tool: "ask",
      summary: `Choose the two actions before using ${secret}`,
    });
    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "waiting",
      attention: expect.stringContaining("Choose the two actions"),
    });
    expect(h.manager.listRuns()[0]!.attention).not.toContain(secret);
    h.manager.handleRuntimeEvent({ ...base, type: "request.resolved", behavior: "answer", source: "user" });
    expect(h.manager.listRuns()[0]!.attention).toBeUndefined();
    h.manager.handleRuntimeEvent({ ...base, type: "content.delta", streamKind: "reasoning_text", delta: "HTTP 503. Retrying model request." });
    expect(h.manager.listRuns()[0]!.output).toBeUndefined();
    h.manager.handleRuntimeEvent({ ...base, type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Report shipped." });
    h.manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true, cost: 0.02 });

    expect(h.manager.listRuns()[0]).toMatchObject({
      status: "completed",
      output: "Report shipped.",
      cost: 0.02,
    });
  });

  it("ignores intermediate provider completions until the room goal reports its outcome", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Team report",
      prompt: "Write and review the report",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const run = h.manager.listRuns()[0]!;

    expect(h.manager.handleRuntimeEvent({
      eventId: "private-coordinator-text",
      provider: "fake",
      threadId: "goal-thread-1",
      createdAt: new Date().toISOString(),
      type: "item.completed",
      itemType: "assistant_text",
      origin: "engine",
      text: "private coordinator envelope",
    })).toBeNull();
    const folded = h.manager.handleRuntimeEvent({
      eventId: "coordinator-turn-1",
      provider: "fake",
      threadId: "goal-thread-1",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
      cost: 0.03,
    });
    expect(folded).toBeNull();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running" });
    expect(h.manager.listRuns()[0]?.output).toBeUndefined();
    expect(h.manager.listRuns()[0]?.cost).toBeUndefined();

    expect(h.manager.finishGoalRun(run.id, "completed", "Report reviewed and ready.")).toMatchObject({
      status: "completed",
      output: "Report reviewed and ready.",
    });
  });

  it.each(["needs-input", "paused"] satisfies GroupGoalRunStatus[])(
    "keeps a %s room outcome waiting on the human instead of completing the routine",
    async (status) => {
      const h = harness();
      const routine = h.manager.create({
        name: "Bounded team goal",
        prompt: "Reach a bounded result",
        target: "room-goal",
        botId: "chief-1",
        groupId: "room-1",
        schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      });
      h.setNow(routine.nextRunAt!);
      await h.manager.tick();
      const run = h.manager.listRuns()[0]!;

      const finished = h.manager.finishGoalRun(run.id, status, `${status} detail`);
      // the team stopped to ask — that is a run waiting on a person, and the
      // one outcome that must never be filed as a quiet completion
      expect(finished).toMatchObject({ status: "waiting", goalStatus: status, attention: `${status} detail` });
      expect(finished?.finishedAt).toBeUndefined();
      expect(h.failed).toEqual([]);
    },
  );

  it.each(["blocked", "limit-reached"] satisfies GroupGoalRunStatus[])(
    "records a %s room outcome as a failed routine run with the goal's own detail",
    async (status) => {
      const h = harness();
      const routine = h.manager.create({
        name: "Bounded team goal",
        prompt: "Reach a bounded result",
        target: "room-goal",
        botId: "chief-1",
        groupId: "room-1",
        schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
      });
      h.setNow(routine.nextRunAt!);
      await h.manager.tick();
      const run = h.manager.listRuns()[0]!;

      const finished = h.manager.finishGoalRun(run.id, status, `${status} detail`);
      expect(finished).toMatchObject({ status: "failed", goalStatus: status, error: `${status} detail` });
      expect(finished?.finishedAt).toBeTypeOf("number");
      expect(h.failed).toHaveLength(1);
    },
  );

  it("maps failed and stopped room outcomes to their routine terminal states", async () => {
    const failedHarness = harness();
    const failedRoutine = failedHarness.manager.create({
      name: "Failing team goal",
      prompt: "Try the work",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    failedHarness.setNow(failedRoutine.nextRunAt!);
    await failedHarness.manager.tick();
    const failedRun = failedHarness.manager.listRuns()[0]!;
    expect(failedHarness.manager.finishGoalRun(failedRun.id, "failed", "Coordinator crashed")).toMatchObject({
      status: "failed",
      goalStatus: "failed",
      error: "Coordinator crashed",
    });
    expect(failedHarness.failed).toMatchObject([{ id: failedRun.id, status: "failed" }]);

    const stoppedHarness = harness();
    const stoppedRoutine = stoppedHarness.manager.create({
      name: "Stopped team goal",
      prompt: "Try the work",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    stoppedHarness.setNow(stoppedRoutine.nextRunAt!);
    await stoppedHarness.manager.tick();
    const stoppedRun = stoppedHarness.manager.listRuns()[0]!;
    expect(stoppedHarness.manager.finishGoalRun(stoppedRun.id, "stopped", "Stopped by you.")).toMatchObject({
      status: "cancelled",
      goalStatus: "stopped",
    });
    expect(stoppedHarness.failed).toEqual([]);
  });

  it("cancels a running room goal through the room orchestrator", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Cancelable team goal",
      prompt: "Work until stopped",
      target: "room-goal",
      botId: "chief-1",
      groupId: "room-1",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const run = h.manager.listRuns()[0]!;

    expect(await h.manager.cancelRun(run.id)).toMatchObject({ status: "cancelled", goalStatus: "stopped" });
    expect(h.interruptedGoals).toEqual([{ groupId: "room-1", threadId: "goal-thread-1" }]);
    expect(h.interruptedTurns).toEqual([]);
    expect(h.manager.finishGoalRun(run.id, "stopped", "Stopped by you.")).toBeNull();
  });

  it("reports a failed run once with its detached thread", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Broken report",
      prompt: "Write the report",
      botId: "ember-failed",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    h.manager.handleRuntimeEvent({
      eventId: "failed",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: false,
      stopReason: "provider crashed",
    });

    expect(h.failed).toMatchObject([
      {
        routineName: "Broken report",
        botId: "ember-failed",
        threadId: "thread-1",
        status: "failed",
        error: "provider crashed",
      },
    ]);
    expect(h.manager.listRuns()[0]).toMatchObject({ threadId: "thread-1", status: "failed" });

    h.manager.markSeen(h.failed[0].id);
    expect(h.failed).toHaveLength(1);
  });

  // Upstream #1629: the problems pill counted unseen failures but only
  // opening each run one by one could clear it.
  it("marks every unseen failed or missed run seen in one sweep", async () => {
    const h = harness();
    const broken = h.manager.create({ name: "Broken report", prompt: "Write it", botId: "ember-a", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } });
    h.manager.create({ name: "Stale check", prompt: "Stale", botId: "ember-b", schedule: { type: "once", at: new Date(2026, 7, 16, 6, 0).getTime() } });
    const fine = h.manager.create({ name: "Fine brief", prompt: "Brief", botId: "ember-c", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 3).getTime() } });
    const acknowledged = h.manager.create({ name: "Old failure", prompt: "Try", botId: "ember-d", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 4).getTime() } });
    const settle = (threadId: string, ok: boolean) => h.manager.handleRuntimeEvent({
      eventId: threadId, provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok, ...(ok ? {} : { stopReason: "provider crashed" }),
    });

    await h.manager.tick(); // the long-past once routine is recorded as missed
    h.setNow(broken.nextRunAt!); await h.manager.tick(); settle("thread-1", false);
    h.setNow(fine.nextRunAt!); await h.manager.tick(); settle("thread-2", true);
    h.setNow(acknowledged.nextRunAt!); await h.manager.tick(); settle("thread-3", false);
    const byName = () => new Map(h.manager.listRuns().map((run) => [run.routineName, run]));
    h.manager.markSeen(byName().get("Old failure")!.id);

    h.emitted.length = 0;
    const stampAt = new Date(2026, 7, 18, 8, 0).getTime();
    h.setNow(stampAt);
    const stamped = h.manager.markAllSeen();
    expect(stamped.map((run) => run.routineName).sort()).toEqual(["Broken report", "Stale check"]);
    expect(stamped.every((run) => run.seenAt === stampAt)).toBe(true);
    expect(byName().get("Fine brief")!.seenAt).toBeUndefined();
    expect(byName().get("Old failure")!.seenAt).toBeLessThan(stampAt);
    expect(h.emitted.filter((frame) => frame.kind === "routine.run")).toHaveLength(2);

    expect(h.manager.markAllSeen()).toEqual([]);
    const reloaded = new Map(new RoutineManager(h.options).listRuns().map((run) => [run.routineName, run]));
    expect(reloaded.get("Broken report")!.seenAt).toBe(stampAt);
    expect(reloaded.get("Stale check")!.seenAt).toBe(stampAt);
  });

  it.each(["bot", "room-goal"] as const)("a %s run whose start could not be saved starts next time in the task that start opened (upstream f4f2e3d8b + 22bfaa817)", async (target) => {
    const h = harness();
    const routine = h.manager.create({ name: "Unsaved start", prompt: "Do it", botId: "chief-1", ...(target === "room-goal" ? { target, groupId: "room-1" } : {}),
      schedule: { type: "daily", time: "23:59", weekdays: [1] } });
    if (target === "room-goal") h.options.goalTaskExists = (groupId, threadId) => groupId === "room-1" && threadId.startsWith("goal-thread-");
    const run = h.manager.runNow(routine.id)!;
    const manager = h.manager as unknown as { save(options?: { runs?: readonly { status: string }[] }): void };
    const original = manager.save.bind(h.manager);
    let failed = 0;
    vi.spyOn(manager, "save").mockImplementation((options) => {
      // a locked database: contention, so the run stays queued and is retried (a disk fault fails the run instead)
      if (!failed && options?.runs?.some((saved) => saved.status === "running")) { failed += 1; throw new DatabaseBusyError("routines.save", 0); }
      original(options);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await h.manager.tick().catch(() => {});
    expect(failed).toBe(1);
    // runNow's own queued tick may already have retried it; otherwise the next pass does
    const status = () => h.manager.listRuns().find((candidate) => candidate.id === run.id)?.status;
    // the refusal sets a short wait before the next dispatch (q1024-routinebusy backoff); past it the run starts
    if (status() === "queued") { h.setNow(h.nowValue() + 2_000); await h.manager.tick(); }
    expect(status()).toBe("running");
    if (target === "room-goal") {
      expect(h.goalTasks).toHaveLength(1);
      expect(h.startedGoals.map((goal) => goal.threadId)).toEqual(["goal-thread-1"]);
    } else {
      expect(h.taskActivations).toHaveLength(1);
      expect(h.started.map((turn) => turn.threadId)).toEqual(["thread-1"]);
    }
  });

  it("a run that completes after a failed one says the routine recovered, once (upstream 84b63940c)", async () => {
    const h = harness();
    const recovered: Array<{ run: string; failed: string }> = [];
    h.options.onRunRecovered = (run, failed) => recovered.push({ run: run.id, failed: failed.id });
    const routine = h.manager.create({ name: "Morning brief", prompt: "Write it", botId: "ember-a", schedule: { type: "daily", time: "23:59", weekdays: [1] } });
    const finish = async (ok: boolean) => {
      const run = h.manager.runNow(routine.id)!;
      await h.manager.tick();
      const threadId = h.manager.listRuns().find((candidate) => candidate.id === run.id)!.threadId!;
      h.setNow(h.nowValue() + 60_000);
      h.manager.handleRuntimeEvent({ eventId: `end-${run.id}`, provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok, ...(ok ? {} : { stopReason: "provider crashed" }) });
      expect(h.manager.listRuns().find((candidate) => candidate.id === run.id)?.status).toBe(ok ? "completed" : "failed");
      return run.id;
    };
    const first = await finish(true);
    expect(recovered).toEqual([]);
    const broken = await finish(false);
    const fixed = await finish(true);
    expect(recovered).toEqual([{ run: fixed, failed: broken }]);
    await finish(true);
    expect(recovered).toHaveLength(1);
    expect(first).not.toBe(fixed);
    expect(routineRecoveredLine("Morning brief")).toBe("Recovered: Morning brief finished OK.");
  });

  it("rolls the mark-all sweep back when its save fails", async () => {
    const h = harness();
    const routine = h.manager.create({ name: "Broken report", prompt: "Write it", botId: "ember-a", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({ eventId: "broken", provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString(), type: "turn.completed", ok: false, stopReason: "provider crashed" });
    h.emitted.length = 0;
    const save = vi.spyOn(h.manager as unknown as { save(): void }, "save").mockImplementationOnce(() => { throw new Error("fixture disk full"); });
    expect(() => h.manager.markAllSeen()).toThrow("fixture disk full");
    expect(h.manager.listRuns()[0].seenAt).toBeUndefined();
    expect(h.emitted).toHaveLength(0);
    save.mockRestore();
    expect(h.manager.markAllSeen()).toHaveLength(1);
  });

  it.each(["rpc_error", "flux_refusal", "provider message"])("Flux credit routine ends on the fixed line for %s", async stopReason => {
    const h = harness();
    const routine = h.manager.create({ name: "Example", prompt: "Write it", botId: "ember-a", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = { provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString() } as const;
    const message = "Your credit balance could not be verified. Please retry shortly. Top up at https://fluxrouter.ai/home/billing";
    h.manager.handleRuntimeEvent({ ...base, eventId: "detail", type: "runtime.error", message, fluxDecision: { reason: "unresolved", action: "STOP", wait: "-" } } as never);
    h.manager.handleRuntimeEvent({ ...base, eventId: "end", type: "turn.completed", ok: false, stopReason: stopReason === "provider message" ? message : stopReason });
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/^Flux couldn't check your credit just now\./) });
    expect(h.manager.listRuns()[0].error).not.toMatch(/top up|billing/i);
  });

  it.each(["error", "max_tokens", "refusal", "incomplete"])("keeps the detailed runtime error when the turn ends with the bare stop reason %s", async (stopReason) => {
    const h = harness();
    const routine = h.manager.create({ name: "Detailed error", prompt: "Write it", botId: "ember-a", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    const base = { provider: "fake", threadId: "thread-1", createdAt: new Date().toISOString() } as const;
    h.manager.handleRuntimeEvent({ ...base, eventId: "detail", type: "runtime.error", message: "The model rejected the request: quota used up" } as never);
    h.manager.handleRuntimeEvent({ ...base, eventId: "end", type: "turn.completed", ok: false, stopReason });
    expect(h.manager.listRuns()[0].error).toBe("The model rejected the request: quota used up");
  });

  it("fails, not completes, a run whose turn the host stopped (ok:true, stopReason cancelled) (STOP1)", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Stopped report",
      prompt: "Write the report",
      botId: "ember-stopped",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();

    // A watchdog or connection-change interrupt, not the user's cancelRun:
    // the run is still running when the stopped turn settles.
    h.manager.handleRuntimeEvent({
      eventId: "stopped",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
      stopReason: "cancelled",
    });

    expect(h.manager.listRuns()[0]).toMatchObject({ threadId: "thread-1", status: "failed", error: "The run was stopped before it finished" });
    expect(h.failed).toMatchObject([{ routineName: "Stopped report", status: "failed" }]);
  });

  it("fails, not completes, a run whose turn Murage halted at the Ask boundary (ok:true, stopReason ask_stop)", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Ask stopped report",
      prompt: "Write the report",
      botId: "ember-ask-stopped",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({
      eventId: "ask-stopped",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
      stopReason: "ask_stop",
    });
    expect(h.manager.listRuns()[0]).toMatchObject({ threadId: "thread-1", status: "failed", error: ASK_STOP_NOTE });
    expect(h.failed).toMatchObject([{ routineName: "Ask stopped report", status: "failed" }]);
  });

  it("keeps recurring history while advancing the definition", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Daily check",
      prompt: "Check it",
      botId: "ember-4",
      schedule: { type: "daily", time: "08:05", weekdays: [1, 2, 3, 4, 5] },
    });
    h.setNow(routine.nextRunAt!);
    await h.manager.tick();
    h.manager.handleRuntimeEvent({
      eventId: "done",
      provider: "fake",
      threadId: "thread-1",
      createdAt: new Date().toISOString(),
      type: "turn.completed",
      ok: true,
    });

    expect(h.manager.listRuns()).toHaveLength(1);
    expect(h.manager.listRoutines()[0]!.nextRunAt).toBeGreaterThan(routine.nextRunAt!);
  });

  it.each([true, false])("releases the Desk report when the turn ends (success %s)", async ok => {
    const { manager } = harness();
    const routine = manager.create({ name: "Brief", prompt: "Check mail", botId: "ember-5",
      schedule: { type: "daily", time: "07:00", weekdays: [1] } }, undefined, { readyMade: "morning-brief" });
    const run = manager.runNow(routine.id)!;
    await manager.tick();
    const threadId = manager.listRuns().find(item => item.id === run.id)!.threadId!;
    const event = { provider: "fake", threadId, createdAt: new Date().toISOString() };
    const text = 'Review. ```desk[{"title":"Invoice"}]```';
    manager.handleRuntimeEvent({ ...event, eventId: "report", type: "item.completed", itemType: "assistant_text", text } as never);
    const entry = historyInside(manager).liveDispatch.get(run.id);
    expect(entry).toMatchObject({ report: text });
    manager.handleRuntimeEvent({ ...event, eventId: "end", type: "turn.completed", ok } as never);
    expect(entry).not.toHaveProperty("report");
  });

  it("a missed ready-made run offers catch-up without guessing why it was late", async () => {
    const h = harness();
    const routine = h.manager.create({ name: "Brief", prompt: "Check mail", botId: "ember-5",
      schedule: { type: "daily", time: "07:00", weekdays: [0,1,2,3,4,5,6] } }, undefined, { readyMade: "morning-brief" } as never);
    h.setNow(routine.nextRunAt! + 13 * 60 * 60_000);
    await h.manager.tick();
    const missed = h.manager.listRuns()[0]!;
    expect(missed).toMatchObject({ status: "missed", outcome: "could-not", catchUp: true });
    expect(missed.error).not.toMatch(/offline/i);
    expect(h.started).toHaveLength(0);
  });

  it("records a missed receipt instead of launching very stale work", async () => {
    const h = harness();
    const routine = h.manager.create({
      name: "Old check",
      prompt: "Do the old thing",
      botId: "ember-5",
      schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() },
    });
    h.setNow(routine.nextRunAt! + 13 * 60 * 60_000);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "missed" });
    expect(h.started).toHaveLength(0);
    expect(h.failed).toMatchObject([{ id: h.manager.listRuns()[0]!.id, status: "missed" }]);
  });

  it("records a missed receipt for a once routine created with a long-past time", async () => {
    const h = harness();
    const staleAt = new Date(2026, 7, 16, 6, 0, 0).getTime();
    const routine = h.manager.create({
      name: "Stale check",
      prompt: "Do the stale thing",
      botId: "ember-6",
      schedule: { type: "once", at: staleAt },
    });
    expect(routine.nextRunAt).toBe(staleAt);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "missed", scheduledFor: staleAt });
    expect(h.started).toHaveLength(0);
  });

  it("runs a once routine created slightly late and records the original scheduled time", async () => {
    const h = harness();
    const lateAt = new Date(2026, 7, 17, 7, 55, 0).getTime();
    const routine = h.manager.create({
      name: "Late check",
      prompt: "Do the late thing",
      botId: "ember-7",
      schedule: { type: "once", at: lateAt },
    });
    expect(routine.nextRunAt).toBe(lateAt);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running", scheduledFor: lateAt });
  });
});

// 0.1.60 Linux and Windows re-test 2, D4: instructions of 26,712 (Linux) and
// 26,646 (Windows) characters were cut to 20,000 on save with no warning, so
// the task in their last lines never reached the bot.
describe("long routine instructions reach the bot whole", () => {
  const brief = (length: number) => {
    const task = "\nTASK: reply with exactly LONG-BRIEF-DONE and the number of notes above.";
    let body = "";
    for (let note = 1; body.length < length; note++) body += `Note ${String(note).padStart(4, "0")}: background the bot should read before the task below.\n`;
    // The task is the last line, where a cut loses it.
    return body.slice(0, length - task.length) + task;
  };
  for (const length of [26_712, 26_646, 100_000]) {
    it(`keeps all ${length.toLocaleString("en-US")} characters, across a restart, and runs them`, async () => {
      const h = harness(), prompt = brief(length);
      expect(prompt).toHaveLength(length);
      const routine = h.manager.create({ name: "Long brief", prompt, botId: "bot-a", target: "bot", runOn: "ember", enabled: false,
        schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() }, durationMinutes: 15 });
      expect(routine.prompt).toBe(prompt);
      const stored = JSON.parse(readFileSync(h.options.file!, "utf8"));
      expect((stored.routines ?? stored).find((item: { id: string }) => item.id === routine.id).prompt).toBe(prompt);
      const reloaded = new RoutineManager({ ...h.options });
      expect(reloaded.listRoutines().find(item => item.id === routine.id)?.prompt).toBe(prompt);
      h.manager.runNow(routine.id);
      await h.manager.tick();
      expect(h.started[0].prompt).toContain(prompt);
      expect(h.started[0].prompt).toContain("TASK: reply with exactly LONG-BRIEF-DONE");
    });
  }
  it("refuses instructions over the limit with a plain sentence instead of cutting them, on create and on edit", () => {
    const h = harness(), over = brief(100_001);
    const make = () => h.manager.create({ name: "Too long", prompt: over, botId: "bot-a", target: "bot", runOn: "ember", enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() }, durationMinutes: 15 });
    expect(make).toThrow("Routine instructions can be up to 100,000 characters, and these are 100,001. Shorten them, or attach the long part as a file for the bot to read.");
    expect(h.manager.listRoutines()).toHaveLength(0);
    const routine = h.manager.create({ name: "Short", prompt: "Do the thing", botId: "bot-a", target: "bot", runOn: "ember", enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() }, durationMinutes: 15 });
    expect(() => h.manager.update(routine.id, { prompt: over })).toThrow("up to 100,000 characters");
    expect(h.manager.listRoutines()[0].prompt).toBe("Do the thing");
  });
});

it("routines in projects post into the chat without a new goal task", async () => {
  const h = harness();
  const delivered: RoutineRun[] = [];
  h.options.projectRoutine = (run) => { delivered.push(run); return { threadId: "project-chat" }; };
  const routine = h.manager.create({ name: "Project check", prompt: "Check progress", target: "room-goal", botId: "chief-1", groupId: "room-1", schedule: { type: "once", at: new Date(2026, 7, 17, 8, 1).getTime() } });
  h.setNow(routine.nextRunAt!);
  await h.manager.tick();
  expect(delivered).toHaveLength(1);
  expect(h.goalTasks).toHaveLength(0);
  expect(h.startedGoals).toHaveLength(0);
  expect(h.manager.listRuns()[0]).toMatchObject({ threadId: "project-chat", status: "completed" });
});

describe("startup readiness for scheduled and catch-up runs", () => {
  const make = (h: ReturnType<typeof harness>, name: string, at: number) => h.manager.create({
    name, prompt: `Run ${name}`, botId: "bot-a", target: "bot", runOn: "ember", enabled: true,
    schedule: { type: "once", at }, durationMinutes: 15,
  });

  it("holds catch-up runs until the connected-apps inventory has loaded", async () => {
    const h = harness();
    const t0 = h.nowValue();
    let loaded = false;
    make(h, "sweep", t0 - 60_000);
    h.options.startupReady = () => loaded;
    h.manager.start();
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    h.setNow(t0 + 30_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    loaded = true;
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0].prompt).not.toContain("connected apps had not finished loading");
    h.manager.stop();
  });

  it("runs anyway after the bound and tells the bot", async () => {
    const h = harness();
    const t0 = h.nowValue();
    make(h, "sweep", t0 - 60_000);
    h.options.startupReady = () => false;
    h.options.startupWaitMs = 90_000;
    h.manager.start();
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    h.setNow(t0 + 91_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0].prompt).toContain("connected apps had not finished loading");
    h.manager.stop();
  });

  it("never starts two catch-up runs at the same instant", async () => {
    const h = harness();
    const t0 = h.nowValue();
    make(h, "one", t0 - 120_000);
    make(h, "two", t0 - 110_000);
    h.options.startupReady = () => true;
    h.options.catchUpStaggerMs = 20_000;
    h.manager.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.started).toHaveLength(1);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    h.setNow(t0 + 21_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(2);
    h.manager.stop();
  });

  it("defers a run whose connector tools are missing at step 0, then retries at 2 and 10 minutes", async () => {
    const h = harness();
    const t0 = h.nowValue();
    let missing = true;
    h.options.connectorsMissing = () => missing;
    const routine = make(h, "sweep", t0 - 1_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    const run = h.manager.listRuns().find((r) => r.routineId === routine.id)!;
    expect(run.status).toBe("queued");
    expect(run.attention).toMatch(/Waiting for connected apps/);
    h.setNow(t0 + 60_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    h.setNow(t0 + 121_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(0);
    expect(h.manager.listRuns().find((r) => r.id === run.id)!.attention).toMatch(/10 minutes/);
    missing = false;
    h.setNow(t0 + 121_000 + 601_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns().find((r) => r.id === run.id)).toMatchObject({ status: "running" });
    expect(h.manager.listRuns().find((r) => r.id === run.id)!.attention).toBeUndefined();
  });

  it("after both deferrals runs anyway with a note instead of failing", async () => {
    const h = harness();
    const t0 = h.nowValue();
    h.options.connectorsMissing = () => true;
    make(h, "sweep", t0 - 1_000);
    await h.manager.tick();
    h.setNow(t0 + 121_000);
    await h.manager.tick();
    h.setNow(t0 + 121_000 + 601_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0].prompt).toContain("connected apps had not finished loading");
  });

  const startRun = async (h: ReturnType<typeof harness>, name: string) => {
    const routine = make(h, name, h.nowValue() - 1_000);
    await h.manager.tick();
    const run = h.manager.listRuns().find((r) => r.routineId === routine.id)!;
    expect(run.status).toBe("running");
    let n = 0;
    const send = (event: Record<string, unknown>) => h.manager.handleRuntimeEvent({
      eventId: `${name}-${n++}`, provider: "fake", threadId: run.threadId!, createdAt: new Date().toISOString(), ...event,
    } as never);
    return { run, send, settled: () => h.manager.listRuns().find((r) => r.id === run.id)! };
  };

  it.each(["rpc_error", "no_first_response"])("the routine keeps one reason for %s", async stopReason => {
    const h = harness();
    const { send, settled } = await startRun(h, "Report");
    const error = stopReason === "rpc_error" ? "The model could not connect." : "Fuigo went silent for 2 minutes.";
    send({ type: "runtime.error", message: error });
    send({ type: "turn.completed", ok: false, stopReason, cost: null });
    expect([settled().error, routineExports.routineRunCard(settled()).error, h.failed.map(run => run.error)]).toEqual([error, error, [error]]);
  });

  it.each([undefined, "The engine closed before it finished its reply."])("explains an early exit with detail %s", async detail => {
    const h = harness();
    const { send, settled } = await startRun(h, "Build");
    if (detail) send({ type: "runtime.error", message: detail });
    send({ type: "turn.completed", ok: false, stopReason: "exit_before_result", cost: null });
    const error = detail ?? "The bot stopped before it finished this run.";
    expect(settled()).toMatchObject({ status: "failed", error });
    expect(routineExports.routineRunCard(settled()).error).toBe(error);
    expect(h.failed).toEqual([expect.objectContaining({ error })]);
  });

  it("never repeats a partial run after a four-tool Not done reply", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Build and send");
    send({ type: "item.started", itemType: "tool", itemId: "build", title: "Bash" });
    send({ type: "item.completed", itemType: "tool", itemId: "build", ok: true });
    send({ type: "item.completed", itemType: "assistant_text", text: "Not done: built the package but could not message the team." });
    send({ type: "turn.completed", ok: true, cost: 0, toolsUnavailable: ["connected apps", "messaging other bots", "memory", "approvals"] });
    h.setNow(h.nowValue() + 60_000);
    await h.manager.tick();
    expect(h.started).toHaveLength(1);
    expect(settled()).toMatchObject({ status: "failed", error: "Connected apps, messaging other bots, memory and approvals were not ready when this run started, and the run needed them." });
  });

  it("completes a run that did not need the tools that were not ready, and records the degraded availability", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Summarise the notes");
    send({ type: "item.completed", itemType: "assistant_text", text: "Here is the summary." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, toolsUnavailable: ["messaging other bots"] });
    expect(settled()).toMatchObject({ status: "completed", toolsUnavailable: ["messaging other bots"] });
    expect(settled().error).toBeUndefined();
  });

  it("fails a run whose call to a tool that was not ready failed", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Founders sweep");
    send({ type: "item.started", itemType: "tool", itemId: "c1", title: "mcp__composio__COMPOSIO_SEARCH_TOOLS", toolIdentity: { namespace: "composio", name: "COMPOSIO_SEARCH_TOOLS" } });
    send({ type: "item.completed", itemType: "tool", itemId: "c1", ok: false, detail: "No such tool available" });
    send({ type: "item.completed", itemType: "assistant_text", text: "I could not reach your apps." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, toolsUnavailable: ["connected apps", "memory"] });
    const run = settled();
    expect(run.status).toBe("failed");
    expect(run.error).toBe("Connected apps were not ready when this run started, and the run needed them.");
    expect(run.error).not.toMatch(/composio|\u2014/i);
    expect(run.toolsUnavailable).toEqual(["connected apps", "memory"]);
  });

  it("fails a run whose bot said the task is not done for lack of those tools", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Inbox triage");
    send({ type: "item.completed", itemType: "assistant_text", text: "Not done: connected apps were not ready, so I could not read your inbox." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, toolsUnavailable: ["connected apps"] });
    expect(settled()).toMatchObject({ status: "failed", error: "Connected apps were not ready when this run started, and the run needed them." });
  });

  it("a call that worked anyway, or readiness the engine could not report, does not fail a finished run", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Weekly digest");
    send({ type: "item.started", itemType: "tool", itemId: "m1", title: "mcp__murage-memory__memory_search" });
    send({ type: "item.completed", itemType: "tool", itemId: "m1", ok: true });
    send({ type: "item.completed", itemType: "assistant_text", text: "Digest sent." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, mcpReadiness: "unknown" });
    expect(settled()).toMatchObject({ status: "completed", toolsReadiness: "unknown" });
  });

  it("a failed call followed by a successful retry of the same operation does not fail the run", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Retry sweep");
    const identity = { namespace: "composio", name: "COMPOSIO_SEARCH_TOOLS" };
    const input = { queries: [{ use_case: "recent mail" }] };
    send({ type: "item.started", itemType: "tool", itemId: "r1", title: "mcp__composio__COMPOSIO_SEARCH_TOOLS", toolIdentity: identity, input });
    send({ type: "item.completed", itemType: "tool", itemId: "r1", ok: false, detail: "No such tool available" });
    send({ type: "item.started", itemType: "tool", itemId: "r2", title: "mcp__composio__COMPOSIO_SEARCH_TOOLS", toolIdentity: identity, input });
    send({ type: "item.completed", itemType: "tool", itemId: "r2", ok: true });
    send({ type: "item.completed", itemType: "assistant_text", text: "Found three emails." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, toolsUnavailable: ["connected apps"] });
    expect(settled()).toMatchObject({ status: "completed", toolsUnavailable: ["connected apps"] });
    expect(settled().error).toBeUndefined();
  });

  it("detects 'Not done:' through markdown emphasis, leading space and case", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Emphasised inbox triage");
    send({ type: "item.completed", itemType: "assistant_text", text: "  **Not done:** connected apps were not ready." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, toolsUnavailable: ["connected apps"] });
    expect(settled()).toMatchObject({ status: "failed", error: "Connected apps were not ready when this run started, and the run needed them." });
  });

  it("never turns a plain completion into a failure only because readiness was unknown", async () => {
    const h = harness();
    const { send, settled } = await startRun(h, "Unknown readiness");
    send({ type: "item.started", itemType: "tool", itemId: "u1", title: "mcp__composio__COMPOSIO_SEARCH_TOOLS", toolIdentity: { namespace: "composio", name: "COMPOSIO_SEARCH_TOOLS" } });
    send({ type: "item.completed", itemType: "tool", itemId: "u1", ok: false, detail: "rate limited" });
    send({ type: "item.completed", itemType: "assistant_text", text: "Done, with what I had." });
    send({ type: "turn.completed", ok: true, stopReason: "end_turn", cost: 0, mcpReadiness: "unknown" });
    expect(settled()).toMatchObject({ status: "completed", toolsReadiness: "unknown" });
  });
});

describe("a run's history lines (the routine carve-out)", () => {
  it("keeps each new line, counts every repeat and every line past the cap, and survives a restart", async () => {
    const h = harness(); h.setBot("ready");
    const routine = h.manager.create({
      name: "Notes routine", prompt: "Write the report", botId: "bot-a", target: "bot",
      runOn: "ember", enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() },
      durationMinutes: 15, timeoutMinutes: 5,
    });
    const queued = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const threadId = h.manager.listRuns().find((run) => run.id === queued.id)!.threadId!;
    expect(h.manager.noteRunLine("no-such-thread", "x")).toBe(false);
    expect(h.manager.noteRunLine(threadId, "Ran a write whose folder Murage could not read: a")).toBe(true);
    h.manager.noteRunLine(threadId, "Ran a write whose folder Murage could not read: a");
    for (let i = 0; i < 25; i++) h.manager.noteRunLine(threadId, `Ran a write whose folder Murage could not read: ${i}`);
    const run = h.manager.listRuns().find((item) => item.id === queued.id)!;
    expect(run.notes).toHaveLength(20);
    expect(run.notes![0]).toBe("Ran a write whose folder Murage could not read: a");
    // one repeat, and 6 lines past the cap of 20
    expect(run.notesMore).toBe(7);
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRuns().find((item) => item.id === queued.id)).toMatchObject({ notes: run.notes, notesMore: 7 });
  });
});

describe("unknown routine file fields round-trip (104 S4)", () => {
  it("keeps unknown file-level, routine-level and schedule fields across a save", () => {
    const h = harness();
    const file = h.options.file!;
    h.manager.create({
      name: "Keep fields", prompt: "p", botId: "bot-a", target: "bot", runOn: "ember", enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: h.nowValue() },
    });
    const disk = JSON.parse(readFileSync(file, "utf8"));
    disk.futureFileField = { keep: true };
    disk.routines[0].futureRoutineField = "x";
    disk.routines[0].schedule.futureScheduleField = 7;
    writeFileSync(file, JSON.stringify(disk, null, 2));
    const h2 = (() => { const m = new RoutineManager({ ...h.options }); return m; })();
    h2.create({
      name: "Second", prompt: "p", botId: "bot-a", target: "bot", runOn: "ember", enabled: false,
      schedule: { type: "daily", time: "09:00", weekdays: [1] },
    });
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.futureFileField).toEqual({ keep: true });
    const first = after.routines.find((r: any) => r.name === "Keep fields");
    expect(first.futureRoutineField).toBe("x");
    expect(first.schedule.futureScheduleField).toBe(7);
  });
});

// ── SL-L: a routine waiting for its first seat (1.0.4 item 127) ───────────
describe("SL-L: a routine run waiting in line for a busy folder, computer or browser", () => {
  const create = (h: ReturnType<typeof harness>) => h.manager.create({
    name: "Folder sweep",
    prompt: "Sweep the folder",
    botId: "ember-seat",
    schedule: { type: "daily", time: "23:59", weekdays: [1] },
    timeoutMinutes: 60,
  });
  const runOf = (manager: RoutineManager, id: string) => manager.listRuns().find((candidate) => candidate.id === id)!;
  async function running(h: ReturnType<typeof harness>) {
    const routine = create(h);
    const queued = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    const run = runOf(h.manager, queued.id);
    expect(run.status).toBe("running");
    return { routine, run };
  }

  it.each([
    ["two accounts", "second", false, { kind: "unknown", parts: [{ kind: "flux", name: "Flux", amount: 3 }] }],
    ["same account", "first", false, { kind: "unknown", parts: [{ kind: "flux", name: "Flux", amount: 3 }] }],
    ["partial", "first", true, { kind: "unknown", parts: [{ kind: "flux", name: "Flux", amount: 3 }] }],
  ] as const)("routine payer survives a card and reload (%s)", async (_, account, partial, payer) => {
    const h = harness();
    const { run } = await running(h);
    const threadId = run.threadId!;
    const finish = (id: string, charge: number) => h.manager.handleRuntimeEvent({
      eventId: String(charge), threadId, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
      type: "turn.completed", ok: true, cost: 5, charge, chargePartial: partial,
    }, undefined, { runId: run.id, account: id, payer: { kind: "flux", name: "Flux" } });
    expect(h.manager.cardOpened(threadId, "one", "Choose")).toBe(true);
    finish("first", 1);
    expect(h.manager.cardClosed(threadId, "one")).toBe(true);
    finish(account, 2);
    const saved = new RoutineManager(h.options).runById(run.id);
    expect(saved?.payer).toEqual(payer);
    expect(saved?.cost).toBe(account === "first" ? 10 : null);
  });

  it.each(["changed", "unproved"])("routine payment never combines %s accounts after a card", async mode => {
    const h = harness();
    const { run } = await running(h);
    const threadId = run.threadId!;
    const finish = (account: string) => h.manager.handleRuntimeEvent({
      eventId: account || "unproved", threadId, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
      type: "turn.completed", ok: true, cost: 5, charge: 1,
    }, undefined, { runId: run.id, account, payer: { kind: "own-key", name: "OpenRouter" } });
    expect(h.manager.cardOpened(threadId, "one", "Choose")).toBe(true);
    finish(mode === "changed" ? "first" : "");
    expect(h.manager.cardClosed(threadId, "one")).toBe(true);
    finish(mode === "changed" ? "second" : "");
    expect(new RoutineManager(h.options).runById(run.id)).toMatchObject({ payer: { kind: "unknown" }, cost: null });
  });

  it.each([["first", 7], ["second", null]] as const)("routine payment adds an unnamed payer's turns only on one account (then %s)", async (next, cost) => {
    const h = harness();
    const { run } = await running(h);
    const threadId = run.threadId!;
    const finish = (account: string, spent: number) => h.manager.handleRuntimeEvent({
      eventId: `${account}-${spent}`, threadId, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
      type: "turn.completed", ok: true, cost: spent,
    }, undefined, { runId: run.id, account, payer: { kind: "unknown" } });
    expect(h.manager.cardOpened(threadId, "one", "Choose")).toBe(true);
    finish("first", 5);
    expect(h.manager.cardClosed(threadId, "one")).toBe(true);
    finish(next, 2);
    const saved = new RoutineManager(h.options).runById(run.id);
    expect(saved?.cost).toBe(cost);
    expect(saved?.payer).toEqual({ kind: "unknown" });
  });

  const PLAN = { kind: "subscription", name: "Claude" } as const;
  const FLUX = { kind: "flux", name: "Flux" } as const;
  const ended = (h: ReturnType<typeof harness>, run: RoutineRun, payer: typeof PLAN | typeof FLUX, more: object = {}) => h.manager.handleRuntimeEvent({
    eventId: `end-${h.nowValue()}`, threadId: run.threadId!, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
    type: "turn.completed", ok: true, cost: 5, charge: payer === FLUX ? 1 : undefined, ...more,
  } as never, undefined, { runId: run.id, account: "first", payer });

  it("routine payment is unknown from the start and named only at a clean end", async () => {
    const h = harness();
    const { run } = await running(h);
    expect(new RoutineManager({ ...h.options }).runById(run.id)?.payer).toEqual({ kind: "unknown" });
    const again = harness();
    const second = (await running(again)).run;
    ended(again, second, PLAN);
    expect(new RoutineManager(again.options).runById(second.id)).toMatchObject({ status: "completed", payer: PLAN });
  });

  it.each([
    ["Stop", PLAN], ["Stop", FLUX], ["the time limit", PLAN], ["a restart", PLAN], ["a restart", FLUX],
  ] as const)("routine payment stays unknown when a run on a card goes on and %s ends it (%j)", async (way, payer) => {
    const h = harness();
    const { run } = await running(h);
    expect(h.manager.cardOpened(run.threadId!, "one", "Choose")).toBe(true);
    ended(h, run, payer);
    expect(h.manager.cardClosed(run.threadId!, "one")).toBe(true);
    if (way === "Stop") await h.manager.cancelRun(run.id);
    if (way === "the time limit") { h.setNow(h.nowValue() + 25 * 3_600_000); await h.manager.tick(); }
    const saved = new RoutineManager(h.options).runById(run.id);
    expect(saved?.status).toBe(way === "Stop" ? "cancelled" : "failed");
    expect(saved?.payer).toEqual(payer === FLUX ? { kind: "unknown", parts: [{ ...FLUX, amount: 1 }] } : { kind: "unknown" });
    expect(saved?.cost).toBe(5);
  });

  it("routine payment stays unknown for a failed run, with what it paid", async () => {
    const h = harness();
    const { run } = await running(h);
    ended(h, run, FLUX, { ok: false, stopReason: "error" });
    expect(new RoutineManager(h.options).runById(run.id)).toMatchObject({ status: "failed", payer: { kind: "unknown", parts: [{ ...FLUX, amount: 1 }] } });
  });

  it("routine payment stays unknown for a run that waited in line", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.runSeatWait(run.id, "working-folder");
    h.manager.runSeatWait(run.id, null);
    ended(h, run, PLAN);
    expect(new RoutineManager(h.options).runById(run.id)).toMatchObject({ status: "completed", payer: { kind: "unknown" } });
  });

  it.each([
    ["Flux", FLUX], ["an own key", { kind: "own-key", name: "OpenRouter" }],
  ] as const)("routine payment keeps the proven part of one turn on %s", async (_, payer) => {
    const h = harness();
    const paidRun = async (charge: number, chargePartial?: true) => {
      const { run } = await running(h);
      h.manager.handleRuntimeEvent({ eventId: `end-${charge}`, threadId: run.threadId!, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
        type: "turn.completed", ok: true, cost: null, charge, chargePartial,
      }, undefined, { runId: run.id, account: "first", payer });
      return new RoutineManager(h.options).runById(run.id)!;
    };
    // An overloaded attempt reported nothing, its retry $0.20 (openai-chat.test.ts, "accounts for both issued attempts").
    const partial = await paidRun(0.2, true);
    const whole = await paidRun(1);
    // SpendCard.dom.test.ts shows these two receipts as $1.20 today.
    expect(partial).toMatchObject({ status: "completed", cost: null, payer: { kind: "unknown", parts: [{ ...payer, amount: 0.2 }] } });
    expect(whole).toMatchObject(payer.kind === "flux" ? { payer: { ...payer, charge: 1 } } : { payer, cost: 1 });
  });

  it("routine payment keeps the payer of a run whose partial charge proves no amount", async () => {
    const h = harness();
    const { run } = await running(h);
    ended(h, run, FLUX, { cost: null, charge: 0, chargePartial: true });
    expect(new RoutineManager(h.options).runById(run.id)?.payer).toEqual(FLUX);
  });

  it("routine payment of a run on its backup engine is not known, with what it paid", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.handleRuntimeEvent({ eventId: "end", threadId: run.threadId!, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
      type: "turn.completed", ok: true, cost: 5, charge: 1 }, undefined, { runId: run.id, account: "first", payer: FLUX, backup: true });
    expect(new RoutineManager(h.options).runById(run.id)?.payer).toEqual({ kind: "unknown", parts: [{ ...FLUX, amount: 1 }] });
  });

  it("routine payment stays unknown for a run that waited in line before a restart", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.runSeatWait(run.id, "working-folder");
    const reloaded = new RoutineManager(h.options);
    await reloaded.tick();
    const again = runOf(reloaded, run.id);
    expect(again).toMatchObject({ status: "running" });
    expect(again.seatGrantedAt).toBeUndefined();
    ended({ ...h, manager: reloaded }, again, PLAN);
    expect(new RoutineManager(h.options).runById(run.id)).toMatchObject({ status: "completed", payer: { kind: "unknown" } });
  });

  it("routine payment keeps a complete own-key charge without a cost", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.handleRuntimeEvent({ eventId: "end", threadId: run.threadId!, provider: "fake", createdAt: new Date(h.nowValue()).toISOString(),
      type: "turn.completed", ok: true, cost: null, charge: 1.14,
    }, undefined, { runId: run.id, account: "first", payer: { kind: "own-key", name: "OpenRouter" } });
    expect(new RoutineManager(h.options).runById(run.id)).toMatchObject({ payer: { kind: "own-key", name: "OpenRouter" }, cost: 1.14 });
  });

  it("routine payment keeps the same turn after late approval", async () => {
    const h = harness();
    const { run } = await running(h);
    const base = { threadId: run.threadId!, provider: "fake", createdAt: new Date(h.nowValue()).toISOString() };
    h.manager.handleRuntimeEvent({ ...base, eventId: "ask", type: "request.opened", requestId: "a", requestType: "permission", tool: "write", summary: "Approve" } as never);
    h.setNow(h.nowValue() + 61 * 60_000);
    await h.manager.tick();
    expect(runOf(h.manager, run.id).status).toBe("needs-you");
    h.manager.handleRuntimeEvent({ ...base, eventId: "answer", type: "request.resolved", requestId: "a", behavior: "allow", source: "user" } as never);
    h.manager.handleRuntimeEvent({ ...base, eventId: "end", type: "turn.completed", ok: true, cost: 5, charge: 1 },
      undefined, { runId: run.id, account: "first", payer: { kind: "flux", name: "Flux" } });
    expect(new RoutineManager(h.options).runById(run.id)?.payer).toEqual({ kind: "flux", name: "Flux", charge: 1 });
  });

  it("hands the scheduler's own run id to the turn it starts", async () => {
    const h = harness();
    const ids: Array<string | undefined> = [];
    h.options.startTurn = async (botId, threadId, prompt, _runOn, _trigger, _onError, _eventId, _notOwner, routineRunId) => {
      h.started.push({ botId, threadId, prompt });
      ids.push(routineRunId);
    };
    const { run } = await running(h);
    expect(ids).toEqual([run.id]);
  });

  it("cancelling a requeued run after restart leaves its former thread alone", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.runSeatWait(run.id, "working-folder");
    const reloaded = new RoutineManager(h.options);
    expect(runOf(reloaded, run.id)).toMatchObject({ status: "queued", threadId: run.threadId });
    expect((await reloaded.cancelRun(run.id))?.status).toBe("cancelled");
    expect(h.interruptedTurns).toEqual([]);
  });

  // User failure: a routine queued behind a busy folder is failed at restart instead of running.
  it("puts a run that was waiting for its first seat back in the queue at restart, and runs it once", async () => {
    const h = harness();
    const { run } = await running(h);
    const waitingSince = h.nowValue();
    h.manager.runSeatWait(run.id, "working-folder");
    expect(runOf(h.manager, run.id)).toMatchObject({ status: "running", seatWait: { kind: "working-folder", at: waitingSince } });
    const reloaded = new RoutineManager(h.options);
    const back = runOf(reloaded, run.id);
    expect(back).toMatchObject({ status: "queued", scheduledFor: run.scheduledFor });
    expect(back.notes).toContain("waited for a busy working folder across a restart");
    expect(back.seatWait).toBeUndefined();
    expect(back.startedAt).toBeUndefined();
    expect(back.error).toBeUndefined();
    expect(h.failed).toEqual([]);
    const before = h.started.length;
    await reloaded.tick();
    await reloaded.tick();
    expect(h.started.length).toBe(before + 1);
    expect(runOf(reloaded, run.id).status).toBe("running");
    expect(reloaded.listRuns().filter((candidate) => candidate.routineId === run.routineId)).toHaveLength(1);
  });

  // User failure: a run that had already started work is run a second time after a restart.
  it("fails, as before, a run whose seat was granted or that a card answer carried on", async () => {
    const granted = harness();
    const first = (await running(granted)).run;
    granted.manager.runSeatWait(first.id, "computer");
    granted.manager.runSeatWait(first.id, null);
    expect(runOf(granted.manager, first.id).seatGrantedAt).toBe(granted.nowValue());
    const afterGrant = runOf(new RoutineManager(granted.options), first.id);
    expect(afterGrant).toMatchObject({ status: "failed", error: "Murage restarted while this routine was running" });

    const carried = harness();
    const second = (await running(carried)).run;
    carried.manager.runSeatWait(second.id, "working-folder");
    const threadId = second.threadId!;
    expect(carried.manager.cardOpened(threadId, "req-1", "Allow the folder?")).toBe(true);
    carried.manager.handleRuntimeEvent({ eventId: "e1", provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok: true });
    carried.setNow(carried.nowValue() + 60_000);
    expect(carried.manager.cardClosed(threadId, "req-1")).toBe(true);
    // the continuation's own wait is never recorded as a first seat
    carried.manager.runSeatWait(second.id, "browser");
    expect(runOf(carried.manager, second.id).seatWait?.kind).toBe("working-folder");
    const afterResume = runOf(new RoutineManager(carried.options), second.id);
    expect(afterResume).toMatchObject({ status: "failed", error: "Murage restarted while this routine was running" });
  });

  // User failure: two copies of the same routine run after a restart.
  it("cancels the recovered run when a later occurrence is already queued, so exactly one runs", async () => {
    const h = harness();
    const { routine, run } = await running(h);
    h.manager.runSeatWait(run.id, "working-folder");
    h.setBot("busy");
    const later = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    expect(runOf(h.manager, later.id).status).toBe("queued");
    const reloaded = new RoutineManager(h.options);
    const recovered = runOf(reloaded, run.id);
    expect(recovered.status).toBe("cancelled");
    expect(recovered.notes).toContain("a later occurrence is already queued");
    expect(runOf(reloaded, later.id).status).toBe("queued");
    h.setBot("ready");
    const before = h.started.length;
    await reloaded.tick();
    await reloaded.tick();
    expect(h.started.length).toBe(before + 1);
    expect(reloaded.listRuns().filter((candidate) => candidate.status === "running").map((candidate) => candidate.id)).toEqual([later.id]);
  });

  // User failure: a 60-minute routine is stopped by its own limit while it only waited in line.
  it("does not charge time in line against the run limit, and counts it from the grant", async () => {
    const h = harness();
    const { run } = await running(h);
    const startedAt = run.startedAt!;
    h.manager.runSeatWait(run.id, "working-folder");
    h.setNow(startedAt + 120 * 60_000);
    await h.manager.tick();
    expect(runOf(h.manager, run.id).status).toBe("running");
    expect(h.interruptedTurns).toEqual([]);
    h.manager.runSeatWait(run.id, null);
    h.setNow(startedAt + 179 * 60_000);
    await h.manager.tick();
    expect(runOf(h.manager, run.id).status).toBe("running");
    h.setNow(startedAt + 180 * 60_000);
    await h.manager.tick();
    expect(runOf(h.manager, run.id)).toMatchObject({ status: "failed", error: "Stopped after reaching the 60-minute run limit" });
    expect(h.interruptedTurns).toHaveLength(1);
  });

  // Downgrade to 1.0.3: the waiting row must be one 1.0.3 reads (a known
  // status, plain extra fields its loader spreads) and fails as a live run.
  it("downgrade rehearsal: a waiting row is a plain running row and keeps its fields when failed", async () => {
    const h = harness();
    const { run } = await running(h);
    h.manager.runSeatWait(run.id, "working-folder");
    const saved = readRoutinesWithRuns(h.options.file!).runs.find((candidate: { id: string }) => candidate.id === run.id) as Record<string, unknown>;
    expect(saved.status).toBe("running");
    expect(saved.seatWait).toEqual({ kind: "working-folder", at: h.nowValue() });
    expect(JSON.parse(JSON.stringify(saved))).toEqual(saved);
    // what 1.0.3 does with any live row: failed, nothing dropped
    h.manager.runSeatWait(run.id, null);
    const failed = runOf(new RoutineManager(h.options), run.id);
    expect(failed).toMatchObject({ status: "failed", error: "Murage restarted while this routine was running", seatGrantedAt: h.nowValue() });
  });
});

// 1.0.8 owner zone: changing the owner's zone moves process.env.TZ (owner-time-zone.ts), and daily routines' next
// times, worked out in the old zone, are worked out again in the new one (index.ts ownerZoneChanged).
describe("a daily routine when the owner's time zone changes", () => {
  const bootTz = process.env.TZ;
  afterEach(() => { if (bootTz === undefined) delete process.env.TZ; else process.env.TZ = bootTz; });
  const everyDay = { type: "daily" as const, time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] };
  const runsOf = (h: ReturnType<typeof harness>, id: string) => h.manager.listRuns().filter((run) => run.routineId === id);

  it("runs at 09:00 in the new zone, not once more at the old zone's 09:00 first", async () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    expect(routine.nextRunAt).toBe(Date.parse("2026-10-26T09:00:00Z"));
    process.env.TZ = "America/Chicago";
    expect(h.manager.rescheduleForZoneChange().map((item) => item.id)).toEqual([routine.id]);
    // 09:00 in Chicago (CDT) is 14:00 UTC
    expect(h.manager.listRoutines()[0].nextRunAt).toBe(Date.parse("2026-10-26T14:00:00Z"));
    h.setNow(Date.parse("2026-10-26T09:30:00Z"));
    await h.manager.tick();
    expect(runsOf(h, routine.id)).toHaveLength(0);
    h.setNow(Date.parse("2026-10-26T14:01:00Z"));
    await h.manager.tick();
    expect(runsOf(h, routine.id).map((run) => run.scheduledFor)).toEqual([Date.parse("2026-10-26T14:00:00Z")]);
    expect(h.manager.listRoutines()[0].nextRunAt).toBe(Date.parse("2026-10-27T14:00:00Z"));
  });

  it("keeps a day that already ran: no second run on the same calendar day in the new zone", async () => {
    process.env.TZ = "Asia/Bangkok";
    const h = harness(Date.parse("2026-10-26T01:00:00Z"));
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    // 09:00 in Bangkok is 02:00 UTC; it runs
    h.setNow(Date.parse("2026-10-26T02:01:00Z"));
    await h.manager.tick();
    expect(runsOf(h, routine.id)).toHaveLength(1);
    // 03:00 in London on 26 October: 09:00 there today would be a second brief on a day that had one
    h.setNow(Date.parse("2026-10-26T03:00:00Z"));
    process.env.TZ = "Europe/London";
    h.manager.rescheduleForZoneChange();
    expect(h.manager.listRoutines()[0].nextRunAt).toBe(Date.parse("2026-10-27T09:00:00Z"));
  });

  it("leaves a next time that is already due for the tick, and moves nothing when no daily routine is ahead", () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    h.setNow(Date.parse("2026-10-26T09:05:00Z"));
    process.env.TZ = "America/Chicago";
    expect(h.manager.rescheduleForZoneChange()).toEqual([]);
    expect(h.manager.listRoutines().find((item) => item.id === routine.id)?.nextRunAt).toBe(Date.parse("2026-10-26T09:00:00Z"));
  });
});

// Astra r2: an occurrence kept due through a zone change, then run, takes the next day in the new zone, never a
// second run later the same calendar day; and a change whose routine write failed before a restart is carried over.
describe("a daily routine due through a change of the owner's time zone", () => {
  const bootTz = process.env.TZ;
  afterEach(() => { if (bootTz === undefined) delete process.env.TZ; else process.env.TZ = bootTz; });
  const everyDay = { type: "daily" as const, time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] };

  it("runs the due 09:00 UTC occurrence once and takes tomorrow's 09:00 in Chicago, not today's", async () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    // automations paused: no tick while 09:00 UTC comes due; the zone changes at 09:05 UTC
    h.setNow(Date.parse("2026-10-26T09:05:00Z"));
    process.env.TZ = "America/Chicago";
    expect(h.manager.rescheduleForZoneChange()).toEqual([]);
    // resumed: the kept occurrence runs
    h.setNow(Date.parse("2026-10-26T09:10:00Z"));
    await h.manager.tick();
    const runs = () => h.manager.listRuns().filter((run) => run.routineId === routine.id);
    expect(runs().map((run) => run.scheduledFor)).toEqual([Date.parse("2026-10-26T09:00:00Z")]);
    // 04:00 in Chicago ran on 26 October; 09:00 there (14:00 UTC) would be a second run that day
    expect(h.manager.listRoutines()[0].nextRunAt).toBe(Date.parse("2026-10-27T14:00:00Z"));
  });

  it("a retried change still moves a next time that came due while the write kept failing", async () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    // the zone changes at 08:55 UTC, the routine file cannot be written until 09:01 UTC
    const since = Date.parse("2026-10-26T08:55:00Z");
    process.env.TZ = "America/Chicago";
    h.setNow(Date.parse("2026-10-26T09:01:00Z"));
    expect(h.manager.rescheduleForZoneChange({ since }).map((item) => item.id)).toEqual([routine.id]);
    expect(h.manager.listRoutines()[0].nextRunAt).toBe(Date.parse("2026-10-26T14:00:00Z"));
    await h.manager.tick();
    expect(h.manager.listRuns()).toEqual([]);
  });

  it("while new runs wait for a zone change, a run already going still stops at its limit", async () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    let held = false;
    h.options.dispatchHeld = () => held;
    const routine = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay, timeoutMinutes: 5 });
    h.manager.runNow(routine.id);
    await h.manager.tick();
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "running" });
    held = true;
    h.setNow(Date.parse("2026-10-26T06:06:00Z"));
    await h.manager.tick();
    expect(h.interruptedTurns.map((entry) => entry.botId)).toEqual(["ember-1"]);
    // and a due occurrence waits
    h.setNow(Date.parse("2026-10-26T09:05:00Z"));
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(1);
    held = false;
    await h.manager.tick();
    expect(h.manager.listRuns()).toHaveLength(2);
  });

  it("at boot moves only a routine whose next time is off its wall-clock time in the zone now in force", () => {
    process.env.TZ = "UTC";
    const h = harness(Date.parse("2026-10-26T06:00:00Z"));
    const stale = h.manager.create({ name: "Morning brief", prompt: "Brief me", botId: "ember-1", schedule: everyDay });
    process.env.TZ = "America/Chicago";
    // made in Chicago: already at its own 09:00 there
    const current = h.manager.create({ name: "Evening brief", prompt: "Brief me", botId: "ember-1", schedule: { ...everyDay, time: "18:00" } });
    const currentAt = h.manager.listRoutines().find((item) => item.id === current.id)?.nextRunAt;
    expect(h.manager.rescheduleForZoneChange({ offWallClockOnly: true }).map((item) => item.id)).toEqual([stale.id]);
    expect(h.manager.listRoutines().find((item) => item.id === stale.id)?.nextRunAt).toBe(Date.parse("2026-10-26T14:00:00Z"));
    expect(h.manager.listRoutines().find((item) => item.id === current.id)?.nextRunAt).toBe(currentAt);
    expect(h.manager.rescheduleForZoneChange({ offWallClockOnly: true })).toEqual([]);
  });
});

it("PAUSE100 retains scheduled and manual work beyond twelve hours, then starts it once when the hold clears", async () => {
  const h = harness();
  let held = true;
  h.options.spendHold = () => held ? "Flux work waits" : null;
  const routine = h.manager.create({ name: "Spending fixture", prompt: "Synthetic work", botId: "bot-a", enabled: true, schedule: { type: "once", at: h.nowValue() + 1000 } });
  h.setNow(h.nowValue() + 1000);
  await h.manager.tick();
  const scheduled = h.manager.listRuns().find(run => run.routineId === routine.id)!;
  expect(scheduled.status).toBe("queued");
  expect(h.started).toEqual([]);
  h.setNow(h.nowValue() + 13 * 3600_000);
  await h.manager.tick();
  expect(h.manager.listRuns().find(run => run.id === scheduled.id)?.status).toBe("queued");
  held = false;
  await h.manager.tick();
  expect(h.started).toHaveLength(1);
  expect(h.manager.listRuns().find(run => run.id === scheduled.id)?.status).toBe("running");
});

it("PAUSE100 a hold arriving during a routine start returns it to the durable queue", async () => {
  const h = harness();
  h.options.startTurn = async () => { throw Object.assign(new Error("Flux work waits"), { code: "spend_limit" }); };
  const routine = h.manager.create({ name: "Spending race", prompt: "Synthetic work", botId: "bot-a", enabled: true, schedule: { type: "once", at: h.nowValue() + 1000 } });
  h.setNow(h.nowValue() + 1000);
  await h.manager.tick();
  expect(h.manager.listRuns().find(run => run.routineId === routine.id)).toMatchObject({ status: "queued", spendWait: "Flux work waits" });
});

it("the create route refuses a switched-on one-time routine whose moment has long passed, so none is created to come up Paused", () => {
  const now = 1_800_000_000_000;
  const old = { enabled: true, schedule: { type: "once", at: now - 11 * 60_000 } };
  expect(routineOnceInPastRefusal(old, now)).toEqual({ code: "once_in_past", error: expect.stringContaining("already passed") });
  expect(routineOnceInPastRefusal({ ...old, runNow: true }, now)).toMatchObject({ code: "once_in_past" });
  expect(routineOnceInPastRefusal({ enabled: true, schedule: { type: "once", at: now + 60_000 } }, now)).toBeNull();
  expect(routineOnceInPastRefusal({ enabled: false, schedule: { type: "once", at: now - 1000 } }, now)).toBeNull();
  expect(routineOnceInPastRefusal({ enabled: true, schedule: { type: "interval", everyMinutes: 30, anchorAt: now - 1000 } as never }, now)).toBeNull();
});

it("a one-time moment that passed within 10 minutes is offered as run now, and accepted as run now only when the client asked", () => {
  const now = 1_800_000_000_000;
  for (const ago of [0, 1000, 9 * 60_000, 10 * 60_000]) {
    const body = { schedule: { type: "once", at: now - ago } };
    expect(routineOnceInPastRefusal(body, now)).toEqual({ code: "once_just_passed", error: "That time just passed. Run it now instead?" });
    expect(routineOnceInPastRefusal({ ...body, runNow: true }, now)).toEqual({ runNowAt: now });
  }
  expect(routineOnceInPastRefusal({ schedule: { type: "once", at: now - 10 * 60_000 - 1 }, runNow: true }, now)).toMatchObject({ code: "once_in_past" });
});

// up2-1225 #8081: a room goal that stopped to ask, or was paused, has no turn a restart could cut short.
describe("a room goal waiting on the owner across a restart", () => {
  const parked = async (status: "needs-input" | "paused", timeoutMinutes?: number) => {
    const h = harness();
    const routine = h.manager.create({
      name: "Weekly plan", prompt: "Plan the week", target: "room-goal", botId: "chief-1", groupId: "room-1",
      schedule: { type: "daily", time: "23:59", weekdays: [1] }, ...(timeoutMinutes ? { timeoutMinutes } : {}),
    });
    const run = h.manager.runNow(routine.id)!;
    await h.manager.tick();
    h.manager.finishGoalRun(run.id, status, "Which day suits you?");
    return { h, run };
  };

  it.each(["needs-input", "paused"] as const)("keeps a %s goal waiting, without a failure alert, through two restarts", async (status) => {
    const { h, run } = await parked(status);
    for (let restart = 0; restart < 2; restart++) {
      const back = new RoutineManager(h.options);
      expect(back.listRuns().find((item) => item.id === run.id)).toMatchObject({ status: "waiting", goalStatus: status, attention: "Which day suits you?" });
      expect(back.listRuns().find((item) => item.id === run.id)?.finishedAt).toBeUndefined();
      expect(h.failed).toEqual([]);
      if (restart === 1) expect(await back.cancelRun(run.id)).toMatchObject({ status: "cancelled", goalStatus: "stopped" });
    }
  });

  it("does not count the time Murage was closed toward the run limit", async () => {
    const { h, run } = await parked("needs-input", 30);
    h.setNow(h.nowValue() + 8 * 60 * 60_000);
    const back = new RoutineManager(h.options);
    await back.tick();
    expect(back.listRuns().find((item) => item.id === run.id)).toMatchObject({ status: "waiting" });
    expect(h.failed).toEqual([]);
    h.setNow(h.nowValue() + 30 * 60_000);
    await back.tick();
    expect(back.listRuns().find((item) => item.id === run.id)).toMatchObject({ status: "failed", goalStatus: "limit-reached" });
  });

  it("ends when the owner answers in the room, so the next occurrence runs, also after a restart", async () => {
    const { h, run } = await parked("needs-input");
    const back = new RoutineManager(h.options), threadId = back.runById(run.id)!.threadId!;
    back.ownerAnsweredGoal("another-thread");
    expect(back.runById(run.id)?.status).toBe("waiting");
    back.ownerAnsweredGoal(threadId);
    expect(back.runById(run.id)).toMatchObject({ status: "completed", goalStatus: "completed", finishedAt: h.nowValue() });
    expect(back.runById(run.id)?.attention).toBeUndefined();
    const again = new RoutineManager(h.options);
    expect(again.runById(run.id)?.status).toBe("completed");
    const next = again.runNow(run.routineId)!;
    await again.tick();
    expect(again.runById(next.id)?.status).toBe("running");
    again.ownerAnsweredGoal(again.runById(next.id)!.threadId!); // a team at work is not ended by a message
    expect(again.runById(next.id)?.status).toBe("running");
    expect(h.failed).toEqual([]);
  });

  it("still fails a room goal whose team was working, or waiting on an approval inside a turn", async () => {
    const h = harness();
    const create = (groupId: string) => h.manager.create({ name: groupId, prompt: "Work", target: "room-goal", botId: "chief-1", groupId, schedule: { type: "daily", time: "23:59", weekdays: [1] } });
    const working = h.manager.runNow(create("room-1").id)!, approval = h.manager.runNow(create("room-2").id)!;
    await h.manager.tick();
    h.manager.cardOpened(h.manager.runById(approval.id)!.threadId!, "card-1", "Allow this?");
    const back = new RoutineManager(h.options);
    for (const id of [working.id, approval.id]) expect(back.runById(id)).toMatchObject({ status: "failed", goalStatus: "failed", error: "Murage restarted while this routine was running" });
  });
});
