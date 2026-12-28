import { describe, expect, it } from "vitest";

import { monthCountingStart, monthUsageRows, usageCsv, botUsage, freshTokens, cachedInput, formatTaskTokens, formatTokens, formatUsd, sumUsage, usageChip } from "./usage";
import { costCaption, isMidTurn, usageDetail, usageReport } from "./usage-report";

describe("usage formatting", () => {
  it("formats token counts compactly", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(120_000)).toBe("120k");
    expect(formatTokens(2_300_000)).toBe("2.3M");
  });

  it("formats task-picker token counts without showing unused tasks", () => {
    expect(formatTaskTokens(0)).toBeNull();
    expect(formatTaskTokens(Number.NaN)).toBeNull();
    expect(formatTaskTokens(1)).toBe("1 token");
    expect(formatTaskTokens(842)).toBe("842 tokens");
    expect(formatTaskTokens(1000)).toBe("1k");
    expect(formatTaskTokens(12_350)).toBe("12.4k");
    expect(formatTaskTokens(999_949)).toBe("999.9k");
    expect(formatTaskTokens(999_950)).toBe("1M");
    expect(formatTaskTokens(123_456_789)).toBe("123.5M");
  });

  it("keeps small dollar amounts visible", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.004)).toBe("$0.004");
    expect(formatUsd(0.31)).toBe("$0.31");
  });

  it("does not throw on missing usage fields from older bots.json", () => {
    expect(formatUsd(undefined as unknown as number)).toBe("");
    expect(formatTokens(undefined as unknown as number)).toBe("0");
    expect(
      usageChip({ input: 100, output: 20, turns: 1 } as { input: number; output: number; costUsd: null; turns: number }),
    ).toBe("120 tok");
  });

  it("treats NaN and Infinity cost as missing", () => {
    expect(formatUsd(Number.NaN)).toBe("");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(usageChip({ input: 100, output: 20, costUsd: Number.NaN, turns: 1 })).toBe("120 tok");
    expect(usageChip({ input: 100, output: 20, costUsd: Number.POSITIVE_INFINITY, turns: 1 })).toBe("120 tok");
    expect(
      sumUsage([
        { input: 1, output: 1, costUsd: Number.NaN, turns: 1 },
        { input: 2, output: 2, costUsd: 0.01, turns: 1 },
      ]),
    ).toEqual({ input: 3, output: 3, costUsd: 0.01, turns: 2 });
  });

  it("carries the cached share through sums and names it in the breakdown", () => {
    // A record with input but no cache count leaves the summed split unknown:
    // a missing count is not zero (upstream #1673)
    expect(sumUsage([{ input: 100, output: 10, costUsd: null, turns: 1 }, { input: 200, output: 20, cachedInput: 150, costUsd: null, turns: 1 }]))
      .toEqual({ input: 300, output: 30, costUsd: null, turns: 2 });
    // an explicit zero is a real count and survives the sum
    expect(sumUsage([{ input: 100, output: 8, cachedInput: 0, costUsd: null, turns: 1 }, { input: 100, output: 8, cachedInput: 50, costUsd: null, turns: 1 }]).cachedInput).toBe(50);
    expect(sumUsage([{ input: 100, output: 8, cachedInput: 0, costUsd: null, turns: 1 }, { input: 0, output: 8, costUsd: null, turns: 1 }]).cachedInput).toBe(0);
    expect(sumUsage([{ input: 100, output: 8, cachedInput: 0, costUsd: null, turns: 1 }, { input: 100, output: 8, cachedInput: Number.NaN, costUsd: null, turns: 1 }]).cachedInput).toBeUndefined();
    expect(sumUsage([{ input: 100, output: 10, costUsd: null, turns: 1 }])).toEqual({ input: 100, output: 10, costUsd: null, turns: 1 });
    // the headline stays the whole figure; the split is what explains it
    expect(usageDetail({ input: 88_200, output: 1_200, cachedInput: 79_000, costUsd: null, turns: 5 })).toBe("88.2k in (79k cached) · 1.2k out");
    expect(usageDetail({ input: 900, output: 50, costUsd: null, turns: 1 })).toBe("900 in · 50 out");
    expect(usageDetail({ input: 900, output: 50, cachedInput: 0, costUsd: null, turns: 1 })).toBe("900 in (0 cached) · 50 out");
    // a cached figure can never exceed the input it is part of, or go negative
    expect(cachedInput({ input: 100, output: 0, cachedInput: 250, costUsd: null, turns: 1 })).toBe(100);
    expect(cachedInput({ input: 100, output: 0, cachedInput: -3, costUsd: null, turns: 1 })).toBe(0);
    expect(cachedInput({ input: 100, output: 0, cachedInput: Number.NaN, costUsd: null, turns: 1 })).toBe(0);
  });

  it("builds the chip: tokens always, cost only when metered, nothing when unused", () => {
    expect(usageChip({ input: 0, output: 0, costUsd: null, turns: 0 }, "metered")).toBe("");
    expect(usageChip({ input: 10_000, output: 2_400, costUsd: null, turns: 3 }, "metered")).toBe("12.4k tok");
    expect(usageChip({ input: 10_000, output: 2_400, costUsd: 0.06, turns: 3 }, "metered")).toBe("12.4k tok · $0.06");
    // Cost is withheld on a subscription — see the dedicated describe below.
    expect(usageChip({ input: 10_000, output: 2_400, costUsd: 0.06, turns: 3 }, "subscription")).toBe("12.4k tok");
  });

  it("sums across tasks and leaves cost null until one reports it", () => {
    expect(sumUsage([{ input: 1, output: 1, costUsd: null, turns: 1 }, undefined, { input: 2, output: 2, costUsd: null, turns: 1 }])).toEqual({
      input: 3,
      output: 3,
      costUsd: null,
      turns: 2,
    });
    expect(
      botUsage({
        tasks: [
          { threadId: "a", title: "", createdAt: 0, usage: { input: 5, output: 5, costUsd: 0.01, turns: 1 } },
          { threadId: "b", title: "", createdAt: 0 },
          { threadId: "c", title: "", createdAt: 0, usage: { input: 5, output: 5, costUsd: null, turns: 2 } },
        ],
      }),
    ).toEqual({ input: 10, output: 10, costUsd: 0.01, turns: 3 });
  });

  it("captions cost by billing", () => {
    expect(costCaption("subscription")).toMatch(/not billed/);
    expect(costCaption("metered")).toMatch(/API key/);
    expect(costCaption(undefined)).toMatch(/reported/);
  });
});

// A conversation's `input` counts the whole thread once per turn, so the raw
// total climbs into the millions while the person has typed a few paragraphs.
// Reported as a runaway meter it frightens people; on a subscription, so does
// a dollar figure nobody is being charged.
describe("the chip reports what was actually consumed", () => {
  const heavy = { input: 1_000_000, output: 20_000, cachedInput: 960_000, costUsd: 6.71, turns: 30 };

  it("leaves context re-read out of the headline", () => {
    // 1M in, but 960k of it is the model re-reading its own notes.
    expect(freshTokens(heavy)).toBe(60_000);
    expect(usageChip(heavy, "metered")).toContain("60k tok");
    expect(usageChip(heavy, "metered")).not.toContain("1.0M");
  });

  it("shows money only where money is owed", () => {
    expect(usageChip(heavy, "metered")).toBe("60k tok · $6.71");
    // Same tokens, same equivalent cost, nothing billed.
    expect(usageChip(heavy, "subscription")).toBe("60k tok");
    // Unknown billing is not a licence to imply a charge.
    expect(usageChip(heavy, undefined)).toBe("60k tok");
  });

  it("still says nothing at all for a task that has not run", () => {
    expect(usageChip({ input: 0, output: 0, costUsd: null, turns: 0 }, "metered")).toBe("");
  });

  it("is unchanged when nothing was cached", () => {
    const plain = { input: 100, output: 20, costUsd: null, turns: 1 };
    expect(freshTokens(plain)).toBe(120);
    expect(usageChip(plain, "subscription")).toBe("120 tok");
  });
});

// THE REPORT MUST NOT SHRINK, AND MUST NOT LIE ABOUT WHEN IT WAS TAKEN.
//
// Both of these were live. On a Claude bot the chip's detail was five lines;
// on an engine that reports neither a cache nor a cost the same detail was
// "4 turns / 313k in · 1.3k out" and nothing said why three lines had gone.
// And `usage` is banked once per SETTLED turn, so a bot mid-turn showed the
// previous turn's figures with nothing marking them as previous.
describe("the usage report says what is missing instead of rendering less", () => {
  const ids = (lines: ReturnType<typeof usageReport>) => lines.map((line) => line.id);
  const cached = { input: 313_000, output: 1_300, cachedInput: 300_000, costUsd: 0.42, turns: 4 };
  const bare = { input: 313_000, output: 1_300, costUsd: null, turns: 4 };

  it("keeps every carefully worded line when the engine reports a cache and a cost", () => {
    expect(ids(usageReport(cached, { billing: "metered" }))).toEqual([
      "turns",
      "breakdown",
      "fresh",
      "cache-note",
      "cost",
    ]);
    const text = usageReport(cached, { billing: "metered" }).map((line) => line.text);
    expect(text[0]).toBe("4 turns");
    expect(text[1]).toBe("313k in (300k cached) · 1.3k out");
    expect(text[2]).toBe("14.3k tok new: the figure on the chip");
    expect(text[3]).toBe("cached = context re-read each turn, not new text");
    expect(text[4]).toBe("$0.42 billed to your API key");
  });

  it("names the absence of a cache rather than dropping two lines", () => {
    const lines = usageReport(bare);
    expect(ids(lines)).toContain("no-cache");
    expect(ids(lines)).not.toContain("fresh");
    // The point of the line: it explains the silence.
    expect(lines.find((line) => line.id === "no-cache")?.text).toMatch(/no cached input reported/);
  });

  it("does not call a reported zero cache a missing one", () => {
    const lines = usageReport({ ...bare, cachedInput: 0 });
    expect(ids(lines)).not.toContain("no-cache");
    expect(ids(lines)).toContain("fresh");
  });

  it("names the absence of a cost rather than dropping a line", () => {
    const lines = usageReport(bare);
    expect(ids(lines)).toContain("no-cost");
    expect(lines.find((line) => line.id === "no-cost")?.text).toMatch(/no cost reported/);
  });

  it("never shrinks below the four lines a two-line stub used to be", () => {
    // The measured stub was two lines. Whatever the engine withholds, the
    // report still accounts for turns, the arithmetic, the cache and the cost.
    expect(usageReport(bare).length).toBe(4);
    expect(usageReport({ input: 0, output: 0, costUsd: null, turns: 0 }).length).toBe(4);
  });

  it("says the figures are the last settled turn's while a turn is running", () => {
    const busy = usageReport(cached, { billing: "metered", busy: true });
    expect(busy[0].id).toBe("stale");
    expect(busy[0].text).toMatch(/last settled turn/);
    // Same report otherwise — the caveat is added, nothing is taken away.
    expect(ids(busy).slice(1)).toEqual(ids(usageReport(cached, { billing: "metered" })));
  });

  it("takes the same caveat from activity when busy has not been set yet", () => {
    expect(isMidTurn({ activity: "working" })).toBe(true);
    expect(isMidTurn({ busy: true })).toBe(true);
    expect(isMidTurn({ activity: "waiting-on-you" })).toBe(false);
    expect(isMidTurn({})).toBe(false);
    expect(usageReport(cached, { activity: "working" })[0].id).toBe("stale");
  });

  it("adds no caveat to a settled bot", () => {
    expect(usageReport(cached, { billing: "metered", busy: false, activity: "idle" })[0].id).toBe("turns");
  });
});

describe("this month by bot", () => {
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime();
  const bots: Array<{ id: string; name: string; usageMonths?: Record<string, { replies: number; input: number; output: number; cachedInput?: number; since: number }> }> = [
    { id: "a", name: "Ada", usageMonths: { "2026-10": { replies: 3, input: 1000, output: 100, cachedInput: 600, since: day(2026, 10, 1) }, "2026-09": { replies: 9, input: 9, output: 9, since: day(2026, 9, 1) } } },
    { id: "b", name: "Bo, the \"second\"", usageMonths: { "2026-10": { replies: 5, input: 5000, output: 500, since: day(2026, 10, 14) } } },
    { id: "c", name: "Cy" },
  ];

  it("lists the bots that used anything this month, busiest first, with fresh tokens", () => {
    const rows = monthUsageRows(bots, day(2026, 10, 20));
    expect(rows.map((r) => [r.bot.id, r.replies, r.tokens])).toEqual([["b", 5, 5500], ["a", 3, 500]]);
  });

  it("rolls over: the next month starts empty and last month's bucket is not shown", () => {
    expect(monthUsageRows(bots, day(2026, 11, 2))).toEqual([]);
    expect(monthUsageRows(bots, day(2026, 9, 10)).map((r) => r.bot.id)).toEqual(["a"]);
  });

  it("says when counting began mid-month, and stays quiet when it began on the 1st", () => {
    const rows = monthUsageRows(bots, day(2026, 10, 20));
    expect(monthCountingStart(rows)).toBeNull();
    expect(monthCountingStart(monthUsageRows([bots[1]!], day(2026, 10, 20)))).toBe(day(2026, 10, 14));
    expect(monthCountingStart([])).toBeNull();
  });

  it("exports the same rows the table shows", () => {
    const rows = monthUsageRows(bots, day(2026, 10, 20));
    expect(usageCsv(rows.map((r) => ({ name: r.bot.name, replies: r.replies, tokens: r.tokens })))).toBe('Bot,Replies,Tokens\n"Bo, the ""second""",5,5500\nAda,3,500\n');
  });
});

it("W7 counts only fresh input and output on the usage chip over three turns", () => {
  const cachedInput = 60_000;
  const cacheCreation = 20_000;
  const turn = { input: 20_000 + cachedInput + cacheCreation, cachedInput, output: 1_000, costUsd: null, turns: 1 };
  const task = sumUsage([turn, turn, turn]);
  expect(freshTokens(task)).toBe(123_000);
  expect(usageChip(task)).toBe("123k tok");
});

describe("botUsage cache coverage", () => {
  const base = { input: 10_100, output: 5, costUsd: null, turns: 2 };
  it("keeps the cached share when the server counted every request", () => {
    const u = botUsage({ tasks: [], usageTotal: { ...base, cachedInput: 80, usageAccounting: { version: 1, inputComplete: true, cacheComplete: true } } });
    expect(u.cachedInput).toBe(80);
  });
  it("reads a partial cache count as unknown, so the rest of the input is not called new", () => {
    const u = botUsage({ tasks: [], usageTotal: { ...base, cachedInput: 80, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } } });
    expect(u).not.toHaveProperty("cachedInput");
    expect(usageDetail(u)).not.toContain("cached");
  });
  it("keeps the saved split of a bot written before the marks (unmarked-only), and drops it once a marked partial is in", () => {
    const legacy = botUsage({ tasks: [], usageTotal: { ...base, cachedInput: 80, cacheUnmarkedOnly: true, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } } });
    expect(legacy.cachedInput).toBe(80);
    const marked = botUsage({ tasks: [], usageTotal: { ...base, cachedInput: 80, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } } });
    expect(marked).not.toHaveProperty("cachedInput");
  });
});
