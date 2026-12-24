// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.3 revoke storm, build review (Astra, astra-revoke-storm-build): the four ways the M3 write budget could lose or stall a revocation.
// 1. No revoke advances while a receipt flip waits: the flip has left memory_disclosure_refs and its consumer edges come only with its drain.
// 2. A flip whose commit is larger than the room left in the minute is woken when the minute has room; one larger than a whole minute
//    hangs on the wildcard pair instead of each item it cites (withholds more, never less), so no minute runs over budget.
// 3. A receipt's commit cost counts its consumer edges and the intern rows they take, so admission never undercounts.
// 4. An owner's inline walk runs under the same budget and deadline, moves only its own revoke and never drains the queued flips.
// REWRITE-THIN (q1026-l5revokewalk, ruling 22476): the walk, slice, ledger and flip-cost assertions are deleted (SIMPLE has no walk); the
// reader verdicts are kept. Deleted its are witnessed in revoke-simple-1026.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitRevoke } from "./revoke-commit.ts";
import { refsLookup } from "./deny-read.ts";
import { resetMemoryRevocationStats, stopMemoryRevocation } from "./memory-revocation.ts";
import { bytesPerChange, REVOKE_PACE, REVOKE_PACE_COMMIT, REVOKE_WRITE_BUDGET, resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import type { MemoryRef } from "./lineage-types.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { flipAll, storm, THREADS } from "./testing/revoke-storm-fixture.ts";

// These are the 1.0.3 admission properties, tested under the 20 MB admission budget and its whole-minute flip cutoff alone. The idle-budget pace
// (IO-IDLE-DRAIN-1018 r3.5/r3.6: 0.8 MB a minute, one drain commit capped at REVOKE_PACE_COMMIT.rows, a flip bigger than cap + reserve cut to the wildcard
// hold, designs/IO-IDLE-r36.md "FLIP CUTOFF") is a second limiter beside it, proven in io-budget-revoke-pace.test.ts and io-budget-revoke-bounds.test.ts,
// so it is lifted here, as that file's "admission alone" cases do.
const PACE0 = REVOKE_PACE.bytesPerMinute, ROWS0 = REVOKE_PACE_COMMIT.rows;
beforeEach(() => { REVOKE_PACE.bytesPerMinute = Number.POSITIVE_INFINITY; REVOKE_PACE_COMMIT.rows = 1_000_000; });
afterEach(() => { setRevokeBudgetClock(); resetRevokeWriteBudget(); REVOKE_WRITE_BUDGET.bytesPerMinute = 20 * 1024 * 1024; REVOKE_PACE.bytesPerMinute = PACE0; REVOKE_PACE_COMMIT.rows = ROWS0; stopMemoryRevocation(); resetMemoryRevocationStats(); });

const slice = (fx: WritetimeFixture, run: () => unknown) => { fx.db.exec("BEGIN IMMEDIATE"); try { return run(); } finally { fx.db.exec("COMMIT"); } };
/** Receipt `bundle` cites `first` (when given) and `n` other records none of which was ever interned (the v8 triggers index them). */
function cite(fx: WritetimeFixture, bundle: string, n: number, first?: MemoryRef): void {
  const list = [...(first ? [{ id: first.id, version: first.version }] : []), ...Array.from({ length: n }, (_, i) => ({ id: `${bundle}-cited-${i}`, version: 1 }))];
  fx.db.prepare("UPDATE memory_disclosures SET record_versions=? WHERE bundle_id=?").run(JSON.stringify(list), bundle);
}

describe("revoke storm build review: no revocation is lost or stalled by the write budget", () => {
  it("1: a content forget committed before a receipt's flip: the receipt's output is withheld from the owner too (MAIN-RULING :33101) and forgetting it keeps it withheld", () => {
    const fx = storm(2);
    try {
      const X: MemoryRef = { kind: "record", id: "rec-x", version: 1 };
      fx.record(X.id, 1, "s-room");
      cite(fx, "b0", 600, X);
      slice(fx, () => commitRevoke(fx.db, { kind: "memory", ref: X, cause: "forget" }, { inline: false }));
      flipAll(fx);
      // PROVISIONAL S1 flip (MAIN-RULING 11:12Z on :34009 (1), Sean row M18c: if S1 is kept, only this owner-reader row goes back to "shown";
      // dc275fb806 revoke-commit.ts writeCitingReplies, :33101): r0 is a
      // reply whose stored receipt cites the forgotten record; the Forget's own commit withholds it for every reader, the owner's content
      // reader (CONTENT = audience null) included, whatever the write budget. P1: forgetting r0's own line keeps it withheld (design :19-22).
      const r0 = [{ kind: "line" as const, threadId: THREADS[0]!, messageId: "r0" }];
      expect(refsLookup(fx.db, r0, CONTENT).state).toBe("withheld");
      // control (MAIN-RULING 11:12Z on :34009 (1)): r1's receipt cites nothing forgotten; its flip is audience-only, so the owner still reads it
      const r1 = [{ kind: "line" as const, threadId: THREADS[1]!, messageId: "r1" }];
      expect(refsLookup(fx.db, r1, CONTENT).state).toBe("shown");
      commitRevoke(fx.db, { kind: "line", threadId: THREADS[0]!, messageIds: ["r0"], cause: "forget" }, { inline: false });
      expect(refsLookup(fx.db, r0, CONTENT).state).toBe("withheld");
    } finally { fx.close(); }
  });

  it("2: a receipt costlier than a whole minute: a forget of what it cites withholds its output from the owner too (MAIN-RULING :33101); forgetting it keeps it withheld", () => {
    const fx = storm(2);
    const now = 5_000_000;
    setRevokeBudgetClock(() => now);
    resetRevokeWriteBudget();
    try {
      const X: MemoryRef = { kind: "record", id: "rec-x", version: 1 };
      fx.record(X.id, 1, "s-room");
      cite(fx, "b0", 1500, X);
      const page = bytesPerChange(fx.db);
      REVOKE_WRITE_BUDGET.bytesPerMinute = 1400 * page;
      flipAll(fx);
      slice(fx, () => commitRevoke(fx.db, { kind: "memory", ref: X, cause: "forget" }, { inline: false }));
      // PROVISIONAL S1 flip (MAIN-RULING 11:12Z on :34009 (1), Sean row M18c: if S1 is kept, only this owner-reader row goes back to "shown";
      // dc275fb806 revoke-commit.ts writeCitingReplies, :33101): r0 is a
      // reply whose stored receipt cites the forgotten record; the Forget's own commit withholds it for every reader, the owner's content
      // reader (CONTENT = audience null) included, whatever the write budget. P1: forgetting r0's own line keeps it withheld (design :19-22).
      const r0 = [{ kind: "line" as const, threadId: THREADS[0]!, messageId: "r0" }];
      expect(refsLookup(fx.db, r0, CONTENT).state).toBe("withheld");
      // control (MAIN-RULING 11:12Z on :34009 (1)): r1's receipt cites nothing forgotten; its flip is audience-only, so the owner still reads it
      const r1 = [{ kind: "line" as const, threadId: THREADS[1]!, messageId: "r1" }];
      expect(refsLookup(fx.db, r1, CONTENT).state).toBe("shown");
      commitRevoke(fx.db, { kind: "line", threadId: THREADS[0]!, messageIds: ["r0"], cause: "forget" }, { inline: false });
      expect(refsLookup(fx.db, r0, CONTENT).state).toBe("withheld");
    } finally { fx.close(); }
  });
});
