// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.3 revoke storm (REVOKE-STORM-DESIGN-M, agreed). On 1.0.2 a notebook re-import flipped 122 receipts; the flip drain made 122 audience
// jobs (one per receipt), each walking and marking every shared object again, at 0.6-1.8 GB a minute, and room turns were refused while
// they were pending. M5: one drain is one audience bulk. M3: the walk stays inside a write budget and yields to foreground turns. M1: an
// owner-audience room reads its own transcript by content.
// REWRITE-THIN (q1026-l5revokewalk, ruling 22476): the bulk, frontier, budget and flow-phase assertions are deleted (SIMPLE has no walk);
// the reader verdicts are kept.
import { describe, expect, it } from "vitest";
import { commitRevoke } from "./revoke-commit.ts";
import { refsLookup } from "./deny-read.ts";
import type { LineageRef } from "./lineage-types.ts";
import { CONTENT, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { flipAll, SHARED, storm } from "./testing/revoke-storm-fixture.ts";

const slice = (fx: WritetimeFixture, run: () => unknown) => { fx.db.exec("BEGIN IMMEDIATE"); try { return run(); } finally { fx.db.exec("COMMIT"); } };

describe("M5: one drain of the receipt flips is one audience bulk", () => {
  it("a content forget after an audience mark still withholds (DRAIN-104 2.5)", () => {
    const fx = storm(12);
    try {
      flipAll(fx);
      const shared: LineageRef = { kind: "memory", ref: SHARED };
      // an audience-only revoke never withholds the object itself
      expect(refsLookup(fx.db, [shared], CONTENT).state).toBe("shown");
      expect(refsLookup(fx.db, [shared], OWNER).state).toBe("shown");
      // the owner forgets the record: its own denial, never deduped against the audience one
      slice(fx, () => commitRevoke(fx.db, { kind: "memory", ref: SHARED, cause: "forget" }, { inline: false }));
      expect(refsLookup(fx.db, [shared], CONTENT).state).toBe("withheld");
      expect(refsLookup(fx.db, [shared], OWNER).state).toBe("withheld");
    } finally { fx.close(); }
  });
});

describe("M1: an owner-audience room reads its own transcript by content", () => {
  it("an audience-only window holds the room prefix only for a room whose audience is not the owner's; a content window holds both", () => {
    const fx = new WritetimeFixture();
    try {
      fx.cert(true);
      const T = "room-own";
      fx.owner(T, "u1", 1).reply(T, "r1", 2, { turnLsn: 1 });
      fx.db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(77)").run();
      fx.pending("*", 1, 77);
      const owned: LineageRef = { kind: "prefix", threadId: T, headLsn: 2, shown: ["r1"], content: true };
      const other: LineageRef = { kind: "prefix", threadId: T, headLsn: 2, shown: ["r1"] };
      expect(refsLookup(fx.db, [owned], OWNER).state).toBe("shown");
      expect(refsLookup(fx.db, [other], OWNER).state).toBe("checking");
      // a cross-thread line in the same prompt keeps the member's audience reader
      fx.owner("side", "s1", 3).reply("side", "s2", 4, { turnLsn: 3 });
      expect(refsLookup(fx.db, [owned, { kind: "line", threadId: "side", messageId: "s2" }], OWNER).state).toBe("checking");
      // a content revoke still holds the owner's room
      fx.pending(T, 1, 78);
      expect(refsLookup(fx.db, [owned], OWNER).state).toBe("checking");
    } finally { fx.close(); }
  });
});
