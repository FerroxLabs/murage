import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoordinationBudget, coordinationTraceSchema, MAX_HANDOFFS_PER_ROOT } from "./coordination-budget.ts";
import { resolveCoordinationTarget } from "./coordination-target.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "murage-coordination-")); });
afterEach(() => { removeTempDirSync(directory); });

describe("bounded Chief coordination", () => {
  it("admits a lead's eight specialists under one owner chain", () => {
    const budget = new CoordinationBudget(join(directory, "budget.json"));
    const root = budget.begin("chief");
    const lead = budget.advance(root, "chief", "lead");
    const children = Array.from({ length: 8 }, (_, i) => budget.advance(lead, "lead", `specialist-${i}`));
    expect(children.map(child => child.path)).toEqual(Array.from({ length: 8 }, (_, i) => ["chief", "lead", `specialist-${i}`]));
    expect(() => budget.advance(children[0], "specialist-0", "fourth-tier")).toThrow("DEPTH_LIMIT");
  });
  it("prevents cycles and fabricated ancestry without consuming a valid path", () => {
    const budget = new CoordinationBudget(join(directory, "budget.json"));
    const root = budget.begin("chief");
    const lead = budget.advance(root, "chief", "lead");
    expect(() => budget.advance(lead, "lead", "chief")).toThrow("CYCLE");
    expect(() => budget.advance({ rootId: root.rootId, path: ["chief", "impostor"] }, "impostor", "target")).toThrow("ANCESTRY_INVALID");
    expect(() => budget.advance(lead, "other", "target")).toThrow("ALLOWANCE_UNAVAILABLE");
  });
  it("shares and preserves the root allowance across restarts and siblings", () => {
    const file = join(directory, "budget.json");
    const original = new CoordinationBudget(file), root = original.begin("chief");
    for (let i = 0; i < 8; i++) original.advance(root, "chief", `lead-${i}`);
    const restored = new CoordinationBudget(file);
    for (let i = 8; i < MAX_HANDOFFS_PER_ROOT; i++) restored.advance(root, "chief", `lead-${i}`);
    expect(() => restored.advance(root, "chief", "extra")).toThrow("BUDGET_EXHAUSTED");
    expect(() => new CoordinationBudget(file).advance(root, "chief", "extra")).toThrow("BUDGET_EXHAUSTED");
  });
  it("fails closed for missing, expired or malformed persisted allowance", () => {
    let now = 0;
    const file = join(directory, "budget.json"), budget = new CoordinationBudget(file, () => now), root = budget.begin("chief");
    expect(() => budget.advance(undefined, "chief", "target")).toThrow("ALLOWANCE_UNAVAILABLE");
    now = 24 * 60 * 60_000;
    expect(() => budget.advance(root, "chief", "target")).toThrow("ALLOWANCE_UNAVAILABLE");
  });
  it("never lets thousands of ordinary owner turns lock out the next one", () => {
    const file = join(directory, "budget.json"), budget = new CoordinationBudget(file);
    for (let i = 0; i < 5000; i++) budget.begin("routine-bot");
    const root = budget.begin("owner-bot");
    expect(budget.advance(root, "owner-bot", "lead").path).toEqual(["owner-bot", "lead"]);
    expect(existsSync(file) ? readFileSync(file, "utf8").length : 0).toBeLessThan(2000);
  });
  it("prunes expired persisted records and still enforces the limit on real fan-out", () => {
    let now = 0;
    const file = join(directory, "budget.json"), budget = new CoordinationBudget(file, () => now);
    budget.advance(budget.begin("a", "root-a"), "a", "x");
    expect(JSON.parse(readFileSync(file, "utf8")).roots).toHaveLength(1);
    now = 24 * 60 * 60_000;
    budget.advance(budget.begin("b", "root-b"), "b", "y");
    expect(JSON.parse(readFileSync(file, "utf8")).roots.map((r: { id: string }) => r.id)).toEqual(["root-b"]);
    const root = budget.begin("c", "root-c");
    for (let i = 0; i < MAX_HANDOFFS_PER_ROOT; i++) budget.advance(root, "c", `t-${i}`);
    expect(() => budget.advance(root, "c", "extra")).toThrow("BUDGET_EXHAUSTED");
  });
  it("quarantines a malformed roots file and starts with defaults", () => {
    const file = join(directory, "budget.json");
    writeFileSync(file, "{truncated");
    const budget = new CoordinationBudget(file, () => 1234);
    expect(existsSync(file)).toBe(false);
    const kept = readdirSync(directory).filter(name => name.startsWith("budget.json.invalid-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(directory, kept[0]), "utf8")).toBe("{truncated");
    expect(budget.advance(budget.begin("chief"), "chief", "lead").path).toEqual(["chief", "lead"]);
  });
});

describe("Murage target identity", () => {
  const lead = { id: "lead", name: "Katya", section: "Creator Studio", chiefOfStaff: true };
  const rook = { id: "rook", name: "Rook (Video)", section: "Creator Studio" };
  it("resolves stable IDs, display names and unique short labels", () => {
    for (const selector of ["rook", "Rook (Video)", "rook (video)", "Rook"]) {
      expect(resolveCoordinationTarget(lead, [lead, rook], selector).id).toBe("rook");
    }
  });
  it("rejects native session addresses, ambiguity and other teams", () => {
    const outsider = { id: "other", name: "Other", section: "Operations" };
    expect(() => resolveCoordinationTarget(lead, [lead, rook], "rook-88")).toThrow("BOT_NOT_ON_ROSTER");
    expect(() => resolveCoordinationTarget(lead, [lead, rook, { ...rook, id: "second", name: "Rook (Design)" }], "Rook")).toThrow("AMBIGUOUS");
    expect(() => resolveCoordinationTarget(lead, [lead, outsider], outsider.id)).toThrow(/isn't in .* team/);
    expect(() => resolveCoordinationTarget(lead, [lead, { ...rook, hidden: true }], "rook")).toThrow("BOT_NOT_ON_ROSTER");
  });
  // lane 0163-delegate-wake: a lead woken by a late reply keeps its asking
  // turn's trace, so waking is not a way to a fresh allowance.
  it("caps a runaway ask-and-wake chain at the root allowance, across restarts", () => {
    const file = join(directory, "budget.json");
    let budget = new CoordinationBudget(file);
    const asker = budget.begin("lead");
    let woken = asker;
    let spent = 0;
    for (;;) {
      try { budget.advance(woken, "lead", `mate-${spent}`); spent += 1; } catch (error) {
        expect(String((error as Error).message)).toContain("BUDGET_EXHAUSTED");
        break;
      }
      // every wake resumes from a freshly restarted server with the same trace
      woken = { rootId: asker.rootId, path: [...asker.path] };
      if (spent % 8 === 0) budget = new CoordinationBudget(file);
    }
    expect(spent).toBe(MAX_HANDOFFS_PER_ROOT);
  });
  it("never lets a wake start from a root that was not the asker's", () => {
    const budget = new CoordinationBudget(join(directory, "budget.json"));
    expect(() => budget.advance({ rootId: "made-up-root", path: ["lead"] }, "lead", "mate")).toThrow("ALLOWANCE_UNAVAILABLE");
  });
});


describe("No limits coordination review regressions", () => {
  it("keeps the lower-level wire schema capped at three entries", () => {
    expect(coordinationTraceSchema.safeParse({rootId:"root",path:["a","b","c","d"]}).success).toBe(false);
  });
  it("admits deeper No limits handoffs with compact queue-safe ancestry", () => {
    const budget = new CoordinationBudget(join(directory,"no-limits.json"));
    let trace = budget.begin("bot-0");
    for (let n=1;n<=65;n++) {
      trace = budget.advance(trace,`bot-${n-1}`,`bot-${n}`,true);
      expect(trace.path.length).toBeLessThanOrEqual(3);
      expect(coordinationTraceSchema.safeParse(trace).success).toBe(true);
      expect(trace.path.at(-1)).toBe(`bot-${n}`);
    }
    expect(() => budget.advance(trace,"bot-65","lower-level")).toThrow("ALLOWANCE_UNAVAILABLE");
  });
  // SR21 (MAIN-RULING :21435): after a No limits hop A > B, B's own hop gets exactly what it gets below No limits.
  // hop() turns a refusal into its code, so a wrong outcome fails at the assertion, not as a thrown error.
  const hop = (budget: CoordinationBudget, trace: Parameters<CoordinationBudget["advance"]>[0], from: string, to: string, noLimits = false) => {
    try { return budget.advance(trace, from, to, noLimits).path; } catch (error) { return (error as Error).message.split(":")[0]; }
  };
  const chain = (noLimits: boolean, file = join(directory, `${noLimits}.json`)) => {
    const budget = new CoordinationBudget(file), root = budget.begin("a");
    return { budget, file, root, b: budget.advance(root, "a", "b", noLimits) };
  };
  it("SR21-1 the bot below a No limits hop hands off with the same depth, cycle and per-root checks", () => {
    const outcomes = [false, true].map(noLimits => {
      const { budget, b } = chain(noLimits);
      const c = hop(budget, b, "b", "c");
      const deeper = Array.isArray(c) ? hop(budget, { rootId: b.rootId, path: c }, "c", "d") : "no c";
      const back = hop(budget, b, "b", "a");
      for (let i = 2; i < MAX_HANDOFFS_PER_ROOT; i++) hop(budget, b, "b", `c-${i}`);
      return { c, deeper, back, extra: hop(budget, b, "b", "extra") };
    });
    expect(outcomes[1], "No limits A: B's hop gets what it gets below No limits").toEqual(outcomes[0]);
    expect(outcomes[0]).toEqual({ c: ["a", "b", "c"], deeper: "COORDINATION_DEPTH_LIMIT", back: "COORDINATION_CYCLE", extra: "COORDINATION_BUDGET_EXHAUSTED" });
  });
  it("SR21-2 the No limits hop itself is never refused; a full table or failed save refuses only the next bot's hop", () => {
    const { budget, root } = chain(true);
    for (let i = 1; i < MAX_HANDOFFS_PER_ROOT; i++) hop(budget, root, "a", `lead-${i}`, true);
    const unsaved = new CoordinationBudget(join(directory, "missing-dir", "budget.json")), start = unsaved.begin("a");
    const late = hop(budget, root, "a", "late", true), lost = hop(unsaved, start, "a", "b", true);
    expect({ late, lost }, "A's No limits hop goes through").toEqual({ late: ["a", "late"], lost: ["a", "b"] });
    expect({ late: hop(budget, { rootId: root.rootId, path: ["a", "late"] }, "late", "c"), lost: hop(unsaved, { rootId: start.rootId, path: ["a", "b"] }, "b", "c") })
      .toEqual({ late: "COORDINATION_ANCESTRY_INVALID", lost: "COORDINATION_ALLOWANCE_UNAVAILABLE" });
  });
  it("SR21-3 a No limits hop with no ancestry creates no allowance for the next bot", () => {
    const budget = new CoordinationBudget(join(directory, "none.json"));
    const b = budget.advance(undefined, "a", "b", true);
    expect(hop(budget, b, "b", "c")).toBe("COORDINATION_ALLOWANCE_UNAVAILABLE");
  });
  it("SR21-restart the path saved at the No limits hop survives a restart", () => {
    const { file, b } = chain(true);
    expect(hop(new CoordinationBudget(file), b, "b", "c")).toEqual(["a", "b", "c"]);
  });
  it("SR21-2b with 4,096 live roots the No limits hop goes through and only the next bot's hop is refused", () => {
    const file = join(directory, "full.json"), expiresAt = Date.now() + 60 * 60_000;
    writeFileSync(file, JSON.stringify({ version: 1, roots: Array.from({ length: 4096 }, (_, i) => ({ id: `live-${i}`, owner: "o", expiresAt, paths: [["o", "x"]] })) }));
    const budget = new CoordinationBudget(file), root = budget.begin("a");
    const b = hop(budget, root, "a", "b", true);
    expect({ b, next: Array.isArray(b) ? hop(budget, { rootId: root.rootId, path: b }, "b", "c") : "no b" })
      .toEqual({ b: ["a", "b"], next: "COORDINATION_ALLOWANCE_UNAVAILABLE" });
  });
});
