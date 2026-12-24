// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELETION-DRAIN-V2 Option B (1.0.4) T3 and 2.4 writeRange (the larger cap is kept). 1.0.26 (DESIGN-REVOKE-SIMPLE-1026, MAIN-RULING :18060 (3)):
// the T3 rows now assert what a conversation deletion promises (its own lines and receipt, inside the request) and that a child in another
// chat is NOT PROMISED (S1); the walk paths they once drove are gone.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as marker from "./revoke-marker.ts";
import * as commit from "./revoke-commit.ts";
import { denyLookup } from "./deny-read.ts";
import { CARRY_CHILD_CODE, lineChildRef, turnChildRef } from "./lineage-types.ts";
import { CONTENT, MEMBER, testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const slice = (db: Db, rows = 256) => tx(db, () => marker.markerSlice(db, rows, Number.POSITIVE_INFINITY, null));
const drainAll = (db: Db, rows = 256) => { for (let k = 0; k < 200_000; k++) if (!slice(db, rows)) return k; throw new Error("unbounded"); };
const n = (db: Db, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);
const verdict = (db: Db, T: string, id: string, author: "owner" | "generated" = "generated") => denyLookup(db, { threadId: T, lines: [{ messageId: id, author }] }, CONTENT).get(id)!.state;
const jobRow = (db: Db, id: number) => db.prepare("SELECT state,phase,started_lsn FROM memory_revoke_jobs WHERE revoke_id=?").get(id) as { state: string; phase: string; started_lsn: number } | undefined;

function carry(db: Db, P: string, from: number, to: number, child: { line: [string, number] } | { turn: [string, number] }): void {
  const row = "line" in child ? [CARRY_CHILD_CODE.line, lineChildRef(child.line[1]), testThreadNo(db, child.line[0])] : [CARRY_CHILD_CODE.turn, turnChildRef(child.turn[1]), testThreadNo(db, child.turn[0])];
  db.prepare("INSERT OR IGNORE INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,?,?,?)").run(testThreadNo(db, P), to, from, row[0]!, row[1]!, row[2]!);
}

beforeEach(() => { marker.setScopeFlowEdgesRecorded(true); });
afterEach(() => { marker.setScopeFlowEdgesRecorded(true); });
const maxJob = (db: Db) => n(db, "SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs");
const jobsAbove = (db: Db, id: number) => db.prepare("SELECT revoke_id,kind,state FROM memory_revoke_jobs WHERE revoke_id>? ORDER BY revoke_id").all(id) as Array<{ revoke_id: number; kind: string; state: string }>;
const marksOf = (db: Db, T: string, lsn: number) => (db.prepare("SELECT DISTINCT revoke_id AS r FROM memory_deny_point WHERE thread_id=? AND lsn=? ORDER BY revoke_id").all(T, lsn) as Array<{ r: number }>).map(row => Number(row.r));
const active = (db: Db) => n(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing')");

// DESIGN-REVOKE-SIMPLE-1026 P1 (:16-22, "the deleted chat"), S1 (:273) / NOT PROMISED (:30-32), rule T (:281); MAIN-RULING :18060 (3):
// deleting T hides T's own lines and its receipt row inside the request; a reply or late turn in another chat that carried a line of T is
// not chased. The 1.0.25 walk rows (active-mark / done-retained / done-pruned job paths, a restart mid-drain, the 1.0.3 downgrade drain,
// "opens ONE inherit walk") are deleted with the walk (D-1/D-2/D-5).
describe("T3 (1.0.26): deleting a conversation withholds its own lines and receipt at once; a child in another chat is NOT PROMISED (S1)", () => {
  // T (deleted) carried its reply 2 into T2's reply 11; later T2's turn at head 200 quotes line 11 (its prompt carried [11, 11]) and
  // replies at 201; a clean turn at 300 / 301 follows. 201 rests on the deleted conversation; 301 does not.
  function store(): { fx: WritetimeFixture; db: Db } {
    const fx = new WritetimeFixture(); fx.cert(true);
    const db = fx.db;
    fx.owner("T", "T-1", 1).reply("T", "T-2", 2, { turnLsn: 1 }).owner("T", "T-3", 3).reply("T", "T-4", 4, { turnLsn: 3 });
    fx.owner("T2", "T2-10", 10).reply("T2", "T2-11", 11, { turnLsn: 10 });
    fx.owner("T3", "T3-20", 20).reply("T3", "T3-21", 21, { turnLsn: 20 });
    carry(db, "T", 2, 2, { line: ["T2", 11] });
    db.prepare("UPDATE memory_lsn SET next=100 WHERE id=1").run();
    return { fx, db };
  }
  type Shape = "turn" | "patched" | "line";
  /** The late turn in T2 as lineage-write.ts writes it: the reply row, the turn's carry from [11, 11], then inheritMarks for the turn
   * (`turn`: a fresh output, holdFrom; `patched`: a reply patched in place, no holdFrom, the line's own lsn; `line`: the reply itself
   * carries [11, 11] as a line child). */
  function lateTurn(db: Db, shape: Shape = "turn"): void {
    tx(db, () => {
      db.prepare("UPDATE memory_lsn SET next=max(next,200) WHERE id=1").run();
      const fx = new WritetimeFixture(db);
      fx.owner("T2", "T2-200", 200).reply("T2", "T2-201", 201, { turnLsn: 200 });
      if (shape === "line") {
        carry(db, "T2", 11, 11, { line: ["T2", 201] });
        commit.inheritMarks(db, { kind: "line", threadId: "T2", lsn: 201 }, [], [{ threadId: "T2", from: 11, to: 11 }]);
      } else {
        carry(db, "T2", 11, 11, { turn: ["T2", 200] });
        commit.inheritMarks(db, { kind: "turn", threadId: "T2", lsn: 200, line: 201, ...(shape === "turn" ? { holdFrom: 201 } : {}) }, [], [{ threadId: "T2", from: 11, to: 11 }]);
      }
    });
    tx(db, () => {
      db.prepare("UPDATE memory_lsn SET next=max(next,300) WHERE id=1").run();
      const fx = new WritetimeFixture(db);
      fx.owner("T2", "T2-300", 300).reply("T2", "T2-301", 301, { turnLsn: 300 });
    });
  }
  /** The deletion of T as the owner's request makes it (the walk left to no one: 1.0.26 has none). */
  function deleteT(db: Db): number {
    const J = tx(db, () => commit.commitRevoke(db, { kind: "thread", threadId: "T", cause: "delete-conversation" }, { inline: false }));
    expect(J).toBeGreaterThan(0);
    return J;
  }
  /** P1 "the deleted chat": T's own lines and the deletion's receipt row (a line row at FIRST_LSN under J, capture.ts reads it back). */
  const ownWithheld = (db: Db, J: number) => {
    for (const [id, author] of [["T-1", "owner"], ["T-2", "generated"], ["T-3", "owner"], ["T-4", "generated"]] as const) expect(verdict(db, "T", id, author), `P1: T's own line ${id}`).toBe("withheld");
    expect(n(db, "SELECT count(*) AS n FROM memory_deny_point WHERE thread_id='T' AND lsn=? AND revoke_id=?", Number.MIN_SAFE_INTEGER, J), "P1: the deletion's receipt row").toBe(1);
  };
  /** NOT PROMISED (S1): what another chat derived from T is not chased; the clean lines stay shown. */
  const notPromised = (db: Db, late = true) => {
    expect(verdict(db, "T2", "T2-11"), "NOT PROMISED (S1): T2's reply carrying T's line 2").toBe("shown");
    if (late) expect(verdict(db, "T2", "T2-201"), "NOT PROMISED (S1): the late T2 child of T").toBe("shown");
    if (late) expect(verdict(db, "T2", "T2-301")).toBe("shown");
    expect(verdict(db, "T3", "T3-21")).toBe("shown");
  };
  const nothingOwed = (db: Db, J: number) => {
    expect(jobRow(db, J)?.state ?? "done", "the deletion's job ends at the commit").toBe("done");
    expect(active(db), "no job is left active").toBe(0);
    expect(n(db, "SELECT count(*) AS n FROM memory_deny_pending"), "no pending window").toBe(0);
  };
  for (const shape of ["turn", "patched", "line"] as const) {
    it(`${shape} child: T's own lines and receipt are withheld from the commit, nothing is owed; 11 and the late 201 in T2 are NOT PROMISED (shown), 301 shown`, () => {
      const { fx, db } = store();
      try {
        const J = deleteT(db);
        ownWithheld(db, J);
        nothingOwed(db, J);
        notPromised(db, false);
        const top = maxJob(db);
        lateTurn(db, shape);
        expect(jobsAbove(db, top), "the late write opens no job (P3)").toEqual([]);
        nothingOwed(db, J);
        notPromised(db);
        expect(drainAll(db), "nothing is left for a runner").toBe(0);
        ownWithheld(db, J);
        notPromised(db);
      } finally { fx.close(); }
    });
  }
  it("a restart (the file reopened after the late write) changes nothing: T's own lines withheld, T2 NOT PROMISED, nothing owed", () => {
    const { fx, db } = store();
    const file = (db as unknown as { location(): string }).location();
    try {
      const J = deleteT(db);
      lateTurn(db);
      db.close();
      const again = new DatabaseSync(file);
      try { ownWithheld(again, J); notPromised(again); nothingOwed(again, J); expect(drainAll(again)).toBe(0); } finally { again.close(); }
    } finally { fx.close(); }
  });
  // Astra r4 residual (T's whole prefix), Astra r5 (owner line T-1 alone) and Grok r2 (mid-thread owner line T-3, a point range): 1.0.25
  // withheld the T2 child through a reopened or fresh inherit walk; 1.0.26 keeps the P1 facts these rows guarded (T's own lines and the
  // deletion's receipt row, also after T's range rows coalesce into revoke -1). D1 (Sean, 10 December; MAIN r443): the late child rests on a line of a
  // DELETED chat, so it takes one audience-only kept-reply mark, under one revoke finished in the same transaction; its content stays shown.
  for (const [name, from, to] of [["Astra r4 whole prefix", Number.MIN_SAFE_INTEGER, 4], ["Astra r5 owner line T-1", Number.MIN_SAFE_INTEGER, 1], ["Grok r2 mid-thread owner line T-3", 3, 3]] as const) for (const coalesced of [false, true]) {
    it(`${name}: a late T2 turn carrying it takes one kept-reply mark and owes nothing, T's own lines and receipt stay withheld${coalesced ? " after coalescing" : ""}`, () => {
      const { fx, db } = store();
      try {
        const J = deleteT(db);
        if (coalesced) {
          tx(db, () => { for (let k = 1; k < 64; k++) marker.writeRange(db, 100_000 + k, "T", 1000 + k, 2000 + k, "forget"); });
          // DESIGN-S2REST-1026 FWD: the 64th range write merges no content-class row; each forget keeps its own row
          expect(n(db, "SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T' AND revoke_id=-1")).toBe(0);
          expect(n(db, "SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T'")).toBeGreaterThanOrEqual(64);
        }
        const top = maxJob(db);
        tx(db, () => {
          db.prepare("UPDATE memory_lsn SET next=max(next,200) WHERE id=1").run();
          new WritetimeFixture(db).owner("T2", "T2-200", 200).reply("T2", "T2-201", 201, { turnLsn: 200 });
          carry(db, "T", from, to, { turn: ["T2", 200] });
          commit.inheritMarks(db, { kind: "turn", threadId: "T2", lsn: 200, line: 201, holdFrom: 201 }, [], [{ threadId: "T", from, to }]);
        });
        const opened = jobsAbove(db, top);
        expect(opened.map(job => [job.kind, job.state]), "exactly one revoke, finished with the write; no walk opens (P3)").toEqual([["bulk", "done"]]);
        expect(marksOf(db, "T2", 201), "the child's one mark").toEqual([opened[0]!.revoke_id]);
        expect(n(db, "SELECT count(*) AS n FROM memory_revoke_audience WHERE revoke_id=?", opened[0]!.revoke_id), "it is audience-only").toBe(1);
        expect(denyLookup(db, { threadId: "T2", lines: [{ messageId: "T2-201", author: "generated" }] }, MEMBER).get("T2-201")!.state, "D1: another reader").toBe("withheld");
        ownWithheld(db, J);
        nothingOwed(db, J);
        expect(verdict(db, "T2", "T2-201"), "the owner's content verdict of the late T2 child").toBe("shown");
      } finally { fx.close(); }
    });
  }
});

describe("T4: writeRange is monotone (2.4)", () => {
  it("a second unbounded write at the same (revoke, thread, from) keeps the larger cap; a bounded write keeps its own", () => {
    const fx = new WritetimeFixture(); fx.cert(true);
    const db = fx.db;
    try {
      const until = () => Number((db.prepare("SELECT until_turn_lsn AS u FROM memory_deny_range WHERE revoke_id=7 AND thread_id='T' AND from_lsn=5").get() as { u: number }).u);
      tx(db, () => marker.writeRange(db, 7, "T", 5, 50, "thread-delete"));
      expect(until()).toBe(50);
      tx(db, () => marker.writeRange(db, 7, "T", 5, 30, "thread-delete"));
      expect(until()).toBe(50);
      tx(db, () => marker.writeRange(db, 7, "T", 5, 80, "thread-delete"));
      expect(until()).toBe(80);
      tx(db, () => marker.writeRange(db, 7, "T", 5, 20, "forget" + marker.BOUNDED_RANGE));
      expect(until()).toBe(20);
      tx(db, () => marker.writeRange(db, 7, "T", 5, 90, "thread-delete"));
      expect(until()).toBe(20); // a proven bound is never widened (the base's rule)
      expect(n(db, "SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T'")).toBe(1);
    } finally { fx.close(); }
  });
});
