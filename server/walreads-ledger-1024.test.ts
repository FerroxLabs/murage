// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1024-walreads (admission-shared.ts rule 6). Ruling: MAIN READGATE-1024 (n4:10912).
// The limits of the catch-up's copy grant, on the ledger the checkpointer thread itself runs (checkpointLedger, the same function source):
// the idle rule keeps refusing every other copy and the grant is one minute's. q1025-idlecause (MAIN-RULING 2026-12-02T04:45:32Z, D1):
// the start's revoke catch-up is deleted, and with it the measure's grant (revoke-budget.ts setRevokeCatchupWalking) and its rows; no
// production caller gives the grant now, and the ledger rule below stays as the checkpointer runs it.
// Every limit row carries its control in the same expectation (the grant it limits is really given there), so no row passes on a build
// that has no grant at all (ASTRA precheck r3 pass 1, P4).
import { describe, expect, it } from "vitest";
import { checkpointLedger } from "./admission-shared.ts";

const MINUTE = 60_000, COPY = 8 * 1024 * 1024;
/** A ledger in minute `minute`, judged idle (slot 7) as the owner publishes it. */
function idleLedger(minute: number): Ledger {
  const ledger: Ledger = checkpointLedger(new SharedArrayBuffer(34 * BigInt64Array.BYTES_PER_ELEMENT), 7);
  ledger.rotate(minute * MINUTE);
  Atomics.store(ledger.slots, 7, 1n);
  return ledger;
}
const at = (minute: number, second = 10) => minute * MINUTE + second * 1000;
// (optional calls: on a build without the grant these rows fail at their own expectations, not at a missing function)
type Ledger = ReturnType<typeof checkpointLedger> & { grantCatchupCopy?: (now: number) => void };
const grant = (ledger: Ledger, now: number) => ledger.grantCatchupCopy?.(now);

describe("admission rule 6: the start's revoke catch-up copy grant", () => {
  it("L1 the idle rule stands: an idle minute refuses the copy until the catch-up's grant, and that alone admits it", () => {
    const ledger = idleLedger(500), refused = ledger.beginCopy(COPY, at(500)) === null;
    grant(ledger, at(500, 5));
    expect({ refused, admittedOnceGranted: ledger.beginCopy(COPY, at(500, 6)) !== null }).toEqual({ refused: true, admittedOnceGranted: true });
  });
  it("L2 a minute the catch-up committed in admits the copy the idle rule refuses, outside the reclaimer's bucket", () => {
    const ledger = idleLedger(500);
    grant(ledger, at(500, 5));
    const ticket = ledger.beginCopy(COPY, at(500));
    expect({ admitted: ticket !== null, reclaim: ticket?.reclaim, bucket: Number(ledger.slots[30]) }).toEqual({ admitted: true, reclaim: false, bucket: 0 });
  });
  it("L3 the grant is that minute's only: the next idle minute refuses again", () => {
    const ledger = idleLedger(500);
    grant(ledger, at(500, 5));
    const first = ledger.beginCopy(COPY, at(500, 10));
    if (first) ledger.endCopy(first, COPY, 0, undefined, at(500, 11));
    expect({ thatMinute: first !== null, nextMinute: ledger.beginCopy(COPY, at(501)) }).toEqual({ thatMinute: true, nextMinute: null });
  });
  it("L4 every copy of the granted minute is admitted (the grant is not spent by one copy)", () => {
    const ledger = idleLedger(500);
    grant(ledger, at(500, 5));
    const first = ledger.beginCopy(COPY, at(500, 10));
    if (first) ledger.endCopy(first, COPY, 0, undefined, at(500, 11));
    expect(ledger.beginCopy(COPY, at(500, 20))).not.toBeNull();
  });
  it("L5 a poisoned ledger admits no copy, granted or not", () => {
    const ledger = idleLedger(500);
    grant(ledger, at(500, 5));
    const first = ledger.beginCopy(COPY, at(500, 10));
    if (first) ledger.endCopy(first, COPY, 0, undefined, at(500, 11));
    ledger.poison();
    expect({ granted: first !== null, poisoned: ledger.beginCopy(COPY, at(500, 20)) }).toEqual({ granted: true, poisoned: null });
  });
});
