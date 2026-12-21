import { describe, expect, it } from "vitest";

import type { Routine, RoutineRun } from "./routines";
import {
  atLocalTime,
  defaultOnceMoment,
  formatGmtOffset,
  packCalendarCollisions,
  projectedRoutineItems,
  scheduleAt,
  slotAt,
  snapMinutes,
  startOfDay,
  startOfWeek,
} from "./routine-calendar";

describe("routine calendar geometry", () => {
  it("snaps pointer positions to 5 minute slots", () => {
    expect(snapMinutes(2)).toBe(0);
    expect(snapMinutes(3)).toBe(5);
    expect(snapMinutes(24 * 60)).toBe(23 * 60 + 55);
    const day = new Date(2026, 7, 31).getTime();
    expect(new Date(slotAt(day, 100 + 9.1 * 64, 100, 64)).getHours()).toBe(9);
    expect(new Date(slotAt(day, 100 + 9.1 * 64, 100, 64)).getMinutes()).toBe(5);
  });

  it("starts weeks on Monday", () => {
    const sunday = new Date(2026, 7, 30, 13).getTime();
    expect(new Date(startOfWeek(sunday)).getDay()).toBe(1);
    expect(new Date(startOfWeek(sunday)).getDate()).toBe(24);
  });

  it("moves a whole recurring series by weekday and wall-clock time", () => {
    const schedule = { type: "daily" as const, time: "09:00", weekdays: [1, 3] };
    const monday = new Date(2026, 7, 31, 9).getTime();
    const tuesdayAfternoon = new Date(2026, 8, 1, 14, 30).getTime();
    expect(scheduleAt(schedule, monday, tuesdayAfternoon)).toEqual({
      type: "daily",
      time: "14:30",
      weekdays: [2, 4],
    });
  });

  it("shifts an interval series without changing its cadence", () => {
    const anchor = new Date(2026, 7, 31, 9).getTime();
    const occurrence = anchor + 15 * 60_000;
    const moved = new Date(2026, 7, 31, 10, 5).getTime();
    expect(scheduleAt({ type: "interval", everyMinutes: 15, anchorAt: anchor }, occurrence, moved)).toEqual({
      type: "interval",
      everyMinutes: 15,
      anchorAt: new Date(2026, 7, 31, 9, 50).getTime(),
    });
  });

  it("packs overlapping events into deterministic side-by-side columns", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "later", at: at + 15 * 60_000, durationMinutes: 30 },
      { id: "first", at, durationMinutes: 60 },
      { id: "same-time", at, durationMinutes: 30 },
    ]);

    expect(layouts.get("same-time")).toEqual({ column: 0, columns: 3 });
    expect(layouts.get("first")).toEqual({ column: 1, columns: 3 });
    expect(layouts.get("later")).toEqual({ column: 2, columns: 3 });
  });

  it("reuses a column for adjacent 15 minute events", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "one", at, durationMinutes: 15 },
      { id: "two", at: at + 15 * 60_000, durationMinutes: 15 },
    ]);

    expect(layouts.get("one")).toEqual({ column: 0, columns: 1 });
    expect(layouts.get("two")).toEqual({ column: 0, columns: 1 });
  });

  it("packs adjacent five minute events around their minimum visual height", () => {
    const at = new Date(2026, 7, 31, 9).getTime();
    const layouts = packCalendarCollisions([
      { id: "one", at, durationMinutes: 5 },
      { id: "two", at: at + 5 * 60_000, durationMinutes: 5 },
    ]);

    expect(layouts.get("one")).toEqual({ column: 0, columns: 2 });
    expect(layouts.get("two")).toEqual({ column: 1, columns: 2 });
  });

  it("formats whole-hour and fractional GMT offsets", () => {
    expect(formatGmtOffset(0)).toBe("GMT+0");
    expect(formatGmtOffset(330)).toBe("GMT+5:30");
    expect(formatGmtOffset(-480)).toBe("GMT-8");
  });
});

describe("routine calendar projection", () => {
  it("projects future recurring entries but does not duplicate run receipts", () => {
    const monday = startOfDay(new Date(2026, 7, 31, 12).getTime());
    const routine: Routine = {
      id: "r1",
      name: "Brief",
      prompt: "Summarize",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 2] },
      durationMinutes: 30,
      nextRunAt: atLocalTime(monday, "09:00"),
      createdAt: monday - 100,
      updatedAt: monday - 100,
    };
    const receiptAt = atLocalTime(monday, "09:00");
    const items = projectedRoutineItems(
      [routine],
      [{
        id: "run1",
        routineId: routine.id,
        routineName: routine.name,
        target: "bot",
        botId: routine.botId,
        runOn: "ember",
        scheduledFor: receiptAt,
        status: "completed",
        manual: false,
        createdAt: receiptAt,
      }],
      monday,
      monday + 3 * 86_400_000,
    );
    expect(items).toHaveLength(2);
    expect(items.map((item) => new Date(item.at).getDay())).toEqual([1, 2]);
    expect(items[0]?.run?.id).toBe("run1");
  });

  it("shows one next interval occurrence instead of filling the calendar", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const receiptAt = from;
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      enabled: true,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: from + 5 * 60_000,
      createdAt: from,
      updatedAt: from,
    };
    const items = projectedRoutineItems(
      [routine],
      [{
        id: "interval-run",
        routineId: routine.id,
        routineName: routine.name,
        target: "bot",
        botId: routine.botId,
        runOn: "ember",
        scheduledFor: receiptAt,
        status: "completed",
        manual: false,
        createdAt: receiptAt,
      }],
      from,
      from + 60 * 60_000,
    );

    expect(items).toHaveLength(2);
    expect(items[0]?.run?.id).toBe("interval-run");
    expect(items[1]?.at).toBe(from + 5 * 60_000);
    expect(items[1]?.run).toBeNull();
  });

  it("does not resurrect an interval occurrence the scheduler skipped", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      enabled: true,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: from + 15 * 60_000,
      createdAt: from,
      updatedAt: from,
    };

    const items = projectedRoutineItems([routine], [], from, from + 60 * 60_000);

    expect(items.map((item) => item.at)).toEqual([from + 15 * 60_000]);
  });

  it("caps dense interval receipts so a week view stays responsive", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const routine: Routine = {
      id: "interval-routine",
      name: "Pulse",
      prompt: "Check status",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      enabled: false,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: from },
      durationMinutes: 30,
      nextRunAt: null,
      createdAt: from,
      updatedAt: from,
    };
    const runs: RoutineRun[] = Array.from({ length: 100 }, (_, index) => ({
      id: `run-${index}`,
      routineId: routine.id,
      routineName: routine.name,
      target: "bot",
      botId: routine.botId,
      runOn: "ember",
      scheduledFor: from + index * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems([routine], runs, from, from + 24 * 60 * 60_000);

    expect(items).toHaveLength(12);
    expect(items.at(-1)?.at).toBe(from + 99 * 5 * 60_000);
  });

  it("keeps queued, running, and waiting receipts outside the terminal history cap", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const terminalRuns: RoutineRun[] = Array.from({ length: 20 }, (_, index) => ({
      id: `completed-run-${index}`,
      routineId: "interval-routine",
      routineName: "Pulse",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      scheduledFor: from + (index + 3) * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + (index + 3) * 5 * 60_000,
    }));
    const activeRuns: RoutineRun[] = (["queued", "running", "waiting"] as const).map((status, index) => ({
      id: `${status}-run`,
      routineId: "interval-routine",
      routineName: "Pulse",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      scheduledFor: from + index * 5 * 60_000,
      status,
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems(
      [],
      [...activeRuns, ...terminalRuns],
      from,
      from + 24 * 60 * 60_000,
    );

    expect(items.filter((item) => item.run?.status === "completed")).toHaveLength(12);
    expect(items.filter((item) => item.run?.status === "queued")).toHaveLength(1);
    expect(items.filter((item) => item.run?.status === "running")).toHaveLength(1);
    expect(items.filter((item) => item.run?.status === "waiting")).toHaveLength(1);
  });

  it("keeps dense history bounded after its routine is deleted", () => {
    const from = new Date(2026, 7, 31, 9).getTime();
    const runs: RoutineRun[] = Array.from({ length: 100 }, (_, index) => ({
      id: `orphaned-run-${index}`,
      routineId: "deleted-interval-routine",
      routineName: "Deleted pulse",
      target: "bot",
      botId: "b1",
      runOn: "ember",
      scheduledFor: from + index * 5 * 60_000,
      status: "completed",
      manual: false,
      createdAt: from + index * 5 * 60_000,
    }));

    const items = projectedRoutineItems([], runs, from, from + 24 * 60 * 60_000);

    expect(items).toHaveLength(12);
    expect(items.at(-1)?.at).toBe(from + 99 * 5 * 60_000);
  });
});

// The event dialog showed two unlabelled times under the title, for example
// "Saturday, September 19 · 7:13 AM" over "Saturday, September 19, 8:00 AM":
// a run at 7:13 and the schedule's 8:00, with nothing saying which was which.
describe("eventTimeCaption", () => {
  it("names a run as a run and the schedule as the schedule", async () => {
    const { eventTimeCaption } = await import("./routine-calendar");
    const once = { type: "once" as const, at: 8 * 3_600_000 };
    expect(eventTimeCaption({ ran: true, at: 7 * 3_600_000, when: "Saturday, September 19 · 7:13 AM", schedule: once, scheduleText: "Saturday, September 19, 8:00 AM" }))
      .toEqual({ occurrence: "Ran Saturday, September 19 · 7:13 AM", schedule: "Scheduled for Saturday, September 19, 8:00 AM" });
    expect(eventTimeCaption({ ran: false, at: 1, when: "Monday · 9:00 AM", schedule: { type: "weekly" as const }, scheduleText: "Every weekday at 9:00 AM" }))
      .toEqual({ occurrence: "Monday · 9:00 AM", schedule: "Repeats: Every weekday at 9:00 AM" });
  });

  it("says a one-off time once, not twice", async () => {
    const { eventTimeCaption } = await import("./routine-calendar");
    const at = 8 * 3_600_000;
    expect(eventTimeCaption({ ran: false, at, when: "Saturday, September 19 · 8:00 AM", schedule: { type: "once" as const, at }, scheduleText: "Saturday, September 19, 8:00 AM" }))
      .toEqual({ occurrence: "Saturday, September 19 · 8:00 AM", schedule: null });
    expect(eventTimeCaption({ ran: false, at, when: "x", schedule: null, scheduleText: null })).toEqual({ occurrence: "x", schedule: null });
  });
});

describe("defaultOnceMoment", () => {
  it("is the next 5-minute mark at least 2 minutes ahead, never the current instant", () => {
    const base = new Date(2026, 10, 26, 15, 0, 0, 0).getTime();
    const minute = 60_000;
    expect(defaultOnceMoment(base)).toBe(base + 5 * minute);
    expect(defaultOnceMoment(base + 2 * minute + 500)).toBe(base + 5 * minute);
    expect(defaultOnceMoment(base + 3 * minute)).toBe(base + 5 * minute);
    expect(defaultOnceMoment(base + 3 * minute + 1)).toBe(base + 10 * minute);
    for (let offset = 0; offset < 24 * 60 * 60_000; offset += 37_000) {
      const at = defaultOnceMoment(base + offset);
      expect(at - (base + offset)).toBeGreaterThanOrEqual(2 * minute);
      expect(at - (base + offset)).toBeLessThanOrEqual(7 * minute);
      expect(new Date(at).getMinutes() % 5).toBe(0);
      expect(new Date(at).getSeconds()).toBe(0);
    }
  });
});

// SP12: the server fires a daily routine on the owner's clock (their chosen zone); the grid runs on the computer's.
// The computer here is in London, the owner chose New York (or Auckland): the marker sits at the real run time and a
// drag saves the owner's time.
describe("SP12 the calendar places and moves daily routines on the owner's clock", () => {
  const DAY = 86_400_000;
  const routine = (weekdays: number[]): Routine => ({
    id: "r-zone", name: "Morning brief", prompt: "Summarize", target: "bot", botId: "b1", runOn: "ember", enabled: true,
    schedule: { type: "daily", time: "09:00", weekdays }, durationMinutes: 30, nextRunAt: null, createdAt: Date.parse("2026-12-01T00:00:00Z"), updatedAt: Date.parse("2026-12-01T00:00:00Z"),
  } as Routine);
  const inLondon = (body: () => void) => {
    const before = process.env.TZ;
    process.env.TZ = "Europe/London";
    try { body(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  };

  it.each([
    ["America/New_York", [1], "2026-12-14", "2026-12-14T14:00:00.000Z"],
    ["Pacific/Auckland", [1], "2026-12-13", "2026-12-13T20:00:00.000Z"],
  ])("SP12 owner in %s: a 09:00 marker sits at the real run time", (zone, weekdays, gridDay, runAt) => inLondon(() => {
    const from = startOfDay(Date.parse(`${gridDay}T12:00:00Z`));
    const items = projectedRoutineItems([routine(weekdays)], [], from, from + DAY, zone);
    expect(items.map((item) => new Date(item.at).toISOString())).toEqual([runAt]);
  }));

  // 02:30 never shows in New York on 8 March 2026 (clocks go forward); the server, running in that zone, fires at 03:30 EDT.
  it("SP12 owner in New York: a 02:30 marker on the spring-forward night sits where the server fires it", () => inLondon(() => {
    const from = startOfDay(Date.parse("2026-03-08T12:00:00Z"));
    const items = projectedRoutineItems([{ ...routine([0]), createdAt: Date.parse("2026-03-01T00:00:00Z"), schedule: { type: "daily", time: "02:30", weekdays: [0] } } as Routine], [], from, from + DAY, "America/New_York");
    const before = process.env.TZ; process.env.TZ = "America/New_York";
    const serverFires = new Date(2026, 2, 8, 2, 30).getTime();
    process.env.TZ = before;
    expect(serverFires).toBe(Date.parse("2026-03-08T07:30:00Z"));
    expect(items.map((item) => new Date(item.at).toISOString())).toEqual([new Date(serverFires).toISOString()]);
  }));

  it("SP12 owner in New York: dragging the marker saves the owner's time and weekday", () => inLondon(() => {
    const occurrence = Date.parse("2026-12-14T14:00:00Z"), dropped = Date.parse("2026-12-15T15:30:00Z");
    expect(scheduleAt({ type: "daily", time: "09:00", weekdays: [1] }, occurrence, dropped, "America/New_York")).toEqual({ type: "daily", time: "10:30", weekdays: [2] });
  }));
});
