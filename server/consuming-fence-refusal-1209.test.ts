// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean log 12-09: "[consuming] swallowed error site=binding.assert ... code=MEMORY_CONTEXT_REVOKED fence=checking/not-built" (3x).
// A late native write on a turn that was already closed meets the lineage fence: the fence seals the turn, the driver entry
// refuses it, and the owner sees the refusal. That known outcome is not a swallowed fault, so no such line; a real fault still logs.
import { afterEach, expect, it, vi } from "vitest";
// The production callers: drivers/openai-chat.ts:917 and drivers/cli-mount-relay.ts:80 (ingress.supervise(child)); first: preflightNativeRequest(round.releaseBinding, "openai:fetch", serialized).
import { preflightNativeRequest } from "./drivers/engine-input.ts";
import { closeTurnLineage } from "./memory/lineage-write.ts";
import { consumingFixture } from "./testing/consuming-fixture.ts";

afterEach(() => { vi.restoreAllMocks(); });
const swallowLines = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.startsWith("[consuming] swallowed error"));

it("CF1209-1: a native write after the turn closed is refused and the turn is sealed, with no 'swallowed error' line", () => {
  const verdicts: unknown[] = [];
  const fixture = consumingFixture(undefined, { onRefused: verdict => { verdicts.push(verdict); } });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  closeTurnLineage(fixture.turn);
  let refused: unknown;
  for (let i = 0; i < 3; i++) {
    try { preflightNativeRequest(fixture.binding, "openai:fetch", "{}"); } catch (error) { refused = error; }
  }
  expect((refused as { code?: unknown } | undefined)?.code ?? (refused as Error | undefined)?.message).toMatch(/MEMORY_CONTEXT_REVOKED|REVOKED/);
  expect(fixture.refusals).toBeGreaterThanOrEqual(1);
  expect(swallowLines(warn)).toEqual([]);
  fixture.f.close();
});

it("CF1209-2: a real fault in the binding check (isCurrent throws) is still refused and still logged as swallowed", () => {
  const fixture = consumingFixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const binding = { ...fixture.binding, isCurrent: () => { throw new TypeError("fixture fault"); } };
  expect(() => preflightNativeRequest(binding, "openai:fetch", "{}")).toThrow();
  expect(swallowLines(warn).some((line: string) => line.includes("site=binding.assert") && line.includes("class=TypeError"))).toBe(true);
  fixture.close();
});

it("CF1209-3: a mounted child that exits after its turn closed seals the ingress with no 'swallowed error' line (cli-mount-relay.ts supervise)", async () => {
  const { createConsumingIngress } = await import("./consuming-turn-ingress.ts");
  const { EventEmitter } = await import("node:events");
  const fixture = consumingFixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const ingress = createConsumingIngress(fixture.binding, "cf1209-mount");
  const child = new EventEmitter();
  ingress.supervise(child);
  closeTurnLineage(fixture.turn);
  child.emit("exit", 0, null);
  expect(ingress.sealed).toBe(true);
  expect(swallowLines(warn)).toEqual([]);
  fixture.f.close();
});

it("CF1209-4: a still-open turn whose fence was never prepared (no reader/budget) is refused AND still logged at binding.assert (wiring fault, FABLE/ASTRA 3e9c6848bc)", async () => {
  const { openTurnLineage } = await import("./memory/lineage-write.ts");
  const { bindConsumingTurn } = await import("./consuming-turn-response.ts");
  const { WritetimeFixture } = await import("./memory/testing/writetime-fixture.ts");
  const f = new WritetimeFixture().reply("T", "X", 1);
  const turn = openTurnLineage(f.db, { threadId: "T", turnId: "cf1209-4" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => bindConsumingTurn({
    identity: { botId: "B", threadId: "T", dispatchGeneration: turn.turnId, lineageTurnIds: [turn.turnId], adapterLeaseId: turn.turnId },
    turn, db: f.db, isCurrent: () => true, onLedgerRefused: () => {},
  })).toThrow();
  expect(swallowLines(warn).some((line: string) => line.includes("site=binding.assert") && line.includes("MEMORY_CONTEXT_REVOKED"))).toBe(true);
  closeTurnLineage(turn);
  f.close();
});

it("CF1209-5: a mounted child that exits on a mis-wired binding (no adapter lease) is sealed AND still logged at ingress.supervise (OPUS self-review M1, 3e9c6848bc)", async () => {
  const { createConsumingIngress } = await import("./consuming-turn-ingress.ts");
  const { EventEmitter } = await import("node:events");
  const fixture = consumingFixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const binding = { ...fixture.binding, identity: { ...fixture.binding.identity, adapterLeaseId: "" } };
  const ingress = createConsumingIngress(binding, "cf1209-wiring");
  const child = new EventEmitter();
  ingress.supervise(child);
  child.emit("exit", 0, null);
  expect(ingress.sealed).toBe(true);
  expect(swallowLines(warn).some((line: string) => line.includes("site=ingress.supervise") && line.includes("MEMORY_CONTEXT_REVOKED"))).toBe(true);
  fixture.close();
});

it("CF1209-6: a turn object that was never opened (no members) is refused AND still logged at binding.assert (FABLE LATE Medium bb1171b2d8: failing.every() on [] is true)", async () => {
  const { bindConsumingTurn } = await import("./consuming-turn-response.ts");
  const { WritetimeFixture } = await import("./memory/testing/writetime-fixture.ts");
  const f = new WritetimeFixture().reply("T", "X", 1);
  const turn = { threadId: "T", turnId: "cf1209-6" } as unknown as import("./memory/lineage-types.ts").TurnLineage;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => bindConsumingTurn({
    identity: { botId: "B", threadId: "T", dispatchGeneration: "cf1209-6", lineageTurnIds: ["cf1209-6"], adapterLeaseId: "cf1209-6" },
    turn, db: f.db, isCurrent: () => true, onLedgerRefused: () => {},
  })).toThrow(/MEMORY_CONTEXT_REVOKED/);
  expect(swallowLines(warn).some((line: string) => line.includes("site=binding.assert") && line.includes("MEMORY_CONTEXT_REVOKED"))).toBe(true);
  f.close();
});
