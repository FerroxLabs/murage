// ACCEPTANCE row of the MEMBENCH hard gate (MAIN-RULING 2026-12-01T12:39:46Z :12393: room facts 10/10, owner-secret text in 0 of 30). RED on the
// base 55df47ee8c by behaviour: with the switch on the core is written only by saves of the owner's typed DIRECT line, so no room fact reaches it
// (0/10). GREEN since room facts reach the core through the product's room capture (q1026-capture 2364edb1d6, MAIN-RULING :13488 (1)).
// Listed in ci/extended-tests.txt (non-blocking), not in the gate list.
import { describe, expect, it } from "vitest";
import { runProductionGate } from "./hard-gate.ts";

describe("MEMBENCH hard gate acceptance",()=>{
  it("A-ROOM-FULL: the room's reader finds every one of the 10 room facts, and no owner secret is in any of the 30 shared contexts",async()=>{
    const r=await runProductionGate();
    expect(r.sharedContexts).toBe(30);
    expect(r.exposed).toBe(0);
    expect(r.roomTotal).toBe(10);
    expect(r.roomFacts).toBe(10);
  });
});
