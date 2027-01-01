// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-c28start: the owner's "Run it now" (a one-time moment that just passed, POST /api/routines with runNow) starts on the
// next scheduler tick. It used to wait for the routine's own place in the 60 s dispatch spread (dispatchStaggerMs, F19), up to
// a minute more, which is what left c28 S4 waiting past its 60 s poll. Real path: a booted server, the create route
// (index.ts routineOnceInPastRefusal -> runNowAt), the real RoutineManager tick, read back through GET /api/routines.
// Owners: this witness and the run-now exemption = q1026-c28start; the spread itself = routines (F19).
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { RoutineManager } from "./routines.ts";

let fixture: VerificationServer, desktop: Record<string, string>;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("Run it now on a one-time moment that just passed starts on the next tick, not at the routine's place in the minute spread", async () => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === "verification");
  // Fixture choice only: routine ids are random, so keep making run-now routines (each on its own bot) until one sits at
  // least 40 s into the 60 s spread; before the fix that run could not start for 40 s, well past one 10 s tick.
  let routine: any;
  for (let attempt = 0; attempt < 24 && !routine; attempt++) {
    const bot = (await api("POST", "/api/bots", { name: "Run now " + attempt, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot;
    const made = await api("POST", "/api/routines", { botId: bot.id, name: "Run now " + attempt, prompt: "Say hello", schedule: { type: "once", at: Date.now() - 1000 }, runNow: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    if (RoutineManager.staggerOffset(made.body.routine.id, 60_000) >= 40_000) routine = made.body.routine;
  }
  expect(routine, "no run-now routine landed 40 s or more into the spread").toBeTruthy();
  const run = async () => ((await api("GET", "/api/routines")).body.runs as any[]).find(r => r.routineId === routine.id);
  await expect.poll(async () => (await run())?.triggerSource, { timeout: 15_000 }).toBe("schedule");
  // The owner asked for now: the run leaves the queue within one tick (10 s) and slack, never at its spread offset.
  await expect.poll(async () => (await run())?.status, { timeout: 20_000 }).not.toBe("queued");
  const started = await run();
  expect(started.startedAt - routine.createdAt).toBeLessThan(RoutineManager.staggerOffset(routine.id, 60_000));
  // Its recorded slot is the moment the owner asked for, so its lateness (startedAt - slotAt) is never negative.
  expect(started.slotAt).toBe(started.scheduledFor);
}, 240_000);

// Select deep slots in the former minute window, then verify the exact new slots.
// Only the owner's Run now skips the spread. A once routine set a few minutes ahead, and one whose moment had already passed
// when it was made switched off and is switched on later, keep their own place in the spread (q1026-c28start M1, M2).
it("a one-time moment ahead, and one that passed before it was made and is switched on later, keep their place in the spread", async () => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === "verification");
  async function deepInSpread(name: string, schedule: () => { type: "once"; at: number }, enabled: boolean) {
    for (let attempt = 0; attempt < 24; attempt++) {
      const bot = (await api("POST", "/api/bots", { name: name + attempt, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot;
      const made = await api("POST", "/api/routines", { botId: bot.id, name: name + attempt, prompt: "Say hello", schedule: schedule(), enabled });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      if (RoutineManager.staggerOffset(made.body.routine.id, 60_000) >= 40_000) return made.body.routine;
      expect((await api("DELETE", "/api/routines/" + made.body.routine.id)).status).toBe(200);
    }
    throw new Error("no routine landed 40 s or more into the spread");
  }
  const ahead = await deepInSpread("Ahead ", () => ({ type: "once", at: Date.now() + 3_000 }), true);
  const late = await deepInSpread("Enabled later ", () => ({ type: "once", at: Date.now() - 5_000 }), false);
  expect((await api("PATCH", "/api/routines/" + late.id, { enabled: true })).status).toBe(200);
  const started = async (id: string) => {
    let run: any;
    await expect.poll(async () => (run = ((await api("GET", "/api/routines")).body.runs as any[]).find(r => r.routineId === id))?.startedAt, { timeout: 90_000, interval: 1_000 }).toBeTypeOf("number");
    return run;
  };
  const [aheadRun, lateRun] = await Promise.all([started(ahead.id), started(late.id)]);
  expect(aheadRun.startedAt - ahead.schedule.at).toBeLessThan(15_000);
  expect(aheadRun.slotAt).toBe(ahead.schedule.at + RoutineManager.staggerOffset(ahead.id, 1_000));
  expect(aheadRun.startedAt).toBeGreaterThanOrEqual(aheadRun.slotAt);
  expect(lateRun.slotAt).toBe(late.schedule.at + RoutineManager.staggerOffset(late.id, 1_000));
  expect(lateRun.startedAt).toBeGreaterThanOrEqual(lateRun.slotAt);
}, 240_000);
