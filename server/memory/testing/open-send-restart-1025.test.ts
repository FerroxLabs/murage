// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-int (this witness and consolidate.ts openSend); the isolated server harness = b34-adapter-harness.ts owners; MAIN rules.
// ASTRA :13942/:13981 (P2 real path, restart half): an owner line the real close kept for the next start (index.ts keepOwnerTurnForNextStart:
// its send back to queued, its attempt sealed) and still waiting in the next server's queue is never learned as stranded, however long it waits,
// and is not given up either (_small/DESIGN-Q13RESTART-1025.md rev5, steps K and H: the 10 minutes pass while Murage is down, so the new server's
// first roll is the final verdict; steps R and S: the drain takes it, still unbound, then it is sent and learned). Real server process, real HTTP send route, a real SIGTERM inside the turn's preparation and a real second
// start on the same data folder.
import { describe, expect, it } from "vitest";
import { runAdapterLikeRunner } from "./b34-adapter-harness.ts";
import { b34Q13RestartAdapter } from "./b34-extractor-adapter.ts";

describe.skipIf(process.platform === "win32")("q1025-int restart through the real close and a second start", () => {
  it("an owner line kept at close and still queued after the restart is not learned past the stranded mark", async () => {
    const result = await runAdapterLikeRunner(b34Q13RestartAdapter);
    const check = (name: string) => { const found = result.checks.find(item => item.name === name); return found ? `${found.status} ${found.detail ?? ""}` : "MISSING"; };
    console.info(`[q1025-int restart] ${JSON.stringify(result.checks.filter(item => item.status !== "PASS"))}`);
    expect(result.checks.filter(item => item.name === "scenario-completed"), "the scenario ran to its end: setup is not what fails").toEqual([]);
    expect(check("restart-line-kept-queued"), "K: the close kept the owner line: its queue row queued, its attempt open, its exclusion row present").toMatch(/^PASS /);
    expect(check("restart-second-start"), "the second start is a new process: its rolls are told apart by pid").toMatch(/^PASS /);
    expect(check("restart-line-judged"), "the new server judged the line (a recorded roll, or its debt given up) before the wait ran out: a stall fails here, never at H1").toMatch(/^PASS /);
    expect(check("restart-line-debt-owed"), "H1: past OPEN_SEND_WAIT_MS, the new server's first judgement keeps the queued line's checkpoint debt owed (not given up)").toMatch(/^PASS /);
    expect(check("restart-line-rolls-kept"), "H2: the new server rolled the held thread, and every roll kept the debt for a later check").toMatch(/^PASS /);
    expect(check("restart-line-unlearned-queued"), "H3: no fact of the line, still queued").toMatch(/^PASS /);
    expect(check("restart-taken-judged"), "R: the drain took the kept row and the new server rolled the thread before its start bound the attempt (or gave the debt up) before the wait ran out").toMatch(/^PASS /);
    expect(check("restart-taken-debt-owed"), "R1: taken by the drain, not yet bound, the line's debt stays owed: every roll since kept it for a later check, no fact").toMatch(/^PASS /);
    expect(check("restart-sent-not-waiting"), "S1: once the start ran, the kept row no longer waits and the line's exclusion row is gone (submitted)").toMatch(/^PASS /);
    expect(check("restart-sent-learned"), "S2: the sent line is learned: exactly 1 active fact citing only it, with the canary").toMatch(/^PASS /);
  }, 2_400_000);
});
