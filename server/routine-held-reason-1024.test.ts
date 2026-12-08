// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A due routine run held past the aging bound (120 s) names what holds it, once, in the log (1.0.24, Sean's live log:
// a routine "waited 20817 s" with nothing saying what held it). One row per hold site in RoutineManager.tick that can
// hold a run that long (SITES.md, q1024-ownerfirst-r3): an earlier run of the same routine, its bot busy in a room
// turn, its room busy, the automatic-run cap. The same-conversation site is witnessed on a booted server
// (routine-owner-elsewhere-1024-api.test.ts row E). Each row drives the real scheduler tick on a fake clock; only the
// manager's inputs (bot, room, cap) are set, never the logging under test.
//
// Owners: this file and the hold log (routines.ts tick noteHeld) = q1024-ownerfirst; the room locks it names stay
// with the room (MAIN-RULING 2026-11-28T21:15:33Z, q1025-roomspeakers).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) removeTempDirSync(dir); });

const TOP = new Date(2026, 9, 10, 9, 0, 0).getTime();
const AGING_MS = 120_000;

function manager(extra: Partial<RoutineManagerOptions>) {
  let now = TOP;
  const dir = mkdtempSync(join(tmpdir(), "murage-held-reason-")); dirs.push(dir);
  const routines = new RoutineManager({
    file: join(dir, "routines.json"),
    now: () => now,
    botState: () => "ready",
    createTask: () => ({ threadId: `thread-${Math.random()}` }),
    startTurn: async () => {},
    automaticAgingMs: AGING_MS,
    ...extra,
  });
  return { routines, at: async (ms: number) => { now = TOP + ms; await routines.tick(); } };
}

type Row = { site: string; reason: string; setup: (extra?: Partial<RoutineManagerOptions>) => Promise<{ at: (ms: number) => Promise<void>; dueAt: number; heldRoutineId: string; routines: RoutineManager }> };
const ROWS: Row[] = [
  { site: "(d) an earlier run of the same routine is still running", reason: "an earlier run of this routine is still working", setup: async () => {
    const h = manager({});
    const routine = h.routines.create({ name: "Every five minutes", prompt: "check", botId: "bot-1", target: "bot", runOn: "ember", enabled: true,
      overlap: "queue", schedule: { type: "interval", everyMinutes: 5, anchorAt: TOP } });
    await h.at(300_000); // the first occurrence (an interval's first time is one interval after its anchor): the run starts and never finishes here
    return { at: h.at, dueAt: 600_000, heldRoutineId: routine.id, routines: h.routines };
  } },
  { site: "(c) its bot is speaking in a room turn", reason: "its bot is busy (a room turn, or a backup restart)", setup: async () => {
    const h = manager({ botState: () => "busy" });
    const routine = h.routines.create({ name: "Bot busy", prompt: "check", botId: "bot-1", target: "bot", runOn: "ember", enabled: true, schedule: { type: "once", at: TOP } });
    return { at: h.at, dueAt: 0, heldRoutineId: routine.id, routines: h.routines };
  } },
  { site: "(b) its room is working", reason: "its room is busy with another turn", setup: async () => {
    const h = manager({ goalState: () => "busy", projectRoutine: () => ({ threadId: "project-chat" }) });
    const routine = h.routines.create({ name: "Room busy", prompt: "check", target: "room-goal", botId: "chief-1", groupId: "room-1", enabled: true, schedule: { type: "once", at: TOP } });
    return { at: h.at, dueAt: 0, heldRoutineId: routine.id, routines: h.routines };
  } },
  { site: "(e) the automatic-run cap is full, aged runs included", reason: "the automatic-run cap is full", setup: async () => {
    const h = manager({ maxConcurrentAutomaticRuns: 1 });
    const make = (name: string, at: number) => h.routines.create({ name, prompt: "check", botId: `bot-${name}`, target: "bot", runOn: "ember", enabled: true, schedule: { type: "once", at } });
    make("a", TOP); make("b", TOP);
    await h.at(0);
    await h.at(AGING_MS); // b aged: past the cap, two run (twice the cap) and never finish here
    const held = make("c", TOP + AGING_MS + 1_000);
    return { at: h.at, dueAt: AGING_MS + 1_000, heldRoutineId: held.id, routines: h.routines };
  } },
];

describe("a run held past the aging bound names its holder once", () => {
  for (const row of ROWS) {
    it(row.site, async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const h = await row.setup();
      const named = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("[routines] run ") && line.includes(`of routine ${h.heldRoutineId} has waited`));
      await h.at(h.dueAt);
      await h.at(h.dueAt + AGING_MS - 1_000);
      expect(named(), "named before the aging bound").toEqual([]);
      await h.at(h.dueAt + AGING_MS + 1_000);
      await h.at(h.dueAt + AGING_MS + 11_000);
      await h.at(h.dueAt + AGING_MS + 21_000);
      expect(named().map(line => line.replace(/has waited \d+ s/, "has waited N s")), `the holder, named once. runs: ${JSON.stringify(h.routines.listRuns().map(run => [run.routineId === h.heldRoutineId, run.status, run.error ?? run.attention ?? ""]))}`).toEqual([
        expect.stringMatching(new RegExp(`has waited N s past its due time: ${row.reason.replace(/[()]/g, "\\$&")}$`)),
      ]);
      expect(Number(/has waited (\d+) s/.exec(named()[0]!)![1])).toBeGreaterThanOrEqual(AGING_MS / 1000);
    });
  }
});
