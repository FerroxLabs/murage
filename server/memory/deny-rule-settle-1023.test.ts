// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.23 deny rule, MAIN-RULING 2026-11-26T22:27:29Z D2 (q1023-denyfable, single owner): "the 473 s settle must NEVER block start or an
// owner turn: start opens at once, settle runs in the background in bounded batches, owner turns read the durable deny rows directly".
// Owners: the open = database.ts (no walk); the background walk = memory-revocation.ts paced runner (unchanged 1.0.22 code); the owner
// turn's reads = deny-read.ts (LineageReader.settled); rulings = MAIN.
// REPLACES the settle-at-open witnesses W-S1..W-S5 and W-S4b of q1023-denyrace / q1023-denyfinal (MAIN-RULING 18:44Z B and 20:15Z, both
// superseded by D2): the settle at open, its retry, its owed row, its boot-step beat and its report are deleted, so those rows have
// nothing left to assert. Their fixture is kept.
// Entry point: the store's own open (database.ts database()), on a schema 13 file with unfinished revoke jobs and their pending windows
// (written by commitRevoke and deleteThread, stepped back with schema.ts downgradeMemorySchema, then the jobs, windows and queue rows put
// back with raw SQL as 1.0.22's commit left them).
// RED on d2c1083fbc at W-D2's first assertion after the reopen: that build walked every job inside the open.
// DESIGN-REVOKE-SIMPLE-1026 P2 / D-3 (MAIN-RULING :18060 (3)): the open now SETTLES those jobs (database.ts settleOlderBuildRevokes, UPGRADE
// 1-3: 'done', no window) and still walks nothing (the queued rows stay, read by nothing). RED on 6d307b368d at the first unfinished-count
// assertion after the reopen: that build left every job unfinished and every window open.
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import * as messages from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { denyLookup, memoryLookup } from "./deny-read.ts";
import { FIRST_LSN, memoryRefKey, type LineageReader, type MemoryRef } from "./lineage-types.ts";
import { INLINE_REVOCATION, stopMemoryRevocation } from "./memory-revocation.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { testThreadNo } from "./testing/writetime-fixture.ts";

/** The owner turn's reader (lineage-types.ts OWNER_TURN_READER, pinned by deny-owner-settled-1023.test.ts W-OT-C), written out so this file
 * loads on a tree without it and the owner-turn rows there fail at their own assertions. */
const OWNER_TURN_READER = { audience: null, settled: true } as LineageReader;
const inline = { ...INLINE_REVOCATION };
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => { stopMemoryRevocation(); Object.assign(INLINE_REVOCATION, inline); vi.restoreAllMocks(); });
const count = (sql: string, ...args: Array<string | number>) => Number(database().prepare(sql).get(...args)!.n);
const version = () => Number(database().prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()!.v);
const UNFINISHED = "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone','folded')";
const WINDOWS = "SELECT (SELECT count(*) FROM memory_deny_pending)+(SELECT count(*) FROM memory_deny_pending_scope) AS n";
const QUEUE = "SELECT (SELECT count(*) FROM memory_revoke_frontier)+(SELECT count(*) FROM memory_revoke_reached WHERE revoke_id>0) AS n";
/** Rows of memory_revoke_reached under a reserved (negative) id other than the three the walk itself owns (-3 cover, -5 walker, -7 deletion done). */
const RESERVED = "SELECT count(*) AS n FROM memory_revoke_reached WHERE revoke_id<0 AND revoke_id NOT IN (-3,-5,-7)";

/** Conversation T (an earlier reply, the owner line "root", then `n` replies with one record each) and `threads` other conversations. */
function build(n: number, threads: number): { root: string[]; pre: string[]; other: string[] } {
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "private", section: "team-a" }], groups: [] });
  setMemoryMode("active");
  const scope = ensureScope("bot", "bot");
  const db = database();
  db.exec("BEGIN IMMEDIATE");
  let lsn = Number(db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
  const message = db.prepare("INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,1,?,'text','',?)");
  const lineage = db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)");
  const source = db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')");
  const sourceVersion = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,1)");
  const capture = db.prepare("INSERT INTO memory_line_capture VALUES(?,?,?)");
  const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact','a remembered detail','assistant-inference','active',0,1,NULL,NULL,1)");
  const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,5)");
  let turn = 0;
  const owner = (thread: string, id: string) => { message.run(thread, id, "user", JSON.stringify({ id, role: "user" })); lineage.run(testThreadNo(db, thread), lsn, id, null); turn = lsn++; };
  const reply = (thread: string, id: string, recordId: string): string[] => {
    message.run(thread, id, "bot", JSON.stringify({ id, role: "bot" }));
    lineage.run(testThreadNo(db, thread), lsn, id, turn);
    const sourceId = `message:${thread}:${id}`;
    source.run(sourceId, scope, thread, id, `h-${sourceId}`); sourceVersion.run(sourceId, `h-${sourceId}`, JSON.stringify({ text: "words" }));
    capture.run(testThreadNo(db, thread), lsn, sourceId);
    record.run(recordId, scope); evidence.run(recordId, sourceId);
    lsn++;
    return [sourceId, recordId];
  };
  owner("T", "o-pre");
  const pre = reply("T", "pre", "rec-pre");
  owner("T", "root");
  const root: string[] = [];
  for (let i = 0; i < n; i++) root.push(...reply("T", `g${i}`, `rec-${i}`));
  const other: string[] = [];
  for (let k = 0; k < threads; k++) { owner(`K${k}`, "k-o"); other.push(...reply(`K${k}`, "k-g", `rec-k${k}`)); }
  db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn);
  db.exec("COMMIT");
  return { root, pre, other };
}
/** The content verdict of each id (a source "message:..." or a record), through the production lookup. */
function verdicts(ids: string[], reader: LineageReader = { audience: null }): string[] {
  const refs: MemoryRef[] = ids.map(id => ({ kind: id.startsWith("message:") ? "source" as const : "record" as const, id, version: 1 }));
  const got = memoryLookup(database(), refs, reader);
  return refs.map(ref => String(got.get(memoryRefKey(ref))?.state));
}

describe("W-D2 a 1.0.22 store with unfinished revoke jobs: the open migrates it and walks NOTHING; the walk is background work", () => {
  for (const [n, threads] of [[10, 3], [1000, 12]] as const) it(`${n} dependent objects, ${threads + 1} unfinished jobs`, { timeout: 240_000 }, () => {
    const f = build(n, threads);
    // DESIGN-REVOKE-SIMPLE-1026 P2 / D-3 (MAIN-RULING :18060 (3)): this build's commit writes each revoke's root rows and ends its job 'done'
    // inside the request (no window, no queue row), so each job row is read back here and the 1.0.22 rest is written below with raw SQL
    const latest = () => database().prepare("SELECT revoke_id,kind,root,root_lsn,started_lsn FROM memory_revoke_jobs ORDER BY revoke_id DESC LIMIT 1").get()!;
    const jobs: Array<{ row: Record<string, unknown>; thread: string; node: object }> = [];
    transaction(tx => commitRevoke(tx, { kind: "line", threadId: "T", messageIds: ["root"], cause: "forget" }));
    { const row = latest(); jobs.push({ row, thread: "T", node: { kind: "line", threadId: "T", lsn: Number(row.root_lsn) } }); }
    for (let k = 0; k < threads; k++) {
      messages.deleteThread(`K${k}`);
      jobs.push({ row: latest(), thread: `K${k}`, node: { kind: "range", threadId: `K${k}`, fromLsn: FIRST_LSN } });
    }
    expect(new Set(jobs.map(job => Number(job.row.revoke_id))).size).toBe(threads + 1);
    if (version() > 13) downgradeMemorySchema(database(), 13);
    // the 1.0.22 state of each job, as 1.0.22's commit left it with the walk stopped (revoke-commit.ts at 6d307b368d :225 and its tail): the
    // job 'active' in phase 'flow'; the `*` thread and scope windows and the root thread's own window from the root lsn; the root node at
    // seq 0 and the root thread's flow seed at seq -1. OR IGNORE / OR REPLACE: a build whose commit wrote them already keeps one row each.
    const db = database();
    db.exec("BEGIN IMMEDIATE");
    const job = db.prepare("INSERT OR REPLACE INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,?,?,?,?,'flow','','active')");
    const window = db.prepare("INSERT OR IGNORE INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,?,?)");
    const scopeWindow = db.prepare("INSERT OR IGNORE INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES('*',?,?)");
    const queued = db.prepare("INSERT OR IGNORE INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,?,?)");
    for (const { row, thread, node } of jobs) {
      const R = Number(row.revoke_id), since = Number(row.root_lsn);
      job.run(R, String(row.kind), String(row.root), since, Number(row.started_lsn));
      window.run("*", since, R); window.run(thread, since, R); scopeWindow.run(since, R);
      queued.run(R, 0, JSON.stringify(node)); queued.run(R, -1, JSON.stringify({ node: thread, since }));
    }
    db.exec("COMMIT");
    // the fixture is the shape of the real store: schema 13, unfinished jobs, open pending windows, a queued walk
    expect(version()).toBe(13);
    expect(count(UNFINISHED)).toBe(threads + 1);
    const windows = count(WINDOWS), queue = count(QUEUE);
    expect(windows).toBeGreaterThan(threads);
    expect(queue).toBeGreaterThan(0);
    closeDatabase();
    database();
    // DESIGN-REVOKE-SIMPLE-1026 P2 / D-3 (MAIN-RULING :18060 (3)): the open migrated the file and settled the older build's jobs in one
    // transaction (database.ts settleOlderBuildRevokes, UPGRADE 1-3): every job ended 'done' and every window went, and still not one job
    // was walked: nothing queued was consumed (the queued rows stay, dead, read by nothing)
    expect(version()).toBe(16);
    expect(count(UNFINISHED)).toBe(0);
    expect(count(WINDOWS)).toBe(0);
    expect(count(QUEUE)).toBe(queue);
    // and the step left no bookkeeping of its own behind (no "settle owed" row)
    expect(count(RESERVED)).toBe(0);
    // the owner's own turn reads the durable rows the revokes COMMITTED (the deny rule, read at read): what was revoked is withheld, what
    // was not is shown
    expect(new Set(verdicts(f.root, OWNER_TURN_READER))).toEqual(new Set(["withheld"]));
    expect(new Set(verdicts(f.other, OWNER_TURN_READER))).toEqual(new Set(["withheld"]));
    expect(verdicts(f.pre, OWNER_TURN_READER)).toEqual(["shown", "shown"]);
    // with no walk and no window left, every reader gets the same verdicts (P1), and none reads "checking" (P2)
    expect(new Set(verdicts(f.root))).toEqual(new Set(["withheld"]));
    expect(new Set(verdicts(f.other))).toEqual(new Set(["withheld"]));
    expect(verdicts(f.pre)).toEqual(["shown", "shown"]);
    // a second open finds nothing owed and changes nothing
    closeDatabase();
    database();
    expect(count(UNFINISHED)).toBe(0);
    expect(count(WINDOWS)).toBe(0);
    expect(count(QUEUE)).toBe(queue);
  });
  it("a store whose jobs had all ended: the open leaves nothing behind either", { timeout: 120_000 }, () => {
    build(10, 1);
    if (version() > 13) downgradeMemorySchema(database(), 13);
    expect(count(UNFINISHED)).toBe(0);
    closeDatabase();
    database();
    expect(version()).toBe(16);
    expect(count(RESERVED)).toBe(0);
    expect(count(UNFINISHED)).toBe(0);
  });
});

// SETTLECOPIES-1027 (owner q1026-macproof): the settle hides the mirrored copies of every line an owed revoke hid (revoke-commit.ts settleIn,
// "0 copies"). A chat's copies are read ONCE for all its hidden lines; before, each hidden line read every copy after it again (lines times copies).
// The marks are the same: the second test names the copies each kind of span takes, and it is green on the build before too.
type Copy = { id: string; of: string[]; carry?: Array<[number, number]> };
/** Chat T: "before" and "root" by the owner (lsn 1 and 3), replies r0.. of each turn after them; chat P: one mirrored copy per entry, with one
 * carry per original unless `carry` says otherwise. A 1.0.25 file (format 15) with one content revoke left 'active' by that build. */
function copiesFile(turns: string[][], copies: (at: (id: string) => number) => Copy[], hidden: (at: (id: string) => number, put: { point: (lsn: number) => void; range: (from: number, until: number, reason: string) => void }) => void): number {
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "T", section: "team-a" }], groups: [] });
  setMemoryMode("active");
  downgradeMemorySchema(database(), 15);
  const db = database(), at = new Map<string, number>(), R = 1 + count("SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs");
  db.exec("BEGIN IMMEDIATE");
  let lsn = count("SELECT next AS n FROM memory_lsn WHERE id=1");
  const message = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,1,?,'text','',?)");
  const lineage = db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)");
  const carry = db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)");
  const write = (thread: string, id: string, turn: number | null, extra: object = {}) => {
    const role = turn === null ? "user" : "bot";
    message.run(thread, id, role, JSON.stringify({ id, role, kind: "text", text: "words", at: 1, ...extra }));
    lineage.run(testThreadNo(db, thread), lsn, id, turn);
    at.set(id, lsn);
    return lsn++;
  };
  const lsnOf = (id: string) => at.get(id)!;
  for (const [ask, ...replies] of turns) { const turn = write("T", ask!, null); for (const id of replies) write("T", id, turn); }
  const turn = write("P", "p-ask", null);
  for (const copy of copies(lsnOf)) {
    const line = write("P", copy.id, turn, { copyOf: { threadId: "T", messageIds: copy.of } });
    for (const [from, to] of copy.carry ?? copy.of.map((id): [number, number] => [lsnOf(id), lsnOf(id)])) carry.run(testThreadNo(db, "T"), to, from, String(line), testThreadNo(db, "P"));
  }
  db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn);
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'line',?,1,?,'flow','','active')").run(R, JSON.stringify({ kind: "line", threadId: "T", messageIds: [turns[0]![0]], cause: "forget" }), lsn);
  const point = db.prepare("INSERT INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES('T',?,?,?,'forget')");
  const range = db.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('T',?,?,?,?)");
  hidden(lsnOf, { point: l => { point.run(l, R, lsn); }, range: (from, until, reason) => { range.run(from, until, R, reason); } });
  db.exec("COMMIT");
  expect(version()).toBe(15);
  return R;
}
const markedCopies = () => database().prepare("SELECT DISTINCT l.message_id AS id FROM memory_deny_point p JOIN memory_line_lineage l ON l.lsn=p.lsn AND l.thread_no=(SELECT no FROM memory_thread_no WHERE thread_id='P') WHERE p.thread_id='P' ORDER BY l.lsn").all().map(row => String(row.id));
/** The owner turn's verdict of each copy, asked a page at a time (one lookup has a read limit, past which a line reads "checking"). */
const copyStates = (ids: string[]): string[] => ids.length > 50 ? [...copyStates(ids.slice(0, 50)), ...copyStates(ids.slice(50))]
  : [...denyLookup(database(), { threadId: "P", lines: ids.map(id => ({ messageId: id, author: "generated" as const })) }, OWNER_TURN_READER).values()].map(got => got.state);
/** The next open's settle, with the copy rows its carry reads return. */
function openCountingCopyReads(): number {
  let rows = 0;
  closeDatabase();
  const real = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string, ...rest: []) {
    const statement = real.call(this, sql, ...rest);
    if (/FROM memory_lineage_carry\b/.test(sql) && /JOIN messages\b/.test(sql)) {
      const all = statement.all.bind(statement) as (...args: never[]) => ReturnType<typeof statement.all>;
      statement.all = ((...args: never[]) => { const got = all(...args); rows += got.length; return got; }) as typeof statement.all;
    }
    return statement;
  });
  try { database(); } finally { spy.mockRestore(); }
  return rows;
}
describe("W-SETTLE-COPIES the first open after 1.0.25 hides the copies of every line an owed revoke hid", () => {
  for (const n of [10, 1000]) it(`${n} hidden replies with a copy each: every copy is read once, and every copy is withheld`, { timeout: 240_000 }, () => {
    const replies = Array.from({ length: n }, (_, i) => `r${i}`), copied = replies.map(id => `c-${id}`);
    copiesFile([["before", "early"], ["root", ...replies]], () => [{ id: "c-early", of: ["early"] }, ...replies.map(id => ({ id: `c-${id}`, of: [id] }))],
      (at, put) => { put.point(at("root")); for (const id of replies) put.point(at(id)); });
    const rows = openCountingCopyReads();
    expect(count(UNFINISHED)).toBe(0);
    expect(rows).toBeGreaterThan(0);
    expect(rows, "copy rows the settle read").toBeLessThanOrEqual(n + 1);
    expect(markedCopies()).toEqual(copied);
    expect(new Set(copyStates(copied))).toEqual(new Set(["withheld"]));
    expect(copyStates(["c-early"])).toEqual(["shown"]);
  });
  it("the copies each span takes: a single line, a bounded range with a later reply of its turn, a copy of two lines apart, and no other", () => {
    copiesFile([["a0", "a1", "a2"], ["b0", "b1", "b2", "b3"], ["c0", "c1"]], at => [
      { id: "of-a1", of: ["a1"] }, { id: "of-a2", of: ["a2"] }, { id: "of-b1", of: ["b1"] }, { id: "of-b3", of: ["b3"] }, { id: "of-c1", of: ["c1"] },
      { id: "apart", of: ["a2", "c1"] }, // two carries, one original hidden
      { id: "clean-apart", of: ["a1", "c1"] },
      { id: "carry-before", of: ["b1"], carry: [[at("a1"), at("a1")]] }, // its only carry ends before the span
      { id: "carry-after", of: ["b1"], carry: [[at("c1"), at("c1")]] }, // its only carry begins after the last line the span hides
      { id: "of-gone", of: ["no-such-line"], carry: [[at("b1"), at("b1")]] },
    ], (at, put) => { put.range(at("b1"), at("b0") + 1, "forget:until"); put.point(at("c0")); put.point(at("a2")); });
    openCountingCopyReads();
    // the range from b1 is bounded by its turn (until = b0 + 1): b1, b2 and b3 began their turn before it; the point on c0 (an owner line, whose
    // turn's reply c1 began after it) takes no copy; the point on a2 is read after the later range and still takes its own
    expect(markedCopies()).toEqual(["of-a2", "of-b1", "of-b3", "apart"]);
  });
});
