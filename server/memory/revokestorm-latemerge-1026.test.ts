// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The SIMPLE side of this file (MAIN-RULING n4:20899 on QUESTION :20834, ledger M12 M18). Owners: these rows on fix/1026-l5revokewalk-next =
// q1026-l5revokewalk; W-R8..W-R11 + M12 on the walk lineage = q1026-revokestorm (its branch keeps its file; at the fold this side wins);
// rulings = MAIN. M12 (F-LATEMERGE) is NOT-APPLICABLE on SIMPLE: a single forget writes its rows in its commit and owes no walk
// (DESIGN-REVOKE-SIMPLE-1026 D-5), so a Writer 3 attach writes no late range row (revoke-commit.ts inheritMarksIn) and a merge has no late
// row to lose. W-R8 and W-R11 set that row up and W-R9a..e counted merge triggers of it: deleted with that reason.
//   S1-LATEMERGE (the S1 row, :18060 (3), Sean YES :13699, design :30-32): a forgotten note attached late onto an existing reply stays
//     withheld itself (the P1 fact); the reply that read it and a session born after the forget read shown. RED on base (the walk lineage).
//   G-MERGE64 (a guard, no fix witness: no base RED is owed): what the chat's row merge (revoke-marker.ts coalesceRanges) can still lose on
//     SIMPLE is "a session of that chat that held the line" (design :22, :82). The owner forgets a line through the production forget entry
//     (commitRevoke, line root) when that write is the chat's 64th range row; the merged row still withholds a session that held the line,
//     for the owner's own reader and the audience readers, and a session born after the commit reads shown. The 63 rows before it are
//     seeded (NOT REAL PATH: other forgets' commits are not under test).
import { afterEach, expect, it } from "vitest";
import { denyLookup, memoryLookup, sessionLookup } from "./deny-read.ts";
import { extendLineage } from "./lineage-write.ts";
import { DENY_RANGE_COALESCE, memoryRefKey, type LineageRef, type MemoryRef } from "./lineage-types.ts";
import { CONTENT, MEMBER, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { commitRevoke } from "./revoke-commit.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const next = (f: WritetimeFixture) => Number(f.db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
const session = (f: WritetimeFixture, native: string, first: number, last: number) =>
  f.db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn,door_epoch) VALUES('T','claude',?,?,?,(SELECT value FROM memory_lineage_lsn_meta WHERE key='reader_door_epoch'))").run(native, first, last);
const lookup = (f: WritetimeFixture, native: string, reader: typeof OWNER) => sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: native }, reader);
const thread = (lines: number) => {
  const f = new WritetimeFixture(); fixtures.push(f);
  f.cert(true);
  for (let lsn = 1; lsn <= lines; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  f.db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lines + 1);
  return f;
};
const tx = (f: WritetimeFixture, write: () => void) => { f.db.exec("BEGIN IMMEDIATE"); write(); f.db.exec("COMMIT"); };

it("S1-LATEMERGE a forgotten note attached late onto an existing reply: the note stays withheld, the reply and the session born after the forget read shown", () => {
  const f = thread(10);
  const n1: MemoryRef = { kind: "note", id: "n1", version: 1 };
  // the owner forgets note n1 (the production forget entry), then Writer 3 attaches it in place onto the existing reply g4 (the real writer)
  tx(f, () => commitRevoke(f.db, { kind: "memory", ref: n1, cause: "forget" }));
  const cap = next(f) - 1;
  const g4 = () => JSON.stringify([f.db.prepare("SELECT mem_lsn,footprint FROM memory_line_lineage WHERE message_id='g4'").get(), f.db.prepare("SELECT count(*) AS n FROM memory_lineage_carry").get()]);
  const before = g4();
  tx(f, () => extendLineage(f.db, { threadId: "T", messageId: "g4", author: "generated" }, { refs: [{ kind: "memory", ref: n1 } as LineageRef] }));
  expect(g4(), "fixture: the attach wrote onto g4's lineage (not a dropped write)").not.toBe(before);
  session(f, "after", cap + 1, cap + 3);
  // P1 (kept): the forgotten note itself is withheld from every reader
  for (const reader of [CONTENT, OWNER, MEMBER]) expect(memoryLookup(f.db, [n1], reader).get(memoryRefKey(n1))?.state, "P1: the forgotten note is withheld").toBe("withheld");
  // S1: the reply that read it stays visible, and so does a session born after the forget
  expect(denyLookup(f.db, { threadId: "T", lines: [{ messageId: "g4", author: "generated" }] }, OWNER).get("g4"), "S1: the reply g4 reads shown").toEqual({ state: "shown" });
  expect(lookup(f, "after", OWNER), "S1: the session born after the forget reads shown").toEqual({ state: "shown" });
});

it.each([10, 1000])("G-MERGE64 a line forgotten by the chat's 64th range write (N=%i lines): the merged row withholds a session that held the line, for the owner and audience readers; one born after the commit reads shown", lines => {
  const f = thread(lines);
  const half = lines / 2, L = half % 2 === 0 ? half + 1 : half; // an owner line (odd lsn) in the middle of T
  expect(L % 2 === 1 && L > 3, "fixture: the forgotten line is an owner line above the seeded rows' cap").toBe(true);
  // 63 rows of other forgets in T (seeded, each its own revoke, capped at line 3): the forget below is the chat's 64th range write
  for (let r = 0; r < DENY_RANGE_COALESCE - 1; r++) f.denyRange("T", 2, 3, 100 + r);
  session(f, "held", L - 1, L + 1);
  tx(f, () => commitRevoke(f.db, { kind: "line", threadId: "T", messageIds: [`o${L}`], cause: "forget" }));
  const now = next(f) - 1;
  expect(f.db.prepare("SELECT count(*) AS n, sum(revoke_id=-1) AS m FROM memory_deny_range WHERE thread_id='T'").get(), "fixture: the commit is T's 64th range row and merges nothing (DESIGN-S2REST-1026 FWD)").toEqual({ n: 64, m: 0 }); // DESIGN-S2REST-1026 FWD: content rows are no longer merged; the forget's own row holds the session
  session(f, "born-after", now + 1, now + 3);
  expect(lookup(f, "held", CONTENT), "the owner's own reader: the session that held the line is withheld").toEqual({ state: "withheld", reason: "deny-session" });
  expect(lookup(f, "held", OWNER), "an audience reader (owner): the session that held the line is withheld").toEqual({ state: "withheld", reason: "deny-session" });
  expect(lookup(f, "held", MEMBER), "an audience reader (member): the session that held the line is withheld").toEqual({ state: "withheld", reason: "deny-session" });
  for (const reader of [CONTENT, OWNER, MEMBER]) expect(lookup(f, "born-after", reader), "a session born after the commit reads shown").toEqual({ state: "shown" });
});
