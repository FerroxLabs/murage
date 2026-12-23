// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the walk's per-slice reads + these witnesses = q1024-catchupwork; the start's catch-up = q1024-revokecatchup; the orphan look =
// q1024-orphanprobe; walker, cover and pace (revoke-marker.ts, revoke-budget.ts) = their 1.0.3-1.0.23 lanes; ruling = MAIN n4:11163.
// The one-time revoke walk owed at a start is duty-cycled (8 ms slices, pause 3 x slice): what it finishes in a minute is what its
// statements cost. Three of them read far more than they returned on the owner's store (profile: q1024-catchupwork-r2/prof):
//   LINE    rangeReached's lineage read, asked once per carry and capture row. Nearly every row rests on ONE parent line, but the range
//           statement is planned through memory_line_lineage_turn and reads every earlier-turn line of the thread (a third of the walk)
//   SCHEMA  optionalIndexReady: a scan of sqlite_schema twice a slice
//   FLOW    the oldest narrowing job: a walk of the whole job table once a slice to learn that none is narrowing
//   FOLD    rangeNode's late-floor read, once per range node: the bulk's whole member list read again to test a handful of range rows
// All four are always on (MAIN n4:11256): there is no switch, and SHIPPED pins that the module exports none. No pace, pause, slice or row
// cap is changed. Every row drives the real runner (runner.wakeMemoryRevocation, as index.ts wakes it at
// listen with `catchup: true`) on a real file whose handle is opened as database.ts opens the server's. The only instrument is a counter
// on the handle's own prepared statements (each runs unchanged), so the same file runs on the pre-fix base. The store is seeded through
// a second connection, so no statement of the walk is prepared on the runner's handle before the counter is on it.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { instrumentDatabase, observeConnection, rawConnection } from "../io-budget.ts";
import { detachMemoryWake, installMemoryWake } from "./wake.ts";
import { CARRY_CHILD_CODE } from "./lineage-types.ts";
import * as runner from "./memory-revocation.ts";
import * as budget from "./revoke-budget.ts";
import * as marker from "./revoke-marker.ts";
import { REVOKE_JOB_STATE, REVOKE_MARK_CAP } from "./schema.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";

const RANGE_READ = /^SELECT 1 AS x FROM memory_line_lineage WHERE thread_no=\? AND lsn>=\? AND lsn<=\? AND turn_lsn IS NOT NULL/;
const SCHEMA_READ = /^SELECT 1 FROM sqlite_schema WHERE type='index' AND name=\?/;
const FLOW_SCAN = /^SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY revoke_id LIMIT 1$/;
const WALKER_PICK = /FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_mark_cap /;
const LATE_FLOOR = /^SELECT max\(until_turn_lsn\) AS u FROM memory_deny_range .*memory_revoke_fold.*\?3\)\)$/;
const FLOW_SEEK = /^WITH RECURSIVE k\(kind\) AS \(SELECT min\(kind\) FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_state_kind_phase /;

let f: WritetimeFixture;
let release: (() => void) | null = null;
function openAsServer(): void {
  release = instrumentDatabase(f.db);
  const wake = installMemoryWake(f.db, rawConnection(f.db)!);
  expect({ installed: wake.installed, observed: wake.events ? observeConnection(f.db, wake.events) : false }, "the commit wake bus is on this handle").toEqual({ installed: true, observed: true });
}
const newProcess = () => { (runner as unknown as { resetRevokeCatchupForTest?: () => void }).resetRevokeCatchupForTest?.(); runner.resetMemoryRevocationStats(); budget.resetRevokeWriteBudget(); };
beforeEach(() => { newProcess(); f = new WritetimeFixture().cert(true); });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); runner.stopMemoryRevocation();
  observeConnection(f.db, null); detachMemoryWake(f.db); release?.(); release = null; f.close();
  budget.setRevokeBudgetClock(); budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats();
});
const all = (sql: string, ...args: Array<string | number>) => f.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
const count = (sql: string, ...args: Array<string | number>) => Number(Object.values(f.db.prepare(sql).get(...args) ?? { n: NaN })[0]);
const activeJobs = () => count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const pendingRows = () => count("SELECT count(*) AS n FROM memory_deny_pending") + count("SELECT count(*) AS n FROM memory_deny_pending_scope");
const slices = () => runner.memoryRevocationStats.slices;
const LISTEN = { busy: () => false, catchup: true } as Parameters<typeof runner.wakeMemoryRevocation>[1];

/** Counts the runs (get / all) of the handle's statements whose text matches. Each statement is the real one and runs unchanged. */
function counters<K extends string>(which: Record<K, RegExp>): Record<K, number> {
  const n = Object.fromEntries(Object.keys(which).map(key => [key, 0])) as Record<K, number>;
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    for (const key of Object.keys(which) as K[]) {
      if (!which[key].test(sql)) continue;
      const get = statement.get.bind(statement), every = statement.all.bind(statement);
      statement.get = ((...args: never[]) => { n[key]++; return get(...args); }) as typeof statement.get;
      statement.all = ((...args: never[]) => { n[key]++; return every(...args); }) as typeof statement.all;
    }
    return statement;
  }) as typeof f.db.prepare;
  return n;
}
/** Counts every prepare of a matching text on the handle, the ones that throw too (a statement naming an index the file cannot give it). */
function prepares(which: RegExp): { n: number } {
  const tried = { n: 0 }, prepare = f.db.prepare.bind(f.db);
  f.db.prepare = ((sql: string) => { if (which.test(sql)) tried.n++; return prepare(sql); }) as typeof f.db.prepare;
  return tried;
}
/** The texts of the handle's statements matching `which` that were run (get / all). Each statement is the real one and runs unchanged. */
function ranTexts(which: RegExp): Set<string> {
  const ran = new Set<string>();
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (which.test(sql)) {
      const get = statement.get.bind(statement), every = statement.all.bind(statement);
      statement.get = ((...args: never[]) => { ran.add(sql); return get(...args); }) as typeof statement.get;
      statement.all = ((...args: never[]) => { ran.add(sql); return every(...args); }) as typeof statement.all;
    }
    return statement;
  }) as typeof f.db.prepare;
  return ran;
}
/** The store's rows written through a second connection (closed again): the runner's handle has prepared nothing of the walk yet. */
function seedThroughAnotherConnection<T>(seed: (x: WritetimeFixture) => T): T {
  const other = new DatabaseSync(f.db.location()!);
  try { return seed(new WritetimeFixture(other)); } finally { other.close(); }
}
function listen(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  budget.setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
}
/** Steps the fake wall clock 4 ms at a time (the runner's shortest pause: at most a slice or two a step) until `until` holds. */
async function step(until: () => boolean, maxSteps: number): Promise<boolean> {
  for (let i = 0; i < maxSteps; i++) { if (until()) return true; await vi.advanceTimersByTimeAsync(4); }
  return until();
}
const drained = () => activeJobs() === 0 && pendingRows() === 0;

// ---- LINE: one thread whose owed revoke walks N carries and captures, each resting on one parent line of a known kind
const BIG = "big", ROOT = 100, N = 240, CAP = ROOT + N + 10, LATER = 12;
type Kind = "earlier" | "owner" | "later" | "none" | "edge-in" | "edge-out";
/** Parent line -> what it is. Reached by the revoke from ROOT: a generated line after ROOT whose turn began before the walk's cap. */
function parents(): Array<{ lsn: number; kind: Kind }> {
  const out: Array<{ lsn: number; kind: Kind }> = [];
  for (let i = 1; i <= N; i++) out.push({ lsn: ROOT + i, kind: i % 3 === 0 ? "owner" : "earlier" });
  out.push({ lsn: ROOT + N + 3, kind: "none" }, { lsn: ROOT + N + 4, kind: "none" });
  for (let i = 1; i <= LATER; i++) out.push({ lsn: CAP + i * 2, kind: "later" });
  // the edge of the walk's until (the job's cap): a turn begun one slot before it is reached, one begun at it is not
  out.push({ lsn: CAP + 1, kind: "edge-in" }, { lsn: CAP + 3, kind: "edge-out" });
  return out;
}
const kid = (lsn: number) => `kid-${lsn}`, cap = (lsn: number) => `cap-${lsn}`;
/** Carries that span more than one line: [first owner line .. the line before the later turns] holds earlier-turn lines though its last
 * line is not one (reached); the later turns' span holds none (not reached). */
const WIDE = [{ from: ROOT + 3, to: ROOT + N + 4, child: "kid-wide-in", reached: true }, { from: CAP + 2, to: CAP + LATER * 2, child: "kid-wide-out", reached: false }];
function seedBig(x: WritetimeFixture): void {
  x.db.exec("PRAGMA journal_mode=WAL");
  x.db.exec("BEGIN");
  const no = testThreadNo(x.db, BIG);
  x.reply(BIG, "root", ROOT, { turnLsn: ROOT - 1 });
  const carry = x.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,?,?,?)");
  const capture = x.db.prepare("INSERT INTO memory_line_capture(thread_no,lsn,source_id) VALUES(?,?,?)");
  for (const p of parents()) {
    if (p.kind === "earlier") x.reply(BIG, `m${p.lsn}`, p.lsn, { turnLsn: p.lsn - 1 });
    else if (p.kind === "owner") x.owner(BIG, `m${p.lsn}`, p.lsn);
    else if (p.kind === "later") x.reply(BIG, `m${p.lsn}`, p.lsn, { turnLsn: p.lsn - 1 });
    else if (p.kind === "edge-in") x.reply(BIG, `m${p.lsn}`, p.lsn, { turnLsn: CAP - 1 });
    else if (p.kind === "edge-out") x.reply(BIG, `m${p.lsn}`, p.lsn, { turnLsn: CAP });
    carry.run(no, p.lsn, p.lsn, CARRY_CHILD_CODE.line, "5", testThreadNo(x.db, kid(p.lsn)));
    // the captured source's own line is in another thread: a source reached is seen as that line's mark (its line node)
    x.reply(cap(p.lsn), "c", 7).source(`src-${p.lsn}`, "s-room", { thread: cap(p.lsn), message: "c" });
    capture.run(no, p.lsn, `src-${p.lsn}`);
  }
  for (const w of WIDE) carry.run(no, w.to, w.from, CARRY_CHILD_CODE.line, "5", testThreadNo(x.db, w.child));
  x.job(1, CAP).pending(BIG, 1, 1);
  x.db.prepare("UPDATE memory_revoke_jobs SET phase='mark' WHERE revoke_id=1").run();
  marker.enqueueNode(x.db, 1, { kind: "line", threadId: BIG, lsn: ROOT });
  x.db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(CAP + LATER * 2 + 10);
  x.db.exec("COMMIT");
}
const reached = (p: { kind: Kind }) => p.kind === "earlier" || p.kind === "edge-in";
const expectedKids = () => [...parents().filter(reached).map(p => kid(p.lsn)), ...WIDE.filter(w => w.reached).map(w => w.child)].sort();
const expectedSources = () => parents().filter(reached).map(p => cap(p.lsn)).sort();
const deniedKids = () => all("SELECT DISTINCT thread_id AS t FROM memory_deny_point WHERE revoke_id=1 AND thread_id LIKE 'kid-%' ORDER BY 1").map(row => String(row.t));
const deniedSources = () => all("SELECT DISTINCT thread_id AS t FROM memory_deny_point WHERE revoke_id=1 AND thread_id LIKE 'cap-%' ORDER BY 1").map(row => String(row.t));
/** The 1.0.23 verdict for a row resting on parent lines from..to, asked of the stored lineage by this file: the range statement the walk
 * ran for every row before (under the walk's until, the job's cap). */
const rangeVerdict = (from: number, to: number) => all("SELECT 1 AS reached FROM memory_line_lineage WHERE thread_no=? AND lsn>=? AND lsn<=? AND turn_lsn IS NOT NULL AND turn_lsn<? LIMIT 1", testThreadNo(f.db, BIG), Math.max(from, ROOT + 1), to, CAP).length > 0;
async function walkBig(): Promise<{ done: boolean; reads: number; kids: string[]; sources: string[] }> {
  seedThroughAnotherConnection(seedBig);
  openAsServer();
  const n = counters({ range: RANGE_READ });
  listen();
  const done = await step(drained, 60_000);
  return { done, reads: n.range, kids: deniedKids(), sources: deniedSources() };
}

it("LINE-READS a carry or capture on one parent line is not answered by the range statement over the thread's earlier turns", async () => {
  const walk = await walkBig();
  console.info(`CATCHUPWORK LINE-READS rangeReads=${walk.reads} rows=${parents().length * 2 + WIDE.length} wide=${WIDE.length} done=${walk.done}`);
  expect({ done: walk.done, kids: walk.kids.length > 0 }, "the walk ran to its end and followed carries").toEqual({ done: true, kids: true });
  expect(walk.reads, "runs of the range statement over the whole walk: only the carries that span more than one line").toBeLessThanOrEqual(WIDE.length);
});
it("LINE-SAME the lines reached are the generated lines of earlier turns, by carry and by capture, and a span is still read as a span", async () => {
  const walk = await walkBig();
  expect({ done: walk.done, kids: walk.kids, sources: walk.sources }).toEqual({ done: true, kids: expectedKids(), sources: expectedSources() });
});
it("LINE-DIFF every carry and capture row is followed exactly when the range statement of 1.0.23, asked of the same rows, says reached", async () => {
  const walk = await walkBig();
  const rows = [...parents().map(p => ({ from: p.lsn, to: p.lsn, child: kid(p.lsn), source: cap(p.lsn) })), ...WIDE.map(w => ({ from: w.from, to: w.to, child: w.child, source: "" }))];
  const byRange = rows.filter(row => rangeVerdict(row.from, row.to));
  expect({ done: walk.done, rows: rows.length, kids: walk.kids, sources: walk.sources }).toEqual({ done: true, rows: parents().length + WIDE.length, kids: byRange.map(row => row.child).sort(), sources: byRange.map(row => row.source).filter(Boolean).sort() });
});

// ---- SCHEMA and FLOW: the owed backlog of the catch-up witnesses (many jobs, many slices)
const SHAPE = { inherit: 600, thread: 4, line: 1, bulkMark: 30, bulkFlow: 6 };
/** A thread job of the backlog put back to narrowing (its id is below every bulk's) and a line job added above every bulk. */
const OLDER_FLOW = SHAPE.inherit + 2, NEWER_FLOW = 900_000, FLOWS = SHAPE.bulkFlow + 2;
function seedBacklog(indexes: { state: boolean; markCap: boolean }): number {
  return seedThroughAnotherConnection(x => {
    // q1026-l5revokewalk (DESIGN-REVOKE-SIMPLE-1026): only a fold bulk is still walked, so the backlog's bulks are an older build's fold carries
    seedRevokeBacklog(x, SHAPE, 0, "fold");
    // narrowing jobs of the other kinds too, one older and one newer than every narrowing bulk: the oldest is looked up across kinds
    x.db.prepare("UPDATE memory_revoke_jobs SET phase='flow' WHERE revoke_id=? AND kind='thread' AND phase='mark'").run(OLDER_FLOW);
    const head = Number(x.db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next) + 20;
    x.reply(`flow-${NEWER_FLOW}`, "reply", head).job(NEWER_FLOW, head + 1).pending(`flow-${NEWER_FLOW}`, 1, NEWER_FLOW);
    // the state index is made before listen on every start (schema.ts REVOKE_JOB_STATE, preListen); the walker's index by the worker after it
    x.db.exec(indexes.state ? REVOKE_JOB_STATE.sql : "DROP INDEX IF EXISTS memory_revoke_jobs_state_kind_phase");
    x.db.exec(indexes.markCap ? REVOKE_MARK_CAP.sql : "DROP INDEX IF EXISTS memory_revoke_jobs_mark_cap");
    return Number(x.db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='active' AND phase='flow'").get()!.n);
  });
}
it("SCHEMA-READS the walker's index check reads sqlite_schema a bounded number of times, not twice a slice", async () => {
  seedBacklog({ state: true, markCap: false });
  openAsServer();
  const n = counters({ schema: SCHEMA_READ });
  listen();
  const done = await step(drained, 60_000);
  console.info(`CATCHUPWORK SCHEMA-READS slices=${slices()} schemaReads=${n.schema} done=${done}`);
  expect({ done, walked: slices() > 64 }, "the walk ran to its end over many slices").toEqual({ done: true, walked: true });
  expect(n.schema, "sqlite_schema reads over the whole walk (one per index name and schema change)").toBeLessThanOrEqual(8);
});
it("INDEX-SEEN the walker's index made mid-walk is used from the next slices on, and one dropped again is no longer asked for", async () => {
  seedBacklog({ state: true, markCap: false });
  openAsServer();
  const n = counters({ pick: WALKER_PICK });
  listen();
  await step(() => slices() >= 40, 20_000);
  const before = n.pick, at = slices();
  f.db.exec(REVOKE_MARK_CAP.sql); // as the index worker's connection makes it after listen: the schema cookie moves
  await step(() => slices() >= at + 40, 20_000);
  const withIndex = n.pick - before, errorsWith = runner.memoryRevocationStats.errorRetries;
  f.db.exec("DROP INDEX memory_revoke_jobs_mark_cap");
  const afterDrop = n.pick, at2 = slices();
  await step(() => slices() >= at2 + 40, 20_000);
  const done = await step(drained, 60_000);
  expect({ before, used: withIndex > 0, errorsWith, askedAfterDrop: n.pick - afterDrop, errors: runner.memoryRevocationStats.errorRetries, mid: at2 > at && slices() > at2, done }).toEqual({ before: 0, used: true, errorsWith: 0, askedAfterDrop: 0, errors: 0, mid: true, done: true });
});
it("FLOW-READS with the state index the oldest narrowing job is found without the walk of the job table, once a slice", async () => {
  const flows = seedBacklog({ state: true, markCap: true });
  openAsServer();
  const n = counters({ flow: FLOW_SCAN });
  listen();
  const done = await step(drained, 60_000);
  console.info(`CATCHUPWORK FLOW-READS slices=${slices()} flowScans=${n.flow} flows=${flows} done=${done}`);
  expect({ done, walked: slices() > 64, flows }, "the walk ran to its end over many slices, with jobs still narrowing at its start").toEqual({ done: true, walked: true, flows: FLOWS });
  expect(n.flow, "runs of the job-table walk for the oldest narrowing job").toBe(0);
});
/** Flow before marks (1.0.3 revoke drain F3), oldest first. `order`: the narrowing jobs as the slice's own flow statements returned them, each id once. */
async function flowOrder(): Promise<{ movedWhileNarrowing: number; order: number[]; done: boolean }> {
  const flowIds = all("SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY 1").map(row => Number(row.id));
  const others = () => JSON.stringify(all(`SELECT revoke_id,phase,cursor,state FROM memory_revoke_jobs WHERE revoke_id NOT IN (${flowIds.join(",")}) ORDER BY 1`));
  const narrowing = () => count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='active' AND phase='flow'");
  const start = others(), order: number[] = [], prepare = f.db.prepare.bind(f.db);
  let movedWhileNarrowing = 0;
  f.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!/^SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE (revoke_id=\? AND )?state='active' AND phase='flow'/.test(sql)) return statement;
    const get = statement.get.bind(statement);
    statement.get = ((...args: never[]) => { const row = get(...args); if (row && !order.includes(Number(row.revoke_id))) order.push(Number(row.revoke_id)); return row; }) as typeof statement.get;
    return statement;
  }) as typeof f.db.prepare;
  listen();
  await step(() => { if (narrowing() > 0 && others() !== start) movedWhileNarrowing++; return narrowing() === 0; }, 20_000);
  return { movedWhileNarrowing, order, done: await step(drained, 60_000) };
}
it("FLOW-FIRST every narrowing job still goes first and oldest first, through the state index", async () => {
  seedBacklog({ state: true, markCap: true });
  openAsServer();
  const flows = all("SELECT revoke_id AS id,kind FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY 1"), ids = flows.map(row => Number(row.id));
  expect({ n: ids.length, first: flows[0], last: flows[ids.length - 1] }, "narrowing jobs of three kinds, a thread job the oldest and a line job the newest").toEqual({ n: FLOWS, first: { id: OLDER_FLOW, kind: "thread" }, last: { id: NEWER_FLOW, kind: "line" } });
  expect(await flowOrder()).toEqual({ movedWhileNarrowing: 0, order: ids, done: true });
});
it("FLOW-NOINDEX without the state index the oldest narrowing job is read as before, first and oldest first", async () => {
  seedBacklog({ state: false, markCap: true });
  openAsServer();
  const n = counters({ flow: FLOW_SCAN });
  const ids = all("SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY 1").map(row => Number(row.id));
  expect({ ...await flowOrder(), scanned: n.flow > 0 }).toEqual({ movedWhileNarrowing: 0, order: ids, done: true, scanned: true });
});
it("SHIPPED with nothing set the walk takes no job-table walk and a bounded number of schema reads, and the module exports no switch for any cut", async () => {
  seedBacklog({ state: true, markCap: true });
  openAsServer();
  const n = counters({ flow: FLOW_SCAN, schema: SCHEMA_READ });
  listen();
  const done = await step(drained, 60_000);
  const switches = Object.keys(marker).filter(name => /^(LINE_POINT_READ|FOLD_MEMBER_PROBE|INDEX_READY_MEMO|FLOW_JOB_SEEK)$/.test(name));
  console.info(`CATCHUPWORK SHIPPED slices=${slices()} flowScans=${n.flow} schemaReads=${n.schema} switches=${switches.join(",")} done=${done}`);
  expect({ done, flowScans: n.flow, schemaBounded: n.schema <= 8, walked: slices() > 64, switches }).toEqual({ done: true, flowScans: 0, schemaBounded: true, walked: true, switches: [] });
});
/** An index of the right name the statements cannot run on (it is on another table): the schema says ready, the statement naming it fails. */
const wrongTable = (name: string) => seedThroughAnotherConnection(x => { x.db.exec(`DROP INDEX IF EXISTS ${name}`); x.db.exec(`CREATE INDEX ${name} ON memory_lsn(next)`); });
it("FLOW-UNUSABLE a state index the seek cannot run on: the oldest narrowing job is read as before, first and oldest first, and the seek is tried once", async () => {
  seedBacklog({ state: false, markCap: true });
  wrongTable("memory_revoke_jobs_state_kind_phase");
  openAsServer();
  const n = counters({ flow: FLOW_SCAN }), seek = prepares(FLOW_SEEK);
  const ids = all("SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY 1").map(row => Number(row.id));
  expect({ ...await flowOrder(), scanned: n.flow > 0, seekTries: seek.n, errors: runner.memoryRevocationStats.errorRetries }).toEqual({ movedWhileNarrowing: 0, order: ids, done: true, scanned: true, seekTries: 1, errors: 0 });
});
it("WALKER-UNUSABLE a walker index the pick cannot run on does not stop the walk: it is tried once, then the walk goes on without it", async () => {
  seedBacklog({ state: true, markCap: false });
  wrongTable("memory_revoke_jobs_mark_cap");
  openAsServer();
  const pick = prepares(WALKER_PICK);
  listen();
  const done = await step(() => drained() || runner.memoryRevocationStats.errorRetries >= 3, 60_000) && drained();
  console.info(`CATCHUPWORK WALKER-UNUSABLE slices=${slices()} pickTries=${pick.n} errors=${runner.memoryRevocationStats.errorRetries} done=${done}`);
  expect({ done, errors: runner.memoryRevocationStats.errorRetries, pickTries: pick.n, walked: slices() > 64 }).toEqual({ done: true, errors: 0, pickTries: 1, walked: true });
});
/** The first prepare of a matching text on the handle fails with an error that is not about an index (once; every later one is the real statement). */
function failOnce(which: RegExp): { thrown: number; later: number } {
  const seen = { thrown: 0, later: 0 }, prepare = f.db.prepare.bind(f.db);
  f.db.prepare = ((sql: string) => {
    if (which.test(sql)) { if (seen.thrown === 0) { seen.thrown++; throw new Error("statement failed (witness)"); } seen.later++; }
    return prepare(sql);
  }) as typeof f.db.prepare;
  return seen;
}
it("FLOW-ERROR an error of the seek that is not about the index fails that slice (no silent job-table walk), and the next slices seek again", async () => {
  seedBacklog({ state: true, markCap: true });
  openAsServer();
  const n = counters({ flow: FLOW_SCAN }), seek = failOnce(FLOW_SEEK);
  const ids = all("SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY 1").map(row => Number(row.id));
  expect({ ...await flowOrder(), flowScans: n.flow, thrown: seek.thrown, soughtAgain: seek.later > 0, errors: runner.memoryRevocationStats.errorRetries }).toEqual({ movedWhileNarrowing: 0, order: ids, done: true, flowScans: 0, thrown: 1, soughtAgain: true, errors: 1 });
});
it("WALKER-ERROR an error of the walker's pick that is not about the index fails that slice, and the next slices pick through the index again", async () => {
  seedBacklog({ state: true, markCap: true });
  openAsServer();
  const pick = failOnce(WALKER_PICK);
  listen();
  const done = await step(drained, 60_000);
  expect({ done, thrown: pick.thrown, pickedAgain: pick.later > 0, errors: runner.memoryRevocationStats.errorRetries }).toEqual({ done: true, thrown: 1, pickedAgain: true, errors: 1 });
});

// ---- FOLD: a bulk that walks a folded member's line (warm-late-attach-1022 WL13c's store, through the runner)
const W = 30;
/** Thread T: the bulk (2, cap 10) walked it from line 4, then reaches line 8, whose late range row (until W, above the cap) was written
 * under member 1, since folded into the bulk. Sessions: one born in (cap, W), one born at W. `members` more revokes are folded into it. */
function seedFold(x: WritetimeFixture, members: number): void {
  x.db.exec("PRAGMA journal_mode=WAL");
  x.db.exec("BEGIN");
  x.owner("T", "u3", 3).reply("T", "r4", 4, { turnLsn: 3 }).owner("T", "u7", 7).reply("T", "r8", 8, { turnLsn: 7 });
  x.denyRange("T", 8, W, 1);
  x.denyRange("T", 8, W + 20, 99); // another revoke's row on the same line, folded into another bulk: it raises nothing here
  x.job(1, 10).job(2, 10).pending("T", 1, 2);
  x.db.prepare("UPDATE memory_revoke_jobs SET state='folded',phase='mark' WHERE revoke_id=1").run();
  x.db.prepare("UPDATE memory_revoke_jobs SET phase='mark',kind='bulk' WHERE revoke_id=2").run();
  const fold = x.db.prepare("INSERT INTO memory_revoke_fold(old_id,bulk_id) VALUES(?,2)");
  fold.run(1);
  for (let i = 0; i < members; i++) fold.run(1000 + i);
  x.db.prepare("INSERT INTO memory_revoke_fold(old_id,bulk_id) VALUES(99,3)").run(); // 99 is a member of ANOTHER bulk
  x.sessionLineage("T", "fuigo", "inside", 12, W + 2).sessionLineage("T", "fuigo", "born-at-W", W, W + 2);
  marker.enqueueNode(x.db, 2, { kind: "line", threadId: "T", lsn: 4 });
  marker.enqueueNode(x.db, 2, { kind: "line", threadId: "T", lsn: 8 });
  x.db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(W + 30);
  x.db.exec("COMMIT");
}
const sessionDenied = (native: string) => count("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='T' AND native_session=? AND revoke_id=2", native);
it("FOLD-READS the late-floor read of a range node does not read the bulk's member list again (no materialised member list in its plan)", async () => {
  seedThroughAnotherConnection(x => seedFold(x, 300));
  openAsServer();
  const ran = ranTexts(LATE_FLOOR);
  listen();
  const done = await step(drained, 60_000);
  const plans = [...ran].map(sql => all(`EXPLAIN QUERY PLAN ${sql}`, "T", 8, 2).map(row => String(row.detail)));
  console.info(`CATCHUPWORK FOLD-READS statements=${ran.size} plans=${JSON.stringify(plans)} done=${done}`);
  expect({ done, ran: ran.size }, "the walk ran to its end and read a late floor through the fold map").toEqual({ done: true, ran: 1 });
  expect(plans.flat().filter(step => /LIST SUBQUERY|SCAN/.test(step)), "plan steps that read the member list or scan a table").toEqual([]);
});
it("FOLD-SAME a late range row written under a folded member still raises the bulk's walk to its until: the session born under it is denied", async () => {
  seedThroughAnotherConnection(x => seedFold(x, 300));
  openAsServer();
  listen();
  const done = await step(drained, 60_000);
  const row = all("SELECT until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='T' AND from_lsn=8 AND revoke_id=2").map(r => Number(r.u));
  expect({ done, inside: sessionDenied("inside"), bornAtW: sessionDenied("born-at-W"), row }).toEqual({ done: true, inside: 1, bornAtW: 0, row: [W] });
});
