// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMORY V2 lane C, slice inherit (design 4.3 V3, V3b, V4, V5 item 4): an inherit job closes in the write that creates it, children of
// one transaction share one job, write-time inheritance agrees with the read rule, and a hold is released by its own revoke only.
// Every test runs the real writer (revoke-commit.ts inheritMarks) and the real marker on a real SQLite file with the real schema.
// On f6ae52c670 V3-W is RED with 1,000 active jobs (no inline close; the seams below do not exist there and are read as absent).
// REWRITE-THIN (q1026-l5revokewalk, MAIN-RULING :22476): the job, pending, mark, frontier and inline-close assertions are deleted
// (DESIGN-REVOKE-SIMPLE-1026 D-5: inheritMarks writes no mark, job or pending row); the reader verdicts are kept with the old test's own
// settled (after-drain) values. SIMPLE witness: server/memory/revoke-simple-1026.test.ts W9, revoke-marker.test.ts "inheritance at write".
import { afterEach, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { denyLookup } from "./deny-read.ts";
import { inheritMarks } from "./revoke-commit.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { CONTENT, MEMBER, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { stopMemoryRevocation(); for (const f of fixtures.splice(0)) f.close(); });

const T = "room";
function file(): WritetimeFixture {
  const f = new WritetimeFixture(); fixtures.push(f);
  f.db.exec("PRAGMA journal_mode=WAL"); // as the app's file
  f.cert(true).ready(T, true);
  return f;
}
const tx = <R>(db: DatabaseSync, work: () => R): R => {
  db.exec("BEGIN IMMEDIATE");
  try { const out = work(); db.exec("COMMIT"); return out; } catch (error) { db.exec("ROLLBACK"); throw error; }
};
const READERS = [CONTENT, MEMBER, OWNER] as const;

/** Inheriting writes under coalesced ranges (revoke -1), each its own transaction, spread over 40 threads. Children are lines and turns;
 * with `chain`, every third rests on the child written before it in its thread. */
function writes(count_: number, chain: boolean): WritetimeFixture {
  const f = file();
  const thread = (t: number) => `r${t}`;
  for (let t = 0; t < 40; t++) {
    f.ready(thread(t), true).denyRange(thread(t), 10, 100, -1).reply(thread(t), `parent${t}`, 50, { turnLsn: 40 });
    f.sessionLineage(thread(t), "driver", "native", 45, 1_000_000); // a session every walk reaches
  }
  for (let i = 0; i < count_; i++) {
    const R = thread(i % 40), j = Math.floor(i / 40), lsn = 1000 + i * 10;
    f.reply(R, `c${i}`, lsn, { turnLsn: lsn - 5 });
    f.db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(lsn + 1);
    const from = chain && j % 3 === 2 ? lsn - 400 : 50;
    tx(f.db, () => inheritMarks(f.db, j % 3 === 1 ? { kind: "turn", threadId: R, lsn: lsn - 5, holdFrom: lsn, line: lsn } : { kind: "line", threadId: R, lsn }, [], [{ threadId: R, from, to: from }]));
  }
  return f;
}
/** Per reader: the ids of the stored lines whose read is not `state`, parents and children apart. */
const notReading = (f: WritetimeFixture, state: string) => READERS.map(reader => f.db.prepare("SELECT t.thread_id AS thread,l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no ORDER BY l.lsn").all()
  .filter(row => denyLookup(f.db, { threadId: String(row.thread), lines: [{ messageId: String(row.id), author: "generated" }] }, reader).get(String(row.id))!.state !== state)
  .map(row => String(row.id)))
  .map(ids => ({ parents: ids.filter(id => id.startsWith("parent")).length, children: ids.filter(id => !id.startsWith("parent")).length }));

it("V3-W: 1,000 inheriting writes under a coalesced range leave no job and no pending row, with the marks of the drained queue", () => {
  const f = writes(1000, false);
  // forget C row (old :104/:108 withheld every child by its 'inherit' mark): every parent stays withheld, every child of a turn begun after
  // the range reads shown, the same for the three readers. MAIN-RULING n4:22652 (4), design :19-20 / :168;
  // prompt witness server/forget-next-prompt-1026-api.test.ts (a turn begun after the forget is never given its words)
  expect(notReading(f, "withheld")).toEqual(READERS.map(() => ({ parents: 0, children: 1000 })));
  expect(notReading(f, "shown")).toEqual(READERS.map(() => ({ parents: 40, children: 0 })));
});
it("V3-W (chained): a child resting on an earlier child's mark closes inline with the marks of a runner that drains after every write", () => {
  const f = writes(600, true);
  // forget C row (old :116-125 marked every line withheld): parents withheld, every chained child shown.
  // MAIN-RULING n4:22652 (4), design :19-20 / :168;
  // prompt witness server/forget-next-prompt-1026-api.test.ts (a turn begun after the forget is never given its words)
  expect(notReading(f, "withheld")).toEqual(READERS.map(() => ({ parents: 0, children: 600 })));
  expect(notReading(f, "shown")).toEqual(READERS.map(() => ({ parents: 40, children: 0 })));
});

/** 100 children written under the coalesced range: 40 lines, 20 turns, 40 sessions; in ONE transaction (`share`) or each in its own. */
function hundred(share = true): WritetimeFixture {
  const f = file();
  f.denyRange(T, 10, 100, -1).reply(T, "parent", 50, { turnLsn: 40 });
  for (let i = 0; i < 100; i++) f.reply(T, `c${i}`, 1000 + i * 10, { turnLsn: 995 + i * 10 });
  f.db.prepare("UPDATE memory_lsn SET next=5000 WHERE id=1").run();
  f.reply(T, "before", 500, { turnLsn: 490 }).reply(T, "between", 1505, { turnLsn: 1500 });
  const kid = (i: number): Parameters<typeof inheritMarks>[1] => i % 5 < 2 ? { kind: "session", session: { threadId: T, driverInstance: "driver", nativeSession: `s${i}` }, lsn: 1000 + i * 10 }
    : i % 5 === 4 ? { kind: "turn", threadId: T, lsn: 995 + i * 10, holdFrom: 1000 + i * 10, line: 1000 + i * 10 } : { kind: "line", threadId: T, lsn: 1000 + i * 10 };
  if (share) tx(f.db, () => { for (let i = 0; i < 100; i++) inheritMarks(f.db, kid(i), [], [{ threadId: T, from: 50, to: 50 }]); });
  else for (let i = 0; i < 100; i++) tx(f.db, () => inheritMarks(f.db, kid(i), [], [{ threadId: T, from: 50, to: 50 }]));
  f.db.prepare("UPDATE memory_lsn SET next=max(next,8000) WHERE id=1").run();
  f.reply(T, "after", 9000, { turnLsn: 8990 }); // a clean line of a turn begun after the transaction
  return f;
}
/** Per reader, every stored line's verdict (old :90). */
const verdictsOf = (f: WritetimeFixture) => READERS.map(reader => f.db.prepare("SELECT t.thread_id AS thread,l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no ORDER BY l.lsn").all()
  .map(row => `${String(row.id)}:${denyLookup(f.db, { threadId: String(row.thread), lines: [{ messageId: String(row.id), author: "generated" }] }, reader).get(String(row.id))!.state}`));
const child = (f: WritetimeFixture, id: string, reader = CONTENT) => denyLookup(f.db, { threadId: T, lines: [{ messageId: id, author: "generated" }] }, reader).get(id)!;
it("W-COALESCE: 100 children in one transaction give one job whose marks and holds are those of 100 jobs", () => {
  const one = hundred(), many = hundred(false);
  // old :177 (settled): every stored line reads the same for every reader whether the 100 children share one transaction or not
  // (a control kept from base: inheritMarks writes no row on this code, only the generation, so it cannot tell the two apart today; it
  //  catches a future per-transaction write that would)
  expect(verdictsOf(one)).toEqual(verdictsOf(many));
  expect(verdictsOf(one)[0].length).toBeGreaterThan(100);
  expect.soft(child(one, "after").state).toBe("shown");    // old :179
  // forget C row (old :169, :178 withheld). MAIN-RULING n4:22652 (4), design :19-20 / :168;
  // prompt witness server/forget-next-prompt-1026-api.test.ts (a turn begun after the forget is never given its words)
  expect.soft(child(one, "c2").state).toBe("shown");
});

for (const [name, reader] of [["content", CONTENT], ["audience member", MEMBER], ["audience owner", OWNER]] as const) {
  for (const order of [[1, 2], [2, 1]] as const) {
    it(`V5-OWN (${name}, revoke ${order[0]} closes first): a hold is released exactly when its own revoke finishes`, () => {
      const f = file();
      // the two windows of the old fixture were injected job + pending rows only (no deny row, no stored key): they hide nothing and
      // are deleted (MAIN-RULING :22476 term 3); the parent is denied by nothing
      f.reply(T, "parent", 50, { turnLsn: 40 }).reply(T, "c", 1000, { turnLsn: 990 });
      f.db.prepare("UPDATE memory_lsn SET next=2000 WHERE id=1").run();
      expect(child(f, "c", reader).state).toBe("shown");   // old :237
      tx(f.db, () => inheritMarks(f.db, { kind: "line", threadId: T, lsn: 1000 }, [], [{ threadId: T, from: 50, to: 50 }]));
      expect(child(f, "c", reader).state).toBe("shown");   // old :248 (settled, both revokes finished)
    });
  }
}
