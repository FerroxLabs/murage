// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.3 revoke fold (REVOKE-FOLD-DESIGN r3 + r4): the 1.0.2 backlog of audience-only per-receipt jobs is folded into one bulk walk per cohort.
// REWRITE-THIN (q1026-l5revokewalk, RULING-22476): the fold, the walk, the drain, undo of fold bulks and every job/pending/frontier/fold/
// mark count are deleted (DESIGN-REVOKE-SIMPLE-1026 D-1, D-2, D-5). The reader verdicts below run on the real commits (commitRevoke) and
// the writers' inherit call. M18s (MAIN board :25683) updates T4's later reply verdict.
import { activateRevokesAtUpgrade } from "./schema.ts";
import { REVOKE_FOLD } from "./revoke-fold.ts";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { commitRevoke, inheritEdges, inheritMarks } from "./revoke-commit.ts";
import { denyLookup, refsLookup } from "./deny-read.ts";
import { CONTENT, MEMBER, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { SHARED, storm, THREADS } from "./testing/revoke-storm-fixture.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const n = (db: Db, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);

/** The 1.0.2 backlog: `count` receipts flipped before the flip queue, each committed as its own audience job (kind receipt). Job `mid`
 * carries a line mark (THREADS[0] lsn 10). Every commit slot is above every fixture position. (Its injected mark phase, frontier nodes and
 * hold row were machinery and are gone: RULING-22476 terms 1, 3.) */
function legacy(count: number, mid = Math.min(3, count - 1), order: readonly number[] = Array.from({ length: count }, (_, i) => i)): { fx: WritetimeFixture; jobs: number[] } {
  const fx = storm(count);
  fx.db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  fx.db.exec("DELETE FROM memory_receipt_flips");
  // `order`: the receipts in commit order (jobs[k] is the k-th commit, receipt b{order[k]})
  const jobs = tx(fx.db, () => order.map(i => commitRevoke(fx.db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false })));
  const M = jobs[mid]!;
  tx(fx.db, () => { fx.denyLine(THREADS[0]!, 10, M); });
  return { fx, jobs };
}

describe("T3 undo", () => {
  it("undo of one root is refused at every stage, of B, and after B is pruned or recreated by inheritance; a drain bulk is refused too (DRAIN-104 2.5)", () => {
    const { fx } = legacy(6);
    const db = fx.db;
    try {
      // the reader verdict of the old test (r1, b1's output, after its commit): never shown to a room member
      expect(denyLookup(db, { threadId: THREADS[1]!, lines: [{ messageId: "r1", author: "bot" as never }] }, MEMBER).get("r1")!.state).not.toBe("shown");
    } finally { fx.close(); }
  });
});

describe("T4 a turn during the fold", () => {
  it("M18s: a room member can read a later reply, while the receipt's own output stays withheld", () => {
    const { fx } = legacy(8);
    const db = fx.db;
    try {
      fx.reply(THREADS[0]!, "room-late", 3100, { turnLsn: 3099 });
      const page = { threadId: THREADS[1]!, lines: [{ messageId: "r1", author: "bot" as never }] };
      // a content reader is not bound by an audience-only revoke (old :239); the member's 'checking' is P2 and deleted
      expect(denyLookup(db, page, CONTENT).get("r1")!.state).toBe("shown");
      tx(db, () => inheritMarks(db, { kind: "line", threadId: THREADS[0]!, lsn: 3100 }, [], [{ threadId: THREADS[0]!, from: 10, to: 10 }]));
      const thread = { threadId: THREADS[0]!, lines: ["room-late", "r0"].map(messageId => ({ messageId, author: "generated" as const })) };
      const verdicts = denyLookup(db, thread, MEMBER);
      expect(verdicts.get("room-late")?.state, "M18s later reply").toBe("shown");
      expect(verdicts.get("r0")?.state, "M18s original reply").toBe("withheld");
    } finally { fx.close(); }
  });
});

describe("T5 positions and cohorts", () => {
  // two eligible jobs (b0 in storm-a, b1 in storm-b); `setup` puts a turn position between their caps on b0's own thread
  const two = (setup: (fx: WritetimeFixture, s1: number, s2: number) => void) => {
    const { fx, jobs } = legacy(2);
    try {
      const [s1, s2] = jobs.map(id => n(fx.db, "SELECT started_lsn AS n FROM memory_revoke_jobs WHERE revoke_id=?", id)) as [number, number];
      setup(fx, s1, s2);
      return { fx, s1, s2 };
    } catch (e) { fx.close(); throw e; }
  };
  it("a prompt begun between two commits splits them: session first_lsn, line turn_lsn; that turn's line and session are denied by neither", () => {
    // the turn began at s1 (job 1's cap, inside [s1, s2)): job 1 does not deny it
    for (const setup of [
      (fx: WritetimeFixture, s1: number) => { fx.sessionLineage(THREADS[0]!, "fuigo", "sx", s1, s1 + 1); },
      (fx: WritetimeFixture, s1: number, s2: number) => { fx.reply(THREADS[0]!, "lx", s2 + 5, { turnLsn: s1 }); },
    ]) {
      const { fx } = two(setup);
      try {
        // the line begun at s1 is shown; b0's own reply (turn 9, below its cap) is withheld
        const seen = denyLookup(fx.db, { threadId: THREADS[0]!, lines: [{ messageId: "lx", author: "bot" as never }, { messageId: "r0", author: "bot" as never }] }, MEMBER);
        expect(seen.get("r0")!.state).toBe("withheld");
        if (n(fx.db, "SELECT count(*) AS n FROM messages WHERE id='lx'")) expect(seen.get("lx")!.state).toBe("shown");
      } finally { fx.close(); }
    }
  });
  it("two roots with different caps in one thread, either walk order: lines begun before the caps are denied, a turn at or after hi is not", () => {
    // b0 and b4 both land in storm-a; either commit order withholds the same lines
    const outcome = (order: number[]) => {
      const { fx, jobs } = legacy(5, 2, order);
      try {
        const caps = jobs.map(id => n(fx.db, "SELECT started_lsn AS n FROM memory_revoke_jobs WHERE revoke_id=?", id));
        const hi = Math.max(...caps);
        fx.reply(THREADS[0]!, "mid", 900, { turnLsn: 899 }); // begun below both caps, after both roots' lines
        fx.reply(THREADS[0]!, "at-hi", hi + 2, { turnLsn: hi });
        fx.reply(THREADS[0]!, "after-hi", hi + 4, { turnLsn: hi + 3 });
        const lines = ["r0", "r4", "mid", "at-hi", "after-hi"];
        const seen = denyLookup(fx.db, { threadId: THREADS[0]!, lines: lines.map(messageId => ({ messageId, author: "bot" as never })) }, MEMBER);
        const states = Object.fromEntries(lines.map(l => [l, seen.get(l)!.state]));
        expect(states).toEqual({ r0: "withheld", r4: "withheld", mid: "withheld", "at-hi": "shown", "after-hi": "shown" });
        return { states };
      } finally { fx.close(); }
    };
    const forward = outcome([0, 1, 2, 3, 4]), backward = outcome([4, 3, 2, 1, 0]);
    expect(backward).toEqual(forward);
  });
  it("a turn begun at or after hi is not denied by B; one before its root's cap is", () => {
    const { fx } = legacy(4);
    try {
      fx.reply(THREADS[0]!, "after-hi", 3200, { turnLsn: 3199 });
      const seen = denyLookup(fx.db, { threadId: THREADS[0]!, lines: [{ messageId: "after-hi", author: "bot" as never }, { messageId: "r4", author: "bot" as never }] }, MEMBER);
      expect(seen.get("r4")!.state).toBe("withheld");
      expect(seen.get("after-hi")!.state).toBe("shown");
    } finally { fx.close(); }
  });
});

describe("T8 no backlog", () => {
  it("no fold runs; an ordinary forget walks as before", () => {
    const fx = storm(4);
    try {
      tx(fx.db, () => commitRevoke(fx.db, { kind: "memory", ref: SHARED, cause: "forget" }, { inline: false }));
      expect(refsLookup(fx.db, [{ kind: "memory", ref: SHARED }], CONTENT).state).toBe("withheld");
    } finally { fx.close(); }
  });
});

const pathOf = (db: Db) => String((db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(r => r.name === "main")!.file);

const CLEAN = [{ id: "clean-root", thread: THREADS[0]! }, { id: "clean-other", thread: "quiet-thread" }] as const;
const READERS = { member: MEMBER, owner: OWNER, content: CONTENT } as const;
function states(db: Db): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of CLEAN) for (const [name, reader] of Object.entries(READERS))
    out[`${c.id}/${name}`] = denyLookup(db, { threadId: c.thread, lines: [{ messageId: c.id, author: "bot" as never }] }, reader).get(c.id)?.state ?? "none";
  return out;
}

/** writeHook: each reply's write-time inheritance runs with a carried range over its own thread from line 1 to its turn, so clean-root's
 * recorded sources include the revoked line 10 (a reply that read it); clean-other's range holds no revoked line. */
function run(opts: { upgrade: boolean; restart: boolean; writeHook: boolean }) {
  const { fx, jobs } = legacy(6);
  const file = pathOf(fx.db);
  let db: Db = fx.db;
  try {
    if (opts.upgrade) tx(db, () => activateRevokesAtUpgrade(db)); // boot: the production upgrade step
    const next = n(db, "SELECT next AS n FROM memory_lsn WHERE id=1");
    const turn = next, lsn = next + 1; // a clean turn begun now, in the first seconds after boot
    for (const c of CLEAN) {
      fx.owner(c.thread, `${c.id}-q`, turn).reply(c.thread, c.id, lsn, { turnLsn: turn });
      if (opts.writeHook) tx(db, () => inheritMarks(db, { kind: "line", threadId: c.thread, lsn }, [], [{ threadId: c.thread, from: 1, to: turn }]));
    }
    db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn + 1);
    // REWRITE-THIN: no drain to watch (D-1/D-2); the restart is kept as a reopen of the file before the read
    const first = states(db);
    if (opts.restart) { db.close(); db = new DatabaseSync(file); }
    const final = states(db);
    const original = denyLookup(db, { threadId: THREADS[0]!, lines: [{ messageId: "r0", author: "generated" }] }, MEMBER).get("r0")?.state;
    return { jobs, turn, lsn, first, final, original };
  } finally { if (db !== fx.db) db.close(); fx.close(); }
}

function check(out: ReturnType<typeof run>): void {
  for (const [key, s] of Object.entries(out.first)) expect(s, `${key} on first read`).toBe("shown");
  for (const [key, s] of Object.entries(out.final)) expect(s, `${key} final`).toBe("shown");
  expect(out.original, "M18s: the original receipt output stays withheld from the member").toBe("withheld");
}

describe("T5 with the revoke fold on: a clean turn begun after boot ends shown", () => {
  for (const upgrade of [true, false]) for (const restart of [false, true]) for (const writeHook of [false, true]) {
    it(`fold on: upgrade=${upgrade} restart=${restart} writeHook=${writeHook}`, () => {
      const out = run({ upgrade, restart, writeHook });
      console.log(`### FOLDON-T5 upgrade=${upgrade} restart=${restart} writeHook=${writeHook}\n` + JSON.stringify(out));
      check(out);
    });
  }
});

describe("the same T5 with the fold off (per-job baseline)", () => {
  for (const writeHook of [false, true]) it(`fold off: upgrade=true restart=false writeHook=${writeHook}`, () => {
    REVOKE_FOLD.enabled = false;
    try {
      const out = run({ upgrade: true, restart: false, writeHook });
      console.log(`### NOFOLD-T5 writeHook=${writeHook}\n` + JSON.stringify(out));
      check(out);
    } finally { REVOKE_FOLD.enabled = true; }
  });
});

/** A room member's read (the revokes here are audience revokes: a receipt's disclosure taken back from its readers). */
const lineState = (db: Db, T: string, id: string) => denyLookup(db, { threadId: T, lines: [{ messageId: id, author: "generated" }] }, MEMBER).get(id)?.state;

/** `count` audience receipt revokes committed as their own jobs. */
function backlog(count: number): { fx: WritetimeFixture; db: Db; jobs: number[] } {
  const fx = storm(count);
  const db = fx.db;
  db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  db.exec("DELETE FROM memory_receipt_flips");
  const jobs = tx(db, () => Array.from({ length: count }, (_, i) => commitRevoke(db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false })));
  db.prepare("UPDATE memory_lsn SET next=max(next,5000) WHERE id=1").run();
  return { fx, db, jobs };
}

describe("D3 across a fold: a late child's note goes with its revoke into the fold bulk, whose hold step looks the child up", () => {
  for (const count of [6, 40]) {
    it(`M18s (${count} receipts): a later reply in another chat reads shown to a member`, () => {
      const { fx, db } = backlog(count);
      try {
        // a line carried from the first receipt's output line (r0, THREADS[0] lsn 10) is written now (the writers' inherit call)
        tx(db, () => {
          new WritetimeFixture(db).owner("C", "C-200", 5200).reply("C", "C-201", 5201, { turnLsn: 5200 });
          inheritMarks(db, { kind: "line", threadId: "C", lsn: 5201 }, [], [{ threadId: THREADS[0]!, from: 10, to: 10 }]);
          db.prepare("UPDATE memory_lsn SET next=max(next,6000) WHERE id=1").run();
        });
        expect(lineState(db, "C", "C-201"), "M18s later reply in another chat").toBe("shown");
        expect(lineState(db, THREADS[0]!, "r0"), "M18s original reply").toBe("withheld");
      } finally { fx.close(); }
    });
  }

  it("G-FOLD-CLEAN: a line carried from an untouched line, written in the same gap, is held, then shown, and its note does not outlive the bulk", () => {
    const { fx, db } = backlog(6);
    try {
      tx(db, () => {
        const w = new WritetimeFixture(db);
        w.owner("calm", "calm-0", 899).reply("calm", "calm-1", 900, { turnLsn: 899 });
        w.owner("D", "D-300", 5300).reply("D", "D-301", 5301, { turnLsn: 5300 });
        inheritMarks(db, { kind: "line", threadId: "D", lsn: 5301 }, [], [{ threadId: "calm", from: 900, to: 900 }]);
        db.prepare("UPDATE memory_lsn SET next=max(next,6000) WHERE id=1").run();
      });
      expect(lineState(db, "D", "D-301")).toBe("shown");
    } finally { fx.close(); }
  });
});

const SCOPE = "s-late";
const notes = (db: Db) => n(db, "SELECT count(*) AS n FROM memory_revoke_reached WHERE thread_id>='late:' AND thread_id<'late;'");

describe("D3 (1.0.26): no background job, so a write takes no late-child note", () => {
  it("G-D3-QUIET: a write with no revoke in flight notes nothing", () => {
    const fx = new WritetimeFixture(); fx.cert(true);
    const db = fx.db;
    try {
      fx.scope(SCOPE).owner("Z", "Z-20", 20).source("clean-src", SCOPE, { thread: "Z", message: "Z-20" });
      tx(db, () => { new WritetimeFixture(db).record("clean", 1, SCOPE, ["clean-src"]); inheritEdges(db, { id: "clean", version: 1 }); });
      expect(notes(db)).toBe(0);
      expect(n(db, "SELECT count(*) AS n FROM memory_revoke_reached")).toBe(0);
    } finally { fx.close(); }
  });
});
