// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The run index the scheduled connector dispatch reads: bounded visits on short histories, and identity across every change of the run list.
import { expect, it, vi } from "vitest";
import { RoutineManager } from "./routines.ts";
import { expectBoundedVisits, historyFixture } from "./testing/connector-schedule-history-fixture.ts";

it.each([0, 1, 100].flatMap(count => [false, true].map(scheduled => ({ count, scheduled }))))(
  "R4 B3 real dispatch visits bounded records with $count retained runs (scheduled=$scheduled)", ({ count, scheduled }) => expectBoundedVisits(count, scheduled));

it("R4 B3 indexed identity follows mutations, list order, replacement and current definition metadata", () => {
  const { manager, definition, state, run } = historyFixture();
  state.runs = [run("first", "running", "shared"), run("second", "waiting", "shared")];
  const first = state.runs[0]!, second = state.runs[1]!;
  expect(manager.routineRunForThread("shared", true)).toMatchObject({ runId: "first", updatedAt: definition.updatedAt, triggerSource: "schedule" });
  // Remove and restore the older live run: array order, rather than activation order, still wins.
  first.status = "completed";
  expect(manager.routineRunForThread("shared")?.runId).toBe("second");
  first.status = "running";
  expect(manager.routineRunForThread("shared")?.runId).toBe("first");
  first.threadId = "moved";
  expect(manager.routineRunForThread("shared")?.runId).toBe("second");
  delete first.threadId;
  expect(manager.routineRunForThread("moved")).toBeNull();
  first.threadId = "moved";
  state.routines[0]!.updatedAt++;
  expect(manager.routineRunForThread("moved", true)?.updatedAt).toBe(definition.updatedAt + 1);
  expect(manager.routineRunForThread("moved")).not.toHaveProperty("updatedAt");
  second.triggerSource = "webhook";
  expect(manager.routineRunForThread("shared", true)).toBeNull();
  second.triggerSource = "manual";
  expect(manager.routineRunForThread("shared", true)?.triggerSource).toBe("manual");
  state.runs.splice(0, 1);
  expect(manager.routineRunForThread("moved")).toBeNull();
  expect(manager.routineRunForThread("shared")?.runId).toBe("second");
  state.runs.length = 0;
  expect(manager.routineRunForThread("shared")).toBeNull();
  state.runs = [run("replacement", "running", "replacement")];
  expect(manager.routineRunForThread("replacement")?.runId).toBe("replacement");
  // A reference held across load/rollback must never rejoin the new list's index.
  first.threadId = "stale";
  expect(manager.routineRunForThread("stale")).toBeNull();
});

it("R4 B3 indexed identity follows real dispatch, completion, cancellation and restart", async () => {
  const { manager, definition, options } = historyFixture();
  manager.runNow(definition.id);
  await manager.tick();
  expect(manager.routineRunForThread("execution-thread", true)).toMatchObject({ routineId: definition.id, triggerSource: "manual" });
  manager.handleRuntimeEvent({ type: "turn.completed", threadId: "execution-thread", ok: true } as never);
  expect(manager.routineRunForThread("execution-thread")).toBeNull();
  manager.runNow(definition.id); await manager.tick();
  const live = manager.routineRunForThread("execution-thread")!;
  expect(live).not.toBeNull();
  await manager.cancelRun(live.runId);
  expect(manager.routineRunForThread("execution-thread")).toBeNull();
  manager.runNow(definition.id); await manager.tick();
  expect(manager.routineRunForThread("execution-thread")).not.toBeNull();
  const reloaded = new RoutineManager(options);
  expect(reloaded.routineRunForThread("execution-thread")).toBeNull();
});

it("R4 B3 index restores rolled back runs and rebases after history trimming", async () => {
  const { manager, definition, state, run } = historyFixture();
  manager.runNow(definition.id); await manager.tick();
  const live = manager.routineRunForThread("execution-thread")!;
  expect(live).not.toBeNull();
  const save = vi.spyOn(state.journal, "append").mockImplementationOnce(() => { throw new Error("fixture save failure"); });
  await expect(manager.cancelRun(live.runId)).rejects.toThrow("fixture save failure");
  save.mockRestore();
  expect(manager.routineRunForThread("execution-thread")?.runId).toBe(live.runId);
  manager.recoverPersistence(); // Run the production quiescent repair before the next fixture mutation.
  state.runs = [...Array.from({ length: 2100 }, (_, n) => run(`old-${n}`)), run("kept", "running", "kept")];
  state.save(); // The history cap splices the raw list, bypassing its list watch.
  expect(state.runs.length).toBeLessThan(2101);
  expect(manager.routineRunForThread("kept")?.runId).toBe("kept");
  const kept = state.runs[state.runs.length - 1]!;
  state.runs.push(run("later", "running", "kept"));
  expect(manager.routineRunForThread("kept")?.runId).toBe("kept");
  kept.status = "completed";
  expect(manager.routineRunForThread("kept")?.runId).toBe("later");
  state.runs.pop();
  expect(manager.routineRunForThread("kept")).toBeNull();
});
