// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMAUDIT F4 (1.0.21): what one stored line costs the writer while revokes are queued, and what a long thread did to it.
// On f6ae52c670 the writer read the thread's lineage once or twice per queued job (LIMIT 257, no position), so a stored line cost
// (line writes x queued jobs) reads, and any thread with more than 256 generated lines before a cap overflowed that read: the new line
// was marked or held whatever its position, while the read rule (deny-read.ts) showed the very line it rests on.
// Every count below is a count of statements or rows, so it does not depend on the machine.
import { afterEach, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { denyLookup } from "./deny-read.ts";
import { inheritEdge, inheritMarks } from "./revoke-commit.ts";
import { LINEAGE_TURN } from "./schema.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { CONTENT, testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { stopMemoryRevocation(); for (const f of fixtures.splice(0)) f.close(); });

/** Jobs queued in the standing fixture (the owner's profile held 2,376; the read rule stops telling windows apart past 256 `*` rows). */
const QUEUE = 200;
const T = "long";

/** A file with the turn index, as a started server has it. */
function file(): WritetimeFixture {
  const f = new WritetimeFixture(); fixtures.push(f);
  count(f.db);
  f.db.exec(LINEAGE_TURN.sql);
  f.cert(true).ready(T, true);
  return f;
}
/** `n` lines of T at lsn first..first+n-1: generated, every one of a turn begun at `turnLsn`, or (null) owner lines. */
function lines(f: WritetimeFixture, n: number, first: number, turnLsn: number | null): void {
  f.db.prepare(`WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM c WHERE i<?)
    INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn) SELECT ?,?+i,'l'||(?+i),? FROM c`).run(n - 1, testThreadNo(f.db, T), first, first, turnLsn);
  f.db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(first + n);
}
/** A standing queue: QUEUE active revokes of lines in another thread, each with its `*` window (since 1, cap 101..100+QUEUE). */
function queue(f: WritetimeFixture, n = QUEUE): void {
  for (let r = 1; r <= n; r++) {
    f.job(r, 100 + r).pending("*", 1, r);
    f.db.prepare("UPDATE memory_revoke_jobs SET root=? WHERE revoke_id=?").run(JSON.stringify({ kind: "line", threadId: "elsewhere" }), r);
  }
}
interface Cost { statements: number; lineage: number; rows: number; generation: number }
const counting = new WeakMap<DatabaseSync, { cost: Cost | null }>();
/** Counts every statement the file runs while a measure is open. prepare is wrapped once per file, before the writer prepares anything,
 * so a statement the writer keeps (revoke-marker.ts st) is counted in whichever measure runs it. */
function count(db: DatabaseSync): void {
  const slot: { cost: Cost | null } = { cost: null };
  counting.set(db, slot);
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const statement = prepare(sql);
    const methods = statement as unknown as Record<"get" | "all" | "run", (...args: unknown[]) => unknown>;
    for (const name of ["get", "all", "run"] as const) {
      const run = methods[name].bind(statement);
      methods[name] = (...args: unknown[]) => {
        if (slot.cost) { slot.cost.statements++; if (/\bmemory_line_lineage\b/.test(sql)) slot.cost.lineage++; }
        return run(...args);
      };
    }
    return statement;
  };
}
/** Runs `work` in one transaction and counts what it executed: statements, statements over memory_line_lineage, rows changed (triggers
 * included) and deny_generation bumps. */
function measure(f: WritetimeFixture, work: (db: DatabaseSync) => void): Cost {
  const cost: Cost = { statements: 0, lineage: 0, rows: 0, generation: 0 };
  const slot = counting.get(f.db)!;
  const changes = () => Number(f.db.prepare("SELECT total_changes() AS n").get()!.n);
  const generation = f.generation(), before = changes();
  f.db.exec("BEGIN");
  slot.cost = cost;
  try { work(f.db); slot.cost = null; f.db.exec("COMMIT"); }
  catch (error) { slot.cost = null; f.db.exec("ROLLBACK"); throw error; }
  cost.rows = changes() - before;
  cost.generation = f.generation() - generation;
  return cost;
}
const verdict = (f: WritetimeFixture, id: string) => denyLookup(f.db, { threadId: T, lines: [{ messageId: id, author: "generated" }] }, CONTENT).get(id)!;
const denyRows = (f: WritetimeFixture, lsn: number, thread = T) => Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE thread_id=? AND lsn=?").get(thread, lsn)!.n);
const holdRows = (f: WritetimeFixture, lsn: number, thread = T) => Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id=? AND since_lsn=?").get(thread, lsn)!.n);

it("a captured line under a standing queue reads its lineage a fixed number of times, not once per queued job", () => {
  const cost = (jobs: number) => {
    const f = file();
    queue(f, jobs);
    lines(f, 300, 1000, 900);                       // a long thread, every turn begun after every cap
    f.reply(T, "said", 2000, { turnLsn: 1900 });    // the line being captured
    f.db.prepare("UPDATE memory_lsn SET next=3000 WHERE id=1").run();
    // capture.ts: the source captured from a stored line inherits that one line's marks (a one-row range)
    const c = measure(f, db => inheritEdge(db, { kind: "source", id: "message:long:said" }, { threadId: T, messageId: "said" }));
    expect(verdict(f, "said")).toEqual({ state: "shown" });
    return c;
  };
  const none = cost(0), standing = cost(QUEUE);
  console.log(`MEASURED mem-f4 capture of one line, ${QUEUE} queued jobs: ${JSON.stringify(standing)}; no queue: ${JSON.stringify(none)}`);
  // nothing rests on a revoked line: no row, no generation, and the lineage reads do not grow with the queue
  expect(standing.rows).toBe(0);
  expect(standing.generation).toBe(0);
  expect(standing.lineage).toBeLessThanOrEqual(none.lineage + 2);
  expect(standing.statements).toBeLessThanOrEqual(none.statements + 4);
});

it("a thread over 256 lines does not hold a new line that rests on a line outside every window", () => {
  const f = file();
  queue(f);
  lines(f, 300, 10, 5);                             // 300 generated lines of turns begun BEFORE every cap: inside the windows
  f.reply(T, "clean", 2000, { turnLsn: 1900 });     // the parent: its turn began after every cap, so no window holds it
  f.reply(T, "child", 2500, { turnLsn: 2400 });
  f.db.prepare("UPDATE memory_lsn SET next=3000 WHERE id=1").run();
  expect(verdict(f, "clean")).toEqual({ state: "shown" });
  const c = measure(f, db => inheritMarks(db, { kind: "line", threadId: T, lsn: 2500 }, [], [{ threadId: T, from: 2000, to: 2000 }]));
  console.log(`MEASURED mem-f4 long thread, clean parent, ${QUEUE} queued jobs: ${JSON.stringify(c)}`);
  // write-time agrees with read-time: the parent reads shown, so the child is neither held nor marked
  expect(holdRows(f, 2500)).toBe(0);
  expect(denyRows(f, 2500)).toBe(0);
  expect(verdict(f, "child")).toEqual({ state: "shown" });
  expect(c.rows).toBe(0);
  expect(c.generation).toBe(0);
  expect(c.lineage).toBeLessThanOrEqual(2);
});

it("a thread over 256 lines does not deny a new line that rests on a line outside every range", () => {
  const f = file();
  f.job(1, 600, "done").denyRange(T, 500, 600, 1);  // a finished forget: lines after 500 of turns begun before 600
  lines(f, 300, 10, 5);                             // 300 generated lines before the range's start (their turns began before its end)
  f.reply(T, "clean", 2000, { turnLsn: 1900 });     // after the range's start, of a turn begun after its end: outside it
  f.reply(T, "child", 2500, { turnLsn: 2400 });
  f.db.prepare("UPDATE memory_lsn SET next=3000 WHERE id=1").run();
  expect(verdict(f, "clean")).toEqual({ state: "shown" });
  const c = measure(f, db => inheritMarks(db, { kind: "line", threadId: T, lsn: 2500 }, [], [{ threadId: T, from: 2000, to: 2000 }]));
  expect(denyRows(f, 2500)).toBe(0);
  expect(verdict(f, "child")).toEqual({ state: "shown" });
  expect(f.db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=1").get()!.state).toBe("done"); // the forget is not reopened
  expect(c.rows).toBe(0);
  expect(c.generation).toBe(0);
});

// REWRITE-THIN (q1026-l5revokewalk, MAIN-RULING :22476): below, the window/hold rows (injected job + pending rows only, no deny row:
// term 3), the deny-point and hold counts and the 'checking' reads (P2) are deleted (DESIGN-REVOKE-SIMPLE-1026 D-4, D-5); the reader
// verdicts are kept with the old test's own values. Deleted whole (no reader verdict left): the window tests "reads its windows
// aggregated", "held by a window over no stored line", "holds on an owner line only inside a window", "when neither bounded read is
// whole", "write-time and read-time agree for every parent position" and "a carry that writes nothing" (SIMPLE witness:
// server/memory/revoke-simple-1026.test.ts W9; revoke-marker.test.ts "inheritance at write").
it("a line inside a range or a window still denies or holds its child at once, in a thread of any length", () => {
  const f = file();
  f.job(9, 600, "done").denyRange(T, 500, 600, 9);
  lines(f, 300, 10, 5);
  f.reply(T, "in-range", 700, { turnLsn: 550 });    // after 500, turn begun before 600: denied
  f.reply(T, "c1", 2500, { turnLsn: 2400 });
  f.db.prepare("UPDATE memory_lsn SET next=3000 WHERE id=1").run();
  expect(verdict(f, "in-range")).toMatchObject({ state: "withheld", reason: "deny-range" });
  const denied = measure(f, db => inheritMarks(db, { kind: "line", threadId: T, lsn: 2500 }, [], [{ threadId: T, from: 700, to: 700 }]));
  expect.soft(denied.generation).toBe(1);           // a denied parent: every fence looks again (DESIGN-REVOKE-SIMPLE-1026 :164-166)
  // forget C row (old :153 withheld by the inherit mark, D-5). MAIN-RULING n4:22652 (4), design :19-20 / :168;
  // prompt witness server/forget-next-prompt-1026-api.test.ts (a turn begun after the forget is never given its words)
  expect.soft(verdict(f, "c1").state).toBe("shown");
});

/** A carried run of more than 256 lines: T's lines 1000..1299 (turns begun at 900), carried as [50, 2000] by a child at 6500. */
function longRun(setup: (f: WritetimeFixture) => void): { f: WritetimeFixture; cost: Cost } {
  const f = file();
  lines(f, 300, 1000, 900);
  setup(f);
  f.reply(T, "child", 6500, { turnLsn: 6400 });
  f.db.prepare("UPDATE memory_lsn SET next=7000 WHERE id=1").run();
  return { f, cost: measure(f, db => inheritMarks(db, { kind: "line", threadId: T, lsn: 6500 }, [], [{ threadId: T, from: 50, to: 2000 }])) };
}

it("a run of more than 256 lines is denied by a range only when a line of it is inside the range", () => {
  // a finished forget: lines after 5 of turns begun before 600
  const range = (f: WritetimeFixture) => f.job(1, 600, "done").denyRange(T, 5, 600, 1);
  const clean = longRun(range);
  expect.soft(clean.cost.generation).toBe(0);         // old :227
  // a denied line past the 257th row of the run (1500, turn begun at 550)
  const denied = longRun(f => { range(f); f.reply(T, "late", 1500, { turnLsn: 550 }); });
  expect.soft(verdict(denied.f, "late")).toMatchObject({ state: "withheld", reason: "deny-range" }); // old :230
  // forget C row (old :232 withheld by the inherit mark, D-5). MAIN-RULING n4:22652 (4), design :19-20 / :168;
  // prompt witness server/forget-next-prompt-1026-api.test.ts (a turn begun after the forget is never given its words)
  expect.soft(verdict(denied.f, "child").state).toBe("shown");
});

it("a short run that starts before a range's start is denied only by a line after that start", () => {
  const world = (turnOfLate: number) => {
    const f = file();
    f.job(1, 600, "done").denyRange(T, 800, 600, 1);
    f.reply(T, "early", 700, { turnLsn: 550 });      // before the range's start: the read rule shows it
    f.reply(T, "late", 900, { turnLsn: turnOfLate });
    f.reply(T, "child", 2500, { turnLsn: 2400 });
    f.db.prepare("UPDATE memory_lsn SET next=3000 WHERE id=1").run();
    expect(verdict(f, "early")).toEqual({ state: "shown" });
    f.db.exec("BEGIN");
    inheritMarks(f.db, { kind: "line", threadId: T, lsn: 2500 }, [], [{ threadId: T, from: 700, to: 900 }]);
    f.db.exec("COMMIT");
    return verdict(f, "late").state;
  };
  expect(world(850)).toBe("shown");    // old :252
  expect(world(550)).toBe("withheld"); // old :253
});
