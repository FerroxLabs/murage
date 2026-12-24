// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-cut6 (this witness and index.ts prepareTerminalEvent judgeOwnerMessagesAtTurnEnd); the isolated server harness = b34-adapter-harness.ts owners; MAIN rules.
// fd-deleteaudit-1025 row 6 (P2 real path, ASTRA q1025-cut6 pass 1 High 1): an owner line sent through the real HTTP send route, its turn held
// before the engine handshake so its capture completes and the checkpoint roll judges it while the send is still open (settled withheld), is
// learned once its turn ends (index.ts prepareTerminalEvent judgeOwnerMessagesAtTurnEnd), with no open-send state or timer. Real server
// process, real send route, real turn end. Base 5917bc308d keeps the line owed by the open-send state this cut deletes (RED at
// cut6-no-open-state); the call-site mutant (index.ts turn-end call removed) leaves the debt settled withheld and the line unlearned (RED at cut6-learned).
import { describe, expect, it } from "vitest";
import { runAdapterLikeRunner } from "./b34-adapter-harness.ts";
import { b34TurnEndLearningAdapter } from "./b34-extractor-adapter.ts";

describe.skipIf(process.platform === "win32")("q1025-cut6 turn-end learning through the real send route", () => {
  it("W-CUT6-BOOT: an owner line judged while its send was open is learned once its turn ends", async () => {
    const result = await runAdapterLikeRunner(b34TurnEndLearningAdapter);
    const check = (name: string) => { const found = result.checks.find(item => item.name === name); return found ? `${found.status} ${found.detail ?? ""}` : "MISSING"; };
    console.info(`[q1025-cut6 turn end] ${JSON.stringify(result.checks)}`);
    expect(result.checks.filter(item => item.name === "scenario-completed"), "the scenario ran to its end: setup is not what fails").toEqual([]);
    expect(check("cut6-open-while-judged"), "setup: captured while its send was still open (excluded), held until the learning judged it").toMatch(/^PASS /);
    expect(check("cut6-no-open-state"), "no open-send state: while its send is open the line is settled withheld, not kept owed for a retry").toMatch(/^PASS /);
    expect(check("cut6-learned"), "the line is learned once its turn ends: exactly 1 active fact citing only it, with the canary").toMatch(/^PASS /);
  }, 1_200_000);
});
