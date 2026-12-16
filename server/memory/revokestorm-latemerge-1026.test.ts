// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-revokestorm W-R8 F-LATEMERGE (ledger M12, MAIN-RULING :20084 (D), _small DESIGN-REVOKEWALK-1026 D4 / W-R8). Owners: witness + fix =
// q1026-revokestorm; the walk design page = q1026-revokewalk-design; rulings = MAIN. A Writer 3 attach under a running revoke J writes the
// line's range row with until = its slot W above J's cap (revoke-commit.ts mark, WARM C-R7 (a')), so the walk marks the sessions born in
// (cap, W). If another revoke's range write brings the thread to DENY_RANGE_COALESCE rows before J pops that line, the merge
// (revoke-marker.ts writeRange) deleted the late row, the pop read no late floor and returned as "walked from an earlier line": the session
// born in (cap, W) kept what the revoke withheld. Entry points: extendLineage (Writer 3, the production write), writeRange (the range write
// every walk makes), drainRevokeMarker (the production marker drain). The 62 rows of other revokes are seeded (NOT REAL PATH: their own
// walks are not under test). Same fixture as warm-late-attach-1022 WL13, plus the merge.
import { afterEach, expect, it } from "vitest";
import { denyLookup, sessionLookup } from "./deny-read.ts";
import { extendLineage } from "./lineage-write.ts";
import { DENY_RANGE_COALESCE, type LineageRef } from "./lineage-types.ts";
import { drainRevokeMarker } from "./memory-revocation.ts";
import { BOUNDED_RANGE, enqueueNode, markerSlice, writeRange } from "./revoke-marker.ts";
import { OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { storm } from "./testing/revoke-storm-fixture.ts";
import { commitRevoke, INHERIT_CLOSE } from "./revoke-commit.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const next = (f: WritetimeFixture) => Number(f.db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
const session = (f: WritetimeFixture, native: string, first: number, last: number) =>
  f.db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn,door_epoch) VALUES('T','claude',?,?,?,(SELECT value FROM memory_lineage_lsn_meta WHERE key='reader_door_epoch'))").run(native, first, last);
const denied = (f: WritetimeFixture, native: string) => Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='T' AND native_session=? AND revoke_id=1").get(native)!.n);
const note = (id: string): LineageRef => ({ kind: "memory", ref: { kind: "note", id, version: 1 } }) as LineageRef;

// W-R8's fixture up to the 64th row's merge; `boundedAt` seeds one of the 61 rows as J's bounded root row at that line (W-R9c, W-R9e)
function throughMerge(lines: number, boundedAt?: number): { f: WritetimeFixture; W: number } {
  const f = new WritetimeFixture(); fixtures.push(f);
  // J = revoke 1, cap 6, active; notes n1/n2 denied under it; thread T has `lines` lines (owner/generated pairs)
  f.cert(true).job(1, 6).denyMemory("note", "n1", 1, 1).denyMemory("note", "n2", 1, 1);
  for (let lsn = 1; lsn <= lines; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  f.owner("U", "u1", 1).reply("U", "u2", 2, { turnLsn: 1 });
  // J reaches T at line 2 first and has a node of thread U queued behind it; production marker slices (small row budget) run until J has
  // walked T from line 2 under its cap 6, with U's node still queued
  f.db.exec("BEGIN IMMEDIATE"); enqueueNode(f.db, 1, { kind: "line", threadId: "T", lsn: 2 }); enqueueNode(f.db, 1, { kind: "line", threadId: "U", lsn: 2 }); f.db.exec("COMMIT");
  const walkedT = () => f.db.prepare("SELECT from_lsn AS a FROM memory_revoke_reached WHERE revoke_id=1 AND thread_id='T'").get();
  for (let slice = 0; slice < 200 && !walkedT(); slice++) { f.db.exec("BEGIN IMMEDIATE"); markerSlice(f.db, 1); f.db.exec("COMMIT"); }
  expect(Number(walkedT()?.a), "fixture: J walked T from line 2 before the attach").toBe(2);
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_revoke_frontier WHERE revoke_id=1").get()!.n, "fixture: J still has other nodes queued").not.toBe(0);
  // 61 range rows of other revokes in T (seeded) beside J's own row from its walk: 62 rows
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T'").get()!.n, "fixture: J's walk wrote its one range row of T").toBe(1);
  for (let r = boundedAt === undefined ? 0 : 1; r < DENY_RANGE_COALESCE - 3; r++) f.denyRange("T", 2, 3, 100 + r);
  if (boundedAt !== undefined) f.db.prepare(`INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('T',?,7,1,'forget${BOUNDED_RANGE}')`).run(boundedAt);
  // Writer 3 through the real writer: refs attached in place to the existing generated line g4 (L = 4 <= cap), slot W above the cap
  f.db.exec("BEGIN IMMEDIATE");
  extendLineage(f.db, { threadId: "T", messageId: "g4", author: "generated" }, { refs: [note("n1")] });
  f.db.exec("COMMIT");
  const W = next(f) - 1;
  expect(W, "fixture: the attach's slot is above J's cap").toBeGreaterThan(6);
  const late = f.db.prepare("SELECT until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='T' AND from_lsn=4 AND revoke_id=1").get();
  expect(Number(late?.u), "fixture: the attach wrote J's late row (T, 4, until W): the 63rd row").toBe(W);
  // J's queue before the merge holds no range node for (T, 4) a stale repeat could save
  const queued = (f.db.prepare("SELECT node FROM memory_revoke_frontier WHERE revoke_id=1").all() as Array<{ node: string }>).map(row => String(row.node));
  expect(queued.filter(node => node.includes('"range"') && node.includes('"fromLsn":4')), "fixture: no queued range node for (T, 4)").toEqual([]);
  expect(W - 1, "fixture: a session born at W - 1 is inside (cap, W)").toBeGreaterThan(6);
  session(f, "inside", W - 1, W + 2);
  session(f, "born-at-W", W, W + 2);
  // before J's next slice, another revoke's walk writes its range row in T: the 64th row, the merge
  f.job(2, 6);
  f.db.exec("BEGIN IMMEDIATE"); writeRange(f.db, 2, "T", 5, 6, "test"); f.db.exec("COMMIT");
  const merged = f.db.prepare("SELECT from_lsn AS f, until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='T' AND revoke_id=-1").get();
  expect({ from: Number(merged?.f), until: Number(merged?.u) }, "the merged row is computed over all 64 rows (from 2, until W)").toEqual({ from: Math.min(2, boundedAt ?? 2), until: W });
  return { f, W };
}

it.each([10, 1000])("W-R8 a late attach's range row merged away before its line pops (N=%i lines): the session born in (cap, W) is still denied under J", lines => {
  const { f } = throughMerge(lines);
  expect(drainRevokeMarker(f.db).pending).toBe(false);
  expect(denied(f, "inside"), "the session born in (cap, W) is denied under J").toBe(1);
  expect(sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: "inside" }, OWNER)).toEqual({ state: "withheld", reason: "deny-session" });
  expect(denied(f, "born-at-W"), "a session born at W is not").toBe(0);
});

// W-R9 (ASTRA r6 pass 2 on rule L): a row the merge left beside its merged row is one base deleted, so the chat's NEXT merge fires at exactly
// base's write: not earlier (an earlier merged row withholds a line base still shows), not later. Line gX: generated at lsn W+51 on turn
// W+50, outside the merged row (2, W) and outside every row written after it (from >= W+51), inside their merge (2, W+500). Base holds 1
// row after its merge, so 62 writes later it holds 63 and the next write is its 64th: a new row (W-R9a), or a write that puts a left row
// back, which base makes as an insert (a Writer 3 raise, W-R9b; a walk's write onto a bounded row, W-R9c). The merge is read from the
// merged row itself (W-R9b's raised row (4, W2) covers gX on its own). Rows 300+ belong to no job (merged away).
const gX = (f: WritetimeFixture) => denyLookup(f.db, { threadId: "T", lines: [{ messageId: "gX", author: "generated" }] }, OWNER).get("gX");
function mergeAt(f: WritetimeFixture, W: number, write64: () => void): void {
  const from = Number(f.db.prepare("SELECT from_lsn AS f FROM memory_deny_range WHERE thread_id='T' AND revoke_id=-1").get()?.f);
  f.owner("T", "oX", W + 50).reply("T", "gX", W + 51, { turnLsn: W + 50 });
  for (let r = 0; r < DENY_RANGE_COALESCE - 2; r++) { f.db.exec("BEGIN IMMEDIATE"); writeRange(f.db, 300 + r, "T", W + 51 + r, W + 500, "test"); f.db.exec("COMMIT"); }
  expect(gX(f), "62 writes after the merge: gX is shown, as on base (no second merge yet)").toEqual({ state: "shown" });
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T' AND revoke_id>=300").get()!.n, "the rows written after the merge are all there").toBe(DENY_RANGE_COALESCE - 2);
  f.db.exec("BEGIN IMMEDIATE"); write64(); f.db.exec("COMMIT");
  const merged = f.db.prepare("SELECT from_lsn AS f, until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='T' AND revoke_id=-1").get();
  expect({ from: Number(merged?.f), until: Number(merged?.u) }, "base's 64th row: the second merge fires at this write, as on base").toEqual({ from, until: W + 500 });
  expect(gX(f)?.state, "and withholds gX").toBe("withheld");
}
const leftRow = (f: WritetimeFixture, from: number) => f.db.prepare("SELECT until_turn_lsn AS u,reason FROM memory_deny_range WHERE thread_id='T' AND from_lsn=? AND revoke_id=1").get(from);

it.each([10, 1000])("W-R9a the row left beside the merged row does not count toward the next merge (N=%i lines): it fires at base's write", lines => {
  const { f, W } = throughMerge(lines);
  mergeAt(f, W, () => writeRange(f.db, 400, "T", W + 200, W + 500, "test"));
});

it("W-R9b a Writer 3 raise of the left row is base's insert: it counts, so the next merge does not fire later than base's", () => {
  const { f, W } = throughMerge(10);
  mergeAt(f, W, () => extendLineage(f.db, { threadId: "T", messageId: "g4", author: "generated" }, { refs: [note("n2")] }));
  expect(Number(leftRow(f, 4)?.u), "fixture: the second attach raised J's late row").toBeGreaterThan(W);
});

it("W-R9c a walk's write onto a left bounded row keeps the bound and counts, as base's insert does", () => {
  const { f, W } = throughMerge(10, 8);
  mergeAt(f, W, () => writeRange(f.db, 1, "T", 8, 9, "walk"));
  expect(String(leftRow(f, 8)?.reason).endsWith(`forget${BOUNDED_RANGE}`), "fixture: the bounded row keeps its bound").toBe(true);
});

// J's own pops after the merge (drainRevokeMarker / markerSlice, the production marker): rangeNode reads a left row where base reads none.
const sliceAll = (f: WritetimeFixture) => { for (let i = 0; i < 400 && Number(f.db.prepare("SELECT count(*) AS n FROM memory_revoke_frontier WHERE revoke_id=1").get()!.n); i++) markerSlice(f.db, 1); };

it.each([10, 1000])("W-R9d J's late walk after the merge (N=%i lines), which base never makes past its merge, does not count toward the next merge", lines => {
  const { f, W } = throughMerge(lines);
  f.db.exec("BEGIN IMMEDIATE"); sliceAll(f); f.db.exec("COMMIT");
  mergeAt(f, W, () => writeRange(f.db, 400, "T", W + 200, W + 500, "test"));
  expect(denied(f, "inside"), "fixture: J's late walk ran (the session born in (cap, W) is denied)").toBe(1);
});

it("W-R9e J's pop of a left bounded row at a line below its entry into T: base walks and inserts the row there, so it counts", () => {
  const { f, W } = throughMerge(10, 1);
  f.db.exec("BEGIN IMMEDIATE"); sliceAll(f); f.db.exec("COMMIT");
  mergeAt(f, W, () => { enqueueNode(f.db, 1, { kind: "range", threadId: "T", fromLsn: 1 }); sliceAll(f); });
  expect(String(leftRow(f, 1)?.reason).endsWith(`forget${BOUNDED_RANGE}`), "fixture: the bounded row keeps its bound").toBe(true);
});

// W-R11 (MAIN-RULING n4:20459, page DESIGN-REVOKEWALK-1026 R7-Q1 a/b, cases 2 and 3): a FOLD MEMBER's late row. Audience receipt revokes
// committed as their own jobs (commitRevoke) are folded at listen into a bulk B (markerSlice, revoke-fold.ts), cap = its cohort's hi. Before
// the fold a Writer 3 attach (extendLineage) under member M wrote M's late row (T, L, until W), W above hi; B's pop of (T, L) reads it
// through the fold map (memberFloor). The 64th range write of T merges before B pops that line. The row is kept by M's own job row (state
// 'folded' until B's tidy, revoke-fold.ts stage "holds"). The merge's old fold clause compared W with B's started_lsn (the cohort's hi while
// B seeds, where M's own row keeps the same rows; the activation slot, above W, once B is active): deleted. Then B's tidy drops M's job row
// and B's own; a second attach under M reopens B (case 3) and another 64th write merges before B pops again: no mark is lost (a persistence
// check). M's deny mark of n1 and the 62 other rows are seeded (NOT REAL PATH: M's own walk and other walks are not under test), as W-R8.
it.each([10, 1000])("W-R11 a fold member's late row merged before the fold bulk pops its line (N=%i lines): the session born in (hi, W) is marked under B", lines => {
  const f = storm(4); fixtures.push(f);
  for (let lsn = 2001; lsn < 2001 + lines; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  f.db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(2001 + lines + 100);
  f.db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  f.db.exec("DELETE FROM memory_receipt_flips");
  f.db.exec("BEGIN IMMEDIATE");
  const jobs = Array.from({ length: 4 }, (_, i) => commitRevoke(f.db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false }));
  f.db.exec("COMMIT");
  const M = jobs[0]!, hi = Math.max(...jobs.map(R => Number(f.db.prepare("SELECT started_lsn AS s FROM memory_revoke_jobs WHERE revoke_id=?").get(R)!.s)));
  f.denyMemory("note", "n1", 1, M);
  f.db.prepare("UPDATE memory_lsn SET next=next+10 WHERE id=1").run();
  const attach = (messageId: string) => { f.db.exec("BEGIN IMMEDIATE"); extendLineage(f.db, { threadId: "T", messageId, author: "generated" }, { refs: [note("n1")] }); f.db.exec("COMMIT"); };
  attach("g2004");
  const W = next(f) - 1;
  expect(Number(f.db.prepare("SELECT until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='T' AND from_lsn=2004 AND revoke_id=?").get(M)?.u), "fixture: the attach wrote M's late row (T, 2004, until W)").toBe(W);
  expect(W - 1, "fixture: a session born at W - 1 is inside (hi, W)").toBeGreaterThan(hi);
  session(f, "inside", W - 1, W + 2);
  const fold = () => f.db.prepare("SELECT revoke_id AS r,state,started_lsn AS s FROM memory_revoke_jobs WHERE json_valid(root) AND json_extract(root,'$.cause')='fold'").get() as { r: number; state: string; s: number } | undefined;
  for (let k = 0; k < 20_000 && fold()?.state !== "active"; k++) { f.db.exec("BEGIN IMMEDIATE"); markerSlice(f.db, 8); f.db.exec("COMMIT"); }
  const B = fold()!;
  expect([B.state, Number(f.db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='folded'").get()!.n)], "fixture: the four jobs were folded at listen into B").toEqual(["active", 4]);
  expect(B.s, "fixture: B's activation slot is above W (the fold clause compares W with it)").toBeGreaterThan(W);
  const deniedB = (native: string) => Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='T' AND native_session=? AND revoke_id=?").get(native, B.r)!.n);
  expect(deniedB("inside"), "fixture: B has not walked T yet").toBe(0);
  const merge64 = (id: number) => {
    const have = Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T' AND substr(reason,1,5)<>'kept:'").get()!.n);
    for (let r = have; r < DENY_RANGE_COALESCE - 1; r++) f.denyRange("T", 2001, 2003, id + r);
    f.job(id, 6);
    f.db.exec("BEGIN IMMEDIATE"); writeRange(f.db, id, "T", 2005, 2006, "test"); f.db.exec("COMMIT");
    expect([Number(f.db.prepare("SELECT max(until_turn_lsn) AS u FROM memory_deny_range WHERE thread_id='T' AND reason LIKE 'coalesced%'").get()?.u) >= W, Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T' AND reason NOT LIKE 'coalesced%' AND substr(reason,1,5)<>'kept:'").get()!.n)], "fixture: the 64th row merged T at this write (every other row deleted or kept:)").toEqual([true, 0]);
  };
  merge64(100);
  expect(drainRevokeMarker(f.db).pending).toBe(false);
  expect(deniedB("inside"), "the session born in (hi, W) is marked under B").toBe(1);
  // case 3: B's tidy removed M's job row; a second attach under M reopens B, and the 64th write merges before B pops again
  const jobState = (R: number) => (f.db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R) as { state?: string } | undefined)?.state ?? "gone";
  expect([jobState(B.r), jobState(M)], "fixture: B is finished and M's job row is gone (B's tidy)").toEqual(["gone", "gone"]);
  // INHERIT_CLOSE.inline off (tests only, revoke-commit.ts:457): the reopened job stays queued for the runner instead of closing inside the
  // attach, so the 64th write can merge before B's re-pop (page case 3)
  INHERIT_CLOSE.inline = false;
  try { attach("g2006"); } finally { INHERIT_CLOSE.inline = true; }
  expect(jobState(B.r), "fixture: the attach under M reopened B (resolved through the fold map)").toBe("active");
  merge64(200);
  expect(drainRevokeMarker(f.db).pending).toBe(false);
  expect(deniedB("inside"), "after the reopened walk the session born in (hi, W) is still marked under B").toBe(1);
  expect(sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: "inside" }, OWNER)).toEqual({ state: "withheld", reason: "deny-session" });
});
