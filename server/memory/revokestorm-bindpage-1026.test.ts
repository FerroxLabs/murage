// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner's job steps (memory-revocation.ts bindingsStep, pipStep) + this witness = q1026-revokestorm (ledger M06, owner wait
// OPUS :22706 / FABLE :22707 / ASTRA :22939); the deletion commit (capture.ts captureThreadDeletion) and purgeEvolutionBinding are unchanged;
// rulings = MAIN.
// The owner wait above base: once a deleted conversation's job runs (MAIN-RULING :22187 (1)), its bindings phase paged evaluation and review
// bindings by id. memory_bindings_subject is (subject_type, subject_id): an id page read every row of the subject and sorted it, inside the
// runner's write slice, on every page. On the seandb-1209 copy that is 11,693 procedure-review rows (18 MB of intent): 16-24 ms a page with
// the sqlite3 shell, 9.2 ms a call (8610 ms x933) in the r28 rig's statement table, where the base (its jobs starved) issued none. By rowid the
// page is a seek of the same index. The pip phase paged its stances the same way (one row a step).
// Entry point: the real runner (memory-revocation.ts wakeMemoryRevocation -> its tick -> stepJobRow -> advanceRevocationJob) on a store file
// whose conversations were deleted by the real deletion commit. Counted unit: statements the runner ran over memory_scope_bindings whose
// plan (EXPLAIN QUERY PLAN of the same SQL with the same arguments, on the same file) sorts the rows it read; bar 0. A wall-clock bar would
// be flaky on a loaded box; the sort is what grows with the subject. Second unit: every binding citing a deleted conversation's source is
// purged (revoked, evidence empty) and none citing a kept source is touched, when the queue is empty (no row skipped, the job ENDS).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureThreadDeletion } from "./capture.ts";
import { createRevocationJob, forgetJob, INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import { markerWorkPending } from "./revoke-marker.ts";
import { ensureRevokeLateObjects, migrateMemorySchema } from "./schema.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const THREADS = 4, INLINE_MS0 = INLINE_REVOCATION.ms;
// a runaway cap only (fake seconds), never a pass condition
const MAX_TICKS = 6_000;
const roots: string[] = [];
let db: DatabaseSync | null = null, file = "";
type Read = { sql: string; args: unknown[] };
let reads: Read[] = [];
const n = (sql: string, ...args: unknown[]) => Number(Object.values(db!.prepare(sql).get(...(args as never[]))!)[0]);
const jobsOpen = () => n(`SELECT count(*) FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${REVOCATION_JOB_SUBJECT}' AND state IN ('granted','revoked')`);
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
afterEach(() => {
  stopMemoryRevocation(); vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock();
  INLINE_REVOCATION.ms = INLINE_MS0; resetRevokeWriteBudget();
  db?.close(); db = null; reads = [];
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

/** The store file on a new connection; every read of memory_scope_bindings that orders its rows is kept with the arguments it ran with. */
function open(): DatabaseSync {
  const next = new DatabaseSync(file);
  next.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  const prepare = next.prepare.bind(next);
  (next as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    if (/FROM memory_scope_bindings\b[\s\S]*\bORDER BY\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
      for (const k of ["all", "get"] as const) {
        const f = statement[k].bind(statement) as (...args: never[]) => unknown;
        (statement as unknown as Record<string, unknown>)[k] = (...args: never[]) => { reads.push({ sql, args }); return f(...args); };
      }
    }
    return statement;
  };
  return next;
}
const SUBJECT = "procedure-review";
const cited = (i: number) => `jobpace-source-${i % THREADS}`;
/** THREADS conversations (one source each) and a kept source; `bindings` procedure-review bindings citing a deleted conversation's source and
 * as many citing the kept source, their ids out of rowid order (an id page and a rowid page differ); one pip stance. `queue`: "delete" = the
 * real deletion commit of each conversation; "v1.0.20" = what a v1.0.20 deletion left: the deny rows
 * for every conversation and ONE job, already in its bindings phase with an id cursor (an older build's) past half of the subject. */
function store(bindings: number, queue: "delete" | "v1.0.20"): void {
  const root = mkdtempSync(join(tmpdir(), "murage-bindpage-")); roots.push(root); file = join(root, "messages.db");
  db = open(); migrateMemorySchema(db, "active"); ensureRevokeLateObjects(db);
  const fx = new WritetimeFixture(db);
  db.exec("BEGIN IMMEDIATE");
  for (let t = 0; t < THREADS; t++) fx.source(cited(t), "s-room", { thread: `jobpace-thread-${t}`, message: `m-${t}` });
  fx.source("jobpace-kept-source", "s-room", { thread: "jobpace-kept-thread", message: "m-kept" });
  for (let t = 0; t < THREADS; t++) fx.record(`jobpace-record-${t}`, 1, "s-room", [cited(t)]);
  const add = db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,'s-room','system',?,0,'granted',?)");
  for (let i = 0; i < 2 * bindings; i++) {
    // ids descend as rowids rise: the last row inserted has the smallest id
    const id = `${SUBJECT}:${String(2 * bindings - i).padStart(6, "0")}`, source = i % 2 === 0 ? cited(i >> 1) : "jobpace-kept-source";
    add.run(id, SUBJECT, JSON.stringify({ evidence: [{ kind: "source", id: source, revision: 1 }], proposedText: "suggestion words", status: "pending" }));
  }
  add.run("pip-stance:jobpace-bot", "pip-stance", JSON.stringify({ support: {}, events: {} }));
  db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
  db.exec("COMMIT");
  INLINE_REVOCATION.ms = 0;
  for (let t = 0; t < THREADS; t++) {
    db.exec("BEGIN IMMEDIATE");
    if (queue === "delete") captureThreadDeletion(db, `jobpace-thread-${t}`);
    else {
      const thread = `jobpace-thread-${t}`, epoch = n("SELECT deletion_epoch FROM memory_meta WHERE id=1");
      db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,?,0)").run(thread, epoch);
      // ONE job, left in its bindings phase by an older build with an id cursor (procedure-review, k 2) past half of the subject: no other job
      // walks the bindings, so a cursor read as an id (or a subject skipped) leaves bindings unpurged (self-review r30: discriminating row)
      if (t === 0) {
        const job = forgetJob({ epoch, thread, threads: [thread], cause: "thread-deletion" });
        job.phases = ["bindings", "pip", "learning", "done"]; job.c = { k: 2, after: `${SUBJECT}:${String(bindings).padStart(6, "0")}` };
        createRevocationJob(db, job);
      }
    }
    db.exec("COMMIT");
  }
}
const binding = (i: number) => db!.prepare("SELECT state,intent FROM memory_scope_bindings WHERE id=?").get(`${SUBJECT}:${String(2 * Number(process.env.BP_N ?? 0) - i).padStart(6, "0")}`);
/** The real runner, owner idle, until no job row is queued and the marker owes nothing (or the cap). */
async function run(): Promise<void> {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  reads = [];
  wakeMemoryRevocation(() => db!, { busy: () => false });
  for (let i = 0; i < MAX_TICKS && (jobsOpen() > 0 || markerWorkPending(db!)); i++) { await loopTurn(); await vi.advanceTimersByTimeAsync(1000); await loopTurn(); }
}

it.each([
  ["N=10 bindings, deleted by the real deletion commit", 10, "delete"],
  ["N=1000 bindings, deleted by the real deletion commit", 1000, "delete"],
  ["N=1000 bindings, jobs v1.0.20 left queued (one mid-bindings with an id cursor), upgraded", 1000, "v1.0.20"],
] as const)("W-BINDPAGE: a thread-deletion job pages bindings and pip stances with no sort of the subject, and purges every binding citing a deleted source and no other (%s)", async (_label, bindings, queue) => {
  process.env.BP_N = String(bindings);
  store(bindings, queue);
  expect({ jobs: jobsOpen() >= (queue === "delete" ? THREADS : 1), bindings: n(`SELECT count(*) FROM memory_scope_bindings WHERE subject_id='${SUBJECT}' AND state='granted'`) }, "setup: the deletions' jobs are queued, every binding is granted").toEqual({ jobs: true, bindings: 2 * bindings });
  await run();
  const pages = reads.filter(read => read.sql.includes("subject_id=?") || read.sql.includes("'pip-stance'"));
  expect({ bindings: pages.some(read => read.args[0] === SUBJECT), pip: pages.some(read => read.sql.includes("'pip-stance'")) }, "setup: the runner's bindings and pip phases read their pages").toEqual({ bindings: true, pip: true });
  // the plan of each read the runner ran, with its own arguments, on the same file (after the run: the plan of an index seek does not change)
  const sorted = [...new Map(reads.map(read => [read.sql, read])).values()]
    .filter(read => (db!.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).all(...(read.args as never[])) as Array<{ detail: string }>).some(row => /USE TEMP B-TREE FOR ORDER BY/.test(row.detail)))
    .map(read => read.sql.replace(/\s+/g, " ").slice(0, 160));
  console.log(`Q26BINDPAGE ${queue} N=${bindings} reads=${reads.length} distinct=${new Set(reads.map(read => read.sql)).size} sorted=${sorted.length}`);
  // the behaviour (owner wait): runner reads of memory_scope_bindings that sort the subject's rows
  expect(sorted, "runner reads of memory_scope_bindings whose plan sorts the rows it read").toEqual([]);
  // the job ENDED, every binding citing a deleted conversation's source is purged and none citing the kept source changed (no row skipped)
  const left = { jobs: jobsOpen(), purged: 0, kept: 0 };
  for (let i = 0; i < 2 * bindings; i++) {
    const row = binding(i)!, intent = JSON.parse(String(row.intent));
    if (i % 2 === 0 && row.state === "revoked" && intent.evidence.length === 0 && intent.proposedText === undefined) left.purged++;
    if (i % 2 === 1 && row.state === "granted" && intent.evidence.length === 1 && intent.proposedText === "suggestion words") left.kept++;
  }
  expect(left, "the jobs ended, every binding citing a deleted source purged, every binding citing the kept source untouched").toEqual({ jobs: 0, purged: bindings, kept: bindings });
}, 600_000);
