// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner's bindings step (memory-revocation.ts bindingsStep) + this witness = q1026-revokestorm (ledger M06/M03, owner wait
// FABLE :23073 / OPUS :23075 H1 carried); purgeEvolutionBinding and the deletion commit (capture.ts captureThreadDeletion) are unchanged;
// rulings = MAIN.
// The owner wait above base after r30: on the seandb-1209 copy every runner slice over 12 ms (1324 in 12 minutes, r31 rig on ddd7cf8bea) was
// ONE bindings step: a page of rows, each a purgeEvolutionBinding check of ~2 ms, with the slice's deadline looked at only after the whole
// page. The step now stops at the deadline after the row that reached it and keeps its place.
// Entry point: the real runner (memory-revocation.ts wakeMemoryRevocation -> its tick -> stepJobRow -> advanceRevocationJob -> bindingsStep) on
// a store file whose conversations were deleted by the real deletion commit. The clock the runner's deadlines read (performance.now) moves
// COST ms at each real check of a binding's evidence (purgeEvolutionBinding's own statement), so a check costs what it costs on the copy and
// nothing else is faked. Counted unit: clock ms of binding checks inside ONE runner write transaction; bar: the slice (REVOCATION_SLICE_MS)
// plus one check. Second unit: the job ENDS, every binding citing a deleted conversation's source is purged and none citing a kept source is
// touched (a step that stops mid-page loses no row and repeats none forever).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureThreadDeletion } from "./capture.ts";
import { createRevocationJob, forgetJob, INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, REVOCATION_SLICE_MS, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import { markerWorkPending } from "./revoke-marker.ts";
import { ensureRevokeLateObjects, migrateMemorySchema } from "./schema.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const THREADS = 4, INLINE_MS0 = INLINE_REVOCATION.ms;
// a runaway cap only (fake seconds), never a pass condition
const MAX_TICKS = 6_000, STALL = 60;
const roots: string[] = [];
let db: DatabaseSync | null = null, file = "";
const COST = 3;
// clock ms added by binding checks; per runner write transaction: [checks, clock ms]; `tx` is the open one (null: none, or setup)
let extra = 0, recording = false, pages = 0, tx: { checks: number; ms: number } | null = null;
const txs: Array<{ checks: number; ms: number }> = [];
const n = (sql: string, ...args: unknown[]) => Number(Object.values(db!.prepare(sql).get(...(args as never[]))!)[0]);
const jobsOpen = () => n(`SELECT count(*) FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${REVOCATION_JOB_SUBJECT}' AND state IN ('granted','revoked')`);
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
afterEach(() => {
  stopMemoryRevocation(); vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock();
  INLINE_REVOCATION.ms = INLINE_MS0; resetRevokeWriteBudget();
  db?.close(); db = null; extra = 0; recording = false; pages = 0; tx = null; txs.length = 0;
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

/** The store file on a new connection: each runner write transaction (BEGIN .. COMMIT/ROLLBACK) is kept with the binding checks it ran; a
 * check is purgeEvolutionBinding's evidence statement (memory_sources state / tombstone / deny), run for real, then the clock moves COST. */
function open(): DatabaseSync {
  const next = new DatabaseSync(file);
  next.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  const prepare = next.prepare.bind(next), exec = next.exec.bind(next);
  (next as { exec: (sql: string) => void }).exec = (sql: string) => {
    if (recording && /^\s*BEGIN\b/i.test(sql)) tx = { checks: 0, ms: 0 };
    exec(sql);
    if (recording && tx && /^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) { txs.push(tx); tx = null; }
  };
  (next as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    // the bindings step's page read (its rows, before any check): the setup guard counts it, so a step that checks nothing still reaches the bar
    if (/FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=\? AND rowid>\?/.test(sql)) {
      const f = statement.all.bind(statement) as (...args: never[]) => unknown[];
      (statement as unknown as Record<string, unknown>).all = (...args: never[]) => { const r = f(...args); if (recording) pages++; return r; };
    }
    if (/^SELECT 1 WHERE EXISTS\(SELECT 1 FROM memory_sources WHERE id=\?1 AND state='deleted'\)/.test(sql)) {
      const f = statement.get.bind(statement) as (...args: never[]) => unknown;
      (statement as unknown as Record<string, unknown>).get = (...args: never[]) => { const r = f(...args); extra += COST; if (tx) { tx.checks++; tx.ms += COST; } return r; };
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
  const root = mkdtempSync(join(tmpdir(), "murage-bindslice-")); roots.push(root); file = join(root, "messages.db");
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
const binding = (i: number) => db!.prepare("SELECT state,intent FROM memory_scope_bindings WHERE id=?").get(`${SUBJECT}:${String(2 * Number(process.env.BS_N ?? 0) - i).padStart(6, "0")}`);
/** The real runner, owner idle, until no job row is queued and the marker owes nothing (or the cap). */
async function run(): Promise<void> {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  const real = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => real() + extra);
  recording = true;
  wakeMemoryRevocation(() => db!, { busy: () => false });
  // runaway caps only, never a pass condition: MAX_TICKS fake seconds, or STALL fake seconds in which no queued job row changed and no
  // binding was purged (a step that never moves on loops for ever)
  const state = () => String(db!.prepare(`SELECT count(*) || ':' || coalesce(group_concat(intent, '|'), '') AS v FROM (SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND (subject_id='${REVOCATION_JOB_SUBJECT}' OR (subject_id='${SUBJECT}' AND state='revoked')) ORDER BY rowid)`).get()!.v);
  let last = "", same = 0;
  for (let i = 0; i < MAX_TICKS && same < STALL && (jobsOpen() > 0 || markerWorkPending(db!)); i++) {
    await loopTurn(); await vi.advanceTimersByTimeAsync(1000); await loopTurn();
    const now = state(); same = now === last ? same + 1 : 0; last = now;
  }
}

it.each([
  ["N=10 bindings, deleted by the real deletion commit", 10, "delete"],
  ["N=1000 bindings, deleted by the real deletion commit", 1000, "delete"],
  ["N=1000 bindings, jobs v1.0.20 left queued (one mid-bindings with an id cursor), upgraded", 1000, "v1.0.20"],
] as const)("W-BINDSLICE: a thread-deletion job's bindings step ends at the runner slice's deadline, keeps its place and purges every binding citing a deleted source and no other (%s)", async (_label, bindings, queue) => {
  process.env.BS_N = String(bindings);
  store(bindings, queue);
  expect({ jobs: jobsOpen() >= (queue === "delete" ? THREADS : 1), bindings: n(`SELECT count(*) FROM memory_scope_bindings WHERE subject_id='${SUBJECT}' AND state='granted'`) }, "setup: the deletions' jobs are queued, every binding is granted").toEqual({ jobs: true, bindings: 2 * bindings });
  await run();
  expect(pages > 0, "setup: the runner's bindings step read its pages").toBe(true);
  const checked = txs.filter(t => t.checks > 0);
  const worst = checked.reduce((a, t) => (t.ms > a.ms ? t : a), { checks: 0, ms: 0 });
  process.stdout.write(`Q26BINDSLICE ${queue} N=${bindings} txs=${checked.length} worst=${worst.checks}x${COST}=${worst.ms}ms bar=${REVOCATION_SLICE_MS + COST}\n`);
  // the behaviour (owner wait): clock ms of binding checks inside one runner write transaction, at most the slice plus one check
  expect(worst.ms, "clock ms of binding checks inside the worst runner write transaction").toBeLessThanOrEqual(REVOCATION_SLICE_MS + COST);
  // the job ENDED, every binding citing a deleted conversation's source is purged and none citing the kept source changed (no row skipped)
  const left = { jobs: jobsOpen(), purged: 0, kept: 0 };
  for (let i = 0; i < 2 * bindings; i++) {
    const row = binding(i)!, intent = JSON.parse(String(row.intent));
    if (i % 2 === 0 && row.state === "revoked" && intent.evidence.length === 0 && intent.proposedText === undefined) left.purged++;
    if (i % 2 === 1 && row.state === "granted" && intent.evidence.length === 1 && intent.proposedText === "suggestion words") left.kept++;
  }
  expect(left, "the jobs ended, every binding citing a deleted source purged, every binding citing the kept source untouched").toEqual({ jobs: 0, purged: bindings, kept: bindings });
}, 600_000);
