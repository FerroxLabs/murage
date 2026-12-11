// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1024-walreads (admission-shared.ts rule 6; revoke-budget.ts setRevokeCatchupWalking). Ruling: MAIN READGATE-1024 (n4:10912).
// The limits of the catch-up's copy grant, on the ledger the checkpointer thread itself runs (checkpointLedger, the same function source)
// and on the measure the revocation runner ends every one of its commits with (endRevokeMeasure, the process's own ioBudget):
// the idle rule keeps refusing every other copy, the grant is one minute's, and only a commit the catch-up counted as its own slice gives it
// (endRevokeMeasure's other callers, continuation-settle.ts:80 and memory-revocation.ts:1689/:1718, end here too and give none; they are
// driven for real, in the middle of the real runner's walk, in server/memory/walreads-callers-1024.test.ts).
// Every limit row carries its control in the same expectation (the grant it limits is really given there), so no row passes on a build
// that has no grant at all (ASTRA precheck r3 pass 1, P4).
// The end-to-end row (the real server, the log's size) is server/memory/walreads-catchup-1024.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { checkpointLedger } from "./admission-shared.ts";
import { ioBudget } from "./io-budget.ts";
import * as revokeBudget from "./memory/revoke-budget.ts";
import { beginRevokeMeasure, endRevokeMeasure, resetRevokeWriteBudget } from "./memory/revoke-budget.ts";
import { storm } from "./memory/testing/revoke-storm-fixture.ts";

const MINUTE = 60_000, COPY = 8 * 1024 * 1024, GRANT = 33;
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
type Walk = { slices: number };
const setWalking = (stats: Walk | null) => (revokeBudget as { setRevokeCatchupWalking?: (stats: Walk | null) => void }).setRevokeCatchupWalking?.(stats);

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

describe("the grant is given by a commit the catch-up counted as its own slice and by nothing else", () => {
  const slots = () => new BigInt64Array(ioBudget.checkpointAdmissionBuffer(false));
  const word = () => { const s = slots(); return s.length > GRANT ? Atomics.load(s, GRANT) : 0n; };
  const clear = () => { const s = slots(); if (s.length > GRANT) Atomics.store(s, GRANT, 0n); };
  const minuteNow = () => BigInt(Math.floor(Date.now() / MINUTE));
  let fx: ReturnType<typeof storm> | null = null;
  /** The walk's own counter (memory-revocation.ts revokeCatchupStats), handed in as index.ts does at listen. */
  function walk(): Walk { const stats = { slices: 0 }; setWalking(stats); return stats; }
  /** One transaction on the real measure, as the runner tick and the other callers of endRevokeMeasure make it: BEGIN, `rows` changes,
   * `slice` = the catch-up counts it as its slice (before the COMMIT, as memory-revocation.ts does), COMMIT or ROLLBACK, endRevokeMeasure. */
  function transaction(stats: Walk | null, rows: number, slice: boolean, commit = true): { granted: boolean; word: bigint } {
    fx ??= (() => { const made = storm(1); made.db.exec("CREATE TABLE walreads_probe(id INTEGER PRIMARY KEY, v TEXT)"); return made; })();
    clear();
    fx.db.exec("BEGIN IMMEDIATE");
    const measure = beginRevokeMeasure(fx.db);
    for (let i = 0; i < rows; i++) fx.db.prepare("INSERT INTO walreads_probe(v) VALUES(?)").run("v".repeat(200));
    if (slice && stats) stats.slices++;
    const before = minuteNow();
    fx.db.exec(commit ? "COMMIT" : "ROLLBACK");
    endRevokeMeasure(fx.db, measure, commit, commit);
    const now = word();
    return { granted: now === before + 1n || now === minuteNow() + 1n, word: now };
  }
  afterEach(() => { setWalking(null); clear(); resetRevokeWriteBudget(); fx?.db.close(); fx = null; });

  it("G1 a commit the walking catch-up counted as its slice grants this minute's copies", () => {
    expect(transaction(walk(), 3, true).granted).toBe(true);
  });
  it("G2 another transaction measured while the walk is on (an owner's drain, a continuation settle) grants nothing", () => {
    const stats = walk(), own = transaction(stats, 3, true).granted;
    expect({ own, other: transaction(stats, 3, false).word }).toEqual({ own: true, other: 0n });
  });
  it("G3 a start whose catch-up never counts a slice (nothing owed, or the walk has ended) grants nothing", () => {
    const stats = walk(), uncounted = transaction(stats, 3, false).word;
    expect({ uncounted, counted: transaction(stats, 3, true).granted }).toEqual({ uncounted: 0n, counted: true });
  });
  it("G4 a process with no catch-up handed in grants nothing", () => {
    const none = transaction(null, 3, false).word;
    expect({ none, handedIn: transaction(walk(), 3, true).granted }).toEqual({ none: 0n, handedIn: true });
  });
  it("G5 a catch-up slice that changed no row grants nothing", () => {
    const stats = walk(), empty = transaction(stats, 0, true).word;
    expect({ empty, withRows: transaction(stats, 3, true).granted }).toEqual({ empty: 0n, withRows: true });
  });
  it("G6 a catch-up slice that was rolled back grants nothing", () => {
    const stats = walk(), rolledBack = transaction(stats, 3, true, false).word;
    expect({ rolledBack, committed: transaction(stats, 3, true).granted }).toEqual({ rolledBack: 0n, committed: true });
  });
  it("G7 a rolled-back slice's count is not inherited by the next transaction", () => {
    const stats = walk();
    transaction(stats, 3, true, false);
    const inherited = transaction(stats, 3, false).word;
    expect({ inherited, own: transaction(stats, 3, true).granted }).toEqual({ inherited: 0n, own: true });
  });
});
