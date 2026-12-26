// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where Today's cards go (1.0.27, "masonry, it flows"): runs of one reading order whose columns end most evenly.
import { describe, expect, it } from "vitest";
import { columnCount, evenest, firstGuess, planKey, plans, unevenness } from "./board";

const GAP = 16;
const DAY = ["needs", "working", "day", "done"];

describe("the board", () => {
  it("every arrangement reads needs, working, day, done; the rest closes a column; no column is empty and no card is lost", () => {
    const ids = [...DAY, "cost", "team"];
    for (const columns of [1, 2, 3]) for (const plan of plans(ids, columns)) {
      expect(plan).toHaveLength(columns);
      expect(plan.every((column) => column.length > 0)).toBe(true);
      expect([...plan.flat()].sort()).toEqual([0, 1, 2, 3, 4, 5]);
      if (columns > 1) expect(plan[0]![0], "the page opens with what comes first").toBe(0);
      expect(plan.flat().map((i) => ids[i]).filter((id) => DAY.includes(id!))).toEqual(DAY);
      for (const column of plan) expect([...column], "the rest is last in its column").toEqual([...column].sort((a, b) => a - b));
    }
    expect(new Set(plans(ids, 3).map(planKey)).size).toBe(plans(ids, 3).length);
  });

  it("chooses the arrangement whose columns end most evenly", () => {
    const ids = [...DAY, "team"];
    // the team goes under the column that has the room, beside a long day
    expect(evenest(ids, [270, 440, 420, 360, 270], 2, GAP)).toEqual([[0, 1, 4], [2, 3]]);
    expect(evenest(ids, [500, 440, 300, 360, 270], 2, GAP)).toEqual([[0, 1], [2, 3, 4]]);
    const heights = [300, 440, 420, 360, 270], best = unevenness(heights, evenest(ids, heights, 3, GAP), GAP);
    for (const plan of plans(ids, 3)) expect(best).toBeLessThanOrEqual(unevenness(heights, plan, GAP));
  });

  it("a card that drew nothing takes no gap", () => {
    expect(unevenness([100, 0, 100], [[0, 1], [2]], GAP)).toBe(0);
    expect(unevenness([100, 100, 216], [[0, 1], [2]], GAP)).toBe(0);
  });

  it("before anything is measured: what needs the owner, the day, the team", () => {
    const ids = [...DAY, "team"];
    expect(firstGuess(ids, 3)).toEqual([[0, 1], [2, 3], [4]]);
    expect(firstGuess(ids, 2)).toEqual([[0, 1], [2, 3, 4]]);
    expect(firstGuess(["day", "team"], 2)).toEqual([[0], [1]]);
    expect(firstGuess(["needs", "team"], 1)).toEqual([[0, 1]]);
  });

  it("the page's room decides the columns, and a quiet page never spreads over three", () => {
    expect([390, 719, 720, 1319, 1320, 2200].map((width) => columnCount(width, 5, true))).toEqual([1, 1, 2, 2, 3, 3]);
    expect(columnCount(2200, 3, false)).toBe(2);
    expect(columnCount(2200, 1, false)).toBe(1);
  });
});
