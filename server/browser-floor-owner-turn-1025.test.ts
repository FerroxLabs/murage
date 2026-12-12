// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-browserfloor (MAIN-RULING :16421 (1)). Owners: rule + witness = q1025-browserfloor; policy = MAIN. The host decision behind
// MURAGE_BROWSER_OWNER_TURN (browser-floor-lift.ts builtinOwnerTurnNow, called by index.ts at the built-in browser mount): only the owner's
// own typed turn (or own-channel DM) trusts a step the floor could not read. Real decision fixture, as browser-floor-lift-1024.test.ts.
import { expect, it } from "vitest";
import { fixture } from "./decision/fixture.ts";
import * as d from "./decision/index.ts";
import { builtinOwnerTurnNow } from "./browser-floor-lift.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

useOutsideStoreFixture();
const turn = { threadId: "t", generation: "g", botId: "b" };
type Initiator = Parameters<typeof fixture>[1];
const routineRun = (trigger: "schedule" | "manual") => ({ k: "routine-run", form: "run", sourceRunId: "run", sourceBotId: "b", recipientGeneration: "g", trigger }) as Initiator;
const ROWS: Array<{ row: string; level: Parameters<typeof fixture>[0]; initiator: Initiator; routine?: boolean; owner: boolean }> = [
  { row: "owner typed turn (Full access)", level: "ask", initiator: { k: "owner-typed" }, owner: true },
  { row: "owner typed turn at No limits", level: "unlimited", initiator: { k: "owner-typed" }, owner: true },
  { row: "guest turn", level: "unlimited", initiator: { k: "guest" } as Initiator, owner: false },
  { row: "another person's turn (shared thread, email reply)", level: "unlimited", initiator: { k: "other-human" } as Initiator, owner: false },
  { row: "webhook-triggered turn", level: "unlimited", initiator: { k: "webhook" }, owner: false },
  { row: "another bot's turn (peer)", level: "unlimited", initiator: { k: "peer", fromBotId: "other" } as Initiator, owner: false },
  { row: "delegated card continuation", level: "unlimited", initiator: { k: "delegation" } as Initiator, owner: false },
  { row: "scheduled routine turn", level: "unlimited", initiator: routineRun("schedule"), routine: true, owner: false },
  { row: "manually started routine turn", level: "unlimited", initiator: routineRun("manual"), routine: true, owner: false },
];
for (const { row, level, initiator, routine, owner } of ROWS) it(`q1025-browserfloor WF5 ${row}: ${owner ? "the owner's turn" : "keeps the v6a floor"}`, () => {
  fixture(level, initiator);
  if (routine) d.installProvenanceReader({ turnGenerationFor: () => "g", provenance: () => ({ generation: "g", threadId: "t", botId: "b", principal: "owner", roomOwnerOnly: true, at: 1, initiator }), live: () => ({ botId: "b", turnId: "turn", providerInstanceId: "p", principal: "owner", owner: true, level, routine: { owner: true, sourceRunId: "run", sourceBotId: "b", recipientGeneration: "g" } }) } as never);
  expect(builtinOwnerTurnNow(turn), row).toBe(owner);
});
it("q1025-browserfloor WF5 a stale generation (an earlier turn's mount) is not the owner's turn", () => {
  fixture("unlimited", { k: "owner-typed" });
  expect(builtinOwnerTurnNow({ ...turn, generation: "an-earlier-turn" })).toBe(false);
});
