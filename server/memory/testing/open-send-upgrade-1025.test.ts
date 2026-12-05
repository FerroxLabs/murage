// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-int (this witness and consolidate.ts releaseOlderWithheld); the isolated server harness = b34-adapter-harness.ts owners; MAIN rules.
// ASTRA :13942 (P2 real path): an owner message an older build left withheld for good (consolidation deferred/reply-withheld/retryAfter null)
// is learned after the upgrade through the booted server's own idle scan (index.ts memory.idle.consolidation-scan), never a direct helper call.
// Real server process, real HTTP routes, a real restart on the same data folder; the only fixture writes put the folder in the older build's shape.
import { describe, expect, it } from "vitest";
import { runAdapterLikeRunner } from "./b34-adapter-harness.ts";
import { b34Q13UpgradeAdapter } from "./b34-extractor-adapter.ts";

describe.skipIf(process.platform === "win32")("q1025-int upgrade through the booted idle scan", () => {
  it("an owner message an older build left withheld for good is learned by the new server's idle scan after the restart", async () => {
    const result = await runAdapterLikeRunner(b34Q13UpgradeAdapter);
    const check = (name: string) => { const found = result.checks.find(item => item.name === name); return found ? `${found.status} ${found.detail ?? ""}` : "MISSING"; };
    console.info(`[q1025-int upgrade] ${JSON.stringify(result.checks.filter(item => item.status !== "PASS"))}`);
    expect(result.checks.filter(item => item.name === "scenario-completed"), "the scenario ran to its end: setup is not what fails").toEqual([]);
    expect(check("upgrade-row-left-withheld-before-restart"), "the older build's row is in place and the budget save released nothing of it").toMatch(/^PASS /);
    expect(check("upgrade-row-learned-after-restart"), "the new server's idle scan makes the row due and learns the owner message").toMatch(/^PASS /);
  }, 1_500_000);
});
