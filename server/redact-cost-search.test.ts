import { expect, it } from "vitest";
import { A2_STREAM, SCAN_RATE } from "./redact-stream-release.ts";
import { createTurnTextPolicy, type TurnAdmission } from "./redact-turn.ts";
import { LIMIT, batch, costRecord, decisionBound } from "./redact-cost-search-lib.ts";

// T41-COST-SEARCH lives in redact-cost-search-s0..s7.test.ts: 8 consecutive slices of ONE 200-generation search (redact-cost-search-lib.ts),
// each starting from the stored chain boundary and required to end at the next one (redact-cost-search-chain.json).
// Regenerate the chain only after a deliberate scanner change: COST_CHAIN_OUT=server/redact-cost-search-chain.json npx vitest run server/redact-cost-search.test.ts -t T41-COST-CHAIN-RECORD
it.skipIf(!process.env.COST_CHAIN_OUT)("T41-COST-CHAIN-RECORD writes the chain boundaries of the single 200-generation search", () => { costRecord(process.env.COST_CHAIN_OUT!, process.env.COST_CHAIN_RESUME, Number(process.env.COST_CHAIN_UPTO || 8), Number(process.env.COST_CHAIN_GENS || Infinity)); }, 7_200_000);

it("T41-COST-BOUND arithmetic of the derived decision bound", () => {
  expect(decisionBound(65_536, 1e12)).toBe(19); // n <= C: no cap-guard term, whatever the work
  expect(decisionBound(LIMIT, 0)).toBe(19 + 2 + 6 + 2);
  const worst = A2_STREAM + 8 * SCAN_RATE * LIMIT; // 5.3 ceiling of a2Work for n = LIMIT
  expect(decisionBound(LIMIT, worst)).toBe(29 + 96 + LIMIT / 512);
  // Linear in the characters offered: doubling n adds at most a constant per C characters.
  expect(decisionBound(2 * LIMIT, A2_STREAM + 8 * SCAN_RATE * 2 * LIMIT) - decisionBound(LIMIT, worst)).toBe(1 + 8 + LIMIT / 512);
});

it("T41-COST-HISTORY decisions and work for new text do not grow with the turn's released history", () => {
  // Held shapes (a probe completes a label, so every LF past C is decided again), clean prose, and one long held line.
  for (const [name, text] of [["token", "token\n".repeat(30_000)], ["bearer", "Bearer\n".repeat(30_000)], ["prose", "hello world\n".repeat(20_000)]] as const) {
    const seen: string[] = [];
    for (const history of [0, 20_000, 200_000]) {
      const p = createTurnTextPolicy(), cap = {} as TurnAdmission; p.admit(cap);
      if (history) {
        const shown = p.consume(cap, batch("hello\n".repeat(history)));
        expect(shown.masked, name).toBe(false); expect(shown.operations.map(o => o.text).join("").length, name).toBe(6 * history);
      }
      const result = p.consume(cap, batch(text)), stats = p.stats();
      expect(result.masked, name).toBe(false);
      expect(stats.a2Work, name).toBeLessThanOrEqual(A2_STREAM + 8 * SCAN_RATE * text.length);
      expect(stats.a2Decisions, name).toBeLessThanOrEqual(decisionBound(text.length, stats.a2Work));
      seen.push(JSON.stringify([stats.a2Decisions, stats.a2Work, stats.a2Deferred, stats.pending, result.withheld ?? false, result.operations.map(o => o.text).join("")]));
    }
    expect(seen[1], name).toBe(seen[0]); expect(seen[2], name).toBe(seen[0]);
  }
}, 600_000);
