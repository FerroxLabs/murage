// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner's bindings step (memory-revocation.ts bindingsStep, BINDINGS_PASS_OWED) + this witness + the Sentinel pending figures
// as fed by the runner = q1026-revokestorm (ledger M03 term (2), MAIN-RULING :23258 (B) pick (a), :23296); purgeEvolutionBinding and the
// deletion commit (message-db.ts deleteThread -> capture.ts captureThreadDeletion) are unchanged; M03 40-min rig = q1026-catchupwrites;
// rulings = MAIN.
// A binding's check reads only the binding and the installation's forgotten state, never the job, so N queued deletions were N identical
// passes over every binding. A job about to start its pass now skips it while another readable queued job owes its own unstarted pass.
// Entry point: the real runner (wakeMemoryRevocation -> its tick -> stepJobRow -> advanceRevocationJob -> bindingsStep) on the app's
// database(), each conversation deleted by message-db.ts deleteThread (the owner's delete route runs it: index.ts store.deleteTask ->
// store.ts deleteThreadRecord; boot triage the same: index.ts deleteThreadRows); not the HTTP request on a booted server. Counted
// unit: bindings passes, i.e. bindings page reads that start the first subject at rowid 0 (a job's pass start; a resumed pass is not one).
// PRIVACY INVARIANT: the job queue is never empty (and pending_revocations never 0) while a binding that copied a deleted conversation's
// evidence is unrevoked; when the queue empties every such binding is revoked and no binding citing a kept source changed.
import { mkdirSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { pendingRevocationFigures, resetPendingRevocationsForTests } from "../health/pending-revocations.ts";
import { ioBudget } from "../io-budget.ts";
import * as messages from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { EVOLUTION_BINDING_SUBJECTS } from "./evolution-forgetting.ts";
import { INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import { markerWorkPending } from "./revoke-marker.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const PER_THREAD = 6, INLINE_MS0 = INLINE_REVOCATION.ms, SUBJECT = "procedure-review";
// runaway caps only (fake seconds), never a pass condition
const MAX_TICKS = 6_000, STALL = 240, TICK = 500;
let db: DatabaseSync, passes = 0, recording = false, fail: string | null = null, failHold: string | null = null;
const n = (sql: string, ...args: unknown[]) => Number(Object.values(db.prepare(sql).get(...(args as never[]))!)[0]);
const jobRows = () => db.prepare(`SELECT id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${REVOCATION_JOB_SUBJECT}' AND state IN ('granted','revoked') ORDER BY rowid`).all() as Array<{ id: string; intent: string }>;
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const thread = (t: number) => `bindpass-thread-${t}`;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetPendingRevocationsForTests(); });
afterEach(() => {
  stopMemoryRevocation(); vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock();
  INLINE_REVOCATION.ms = INLINE_MS0; resetRevokeWriteBudget(); passes = 0; recording = false; fail = null; failHold = null;
  closeDatabase(); removeTempDirSync(DATA_DIR);
});

/** The app's database() with `threads` conversations (one source each) and a kept one; PER_THREAD procedure-review bindings citing each
 * conversation's source and as many citing the kept source, interleaved by rowid. The bindings page read is counted (a pass start when it
 * reads the first subject from rowid 0); `fail` makes that job row's writes throw (the runner backs the row off) while the `failHold` row is
 * queued, then lets the next one through. */
function store(threads: number): void {
  db = database();
  const prepare = db.prepare.bind(db);
  (db as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    if (/FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=\? AND rowid>\?/.test(sql)) {
      const f = statement.all.bind(statement) as (...args: never[]) => unknown[];
      (statement as unknown as Record<string, unknown>).all = (...args: never[]) => { if (recording && args[0] === EVOLUTION_BINDING_SUBJECTS[0] && Number(args[1]) === 0) passes++; return f(...args); };
    }
    return statement;
  };
  db.function("bindpass_fail", (id: unknown) => { if (fail !== null && id === fail) { if (failHold !== null) return 1; fail = null; } return 0; });
  db.exec(`CREATE TEMP TRIGGER bindpass_fail_u BEFORE UPDATE ON memory_scope_bindings WHEN bindpass_fail(old.id) BEGIN SELECT RAISE(ABORT,'bindpass witness fault'); END;
    CREATE TEMP TRIGGER bindpass_fail_d BEFORE DELETE ON memory_scope_bindings WHEN bindpass_fail(old.id) BEGIN SELECT RAISE(ABORT,'bindpass witness fault'); END;`);
  const fx = new WritetimeFixture(db);
  db.exec("BEGIN IMMEDIATE");
  for (let t = 0; t < threads; t++) fx.source(`bindpass-source-${t}`, "s-room", { thread: thread(t), message: `m-${t}` });
  fx.source("bindpass-kept-source", "s-room", { thread: "bindpass-kept-thread", message: "m-kept" });
  const add = db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,'s-room','system',?,0,'granted',?)");
  for (let i = 0; i < PER_THREAD; i++) for (let t = 0; t <= threads; t++) {
    const source = t < threads ? `bindpass-source-${t}` : "bindpass-kept-source";
    add.run(`${SUBJECT}:${t < threads ? `t${t}` : "kept"}-${i}`, SUBJECT, JSON.stringify({ evidence: [{ kind: "source", id: source, revision: 1 }], proposedText: "suggestion words", status: "pending" }));
  }
  db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
  db.exec("COMMIT");
  INLINE_REVOCATION.ms = 0;
}
/** Bindings citing a deleted conversation's source still unrevoked (words kept), and kept-source bindings changed. */
const left = (threads: number) => {
  let unrevoked = 0, keptChanged = 0;
  for (const row of db.prepare(`SELECT id,state,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${SUBJECT}'`).all() as Array<{ id: string; state: string; intent: string }>) {
    const intent = JSON.parse(row.intent), kept = row.id.startsWith(`${SUBJECT}:kept-`);
    if (kept && (row.state !== "granted" || intent.proposedText !== "suggestion words")) keptChanged++;
    if (!kept && Number(row.id.slice(SUBJECT.length + 2).split("-")[0]) < threads && (row.state !== "revoked" || intent.proposedText !== undefined)) unrevoked++;
  }
  return { unrevoked, keptChanged };
};
function startRunner(): void {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  // one slice per tick (the runner's own pause option), so every read below sits between two runner slices. sliceMs 0.01: the bindings
  // step ends at the slice's deadline after its first row (W-BINDSLICE), so a pass spans ticks whatever else the slice holds (with no
  // marker walk sharing the slice, as on the SIMPLE revoke build, a 24-binding pass otherwise ends inside one tick and rows (1)/(4) never
  // see a job mid-pass; q1026-l5revokewalk r41 merge of dev/1026-next)
  wakeMemoryRevocation(() => database(), { busy: () => false, pauseMs: TICK, sliceMs: 0.01 });
}
/** Ticks the runner until `until` or the queue and the marker are empty (or a cap); `each` reads after every tick. */
async function tick(threads: number, until: () => boolean = () => false, each: () => void = () => {}): Promise<void> {
  let last = "", same = 0;
  for (let i = 0; i < MAX_TICKS && same < STALL && (jobRows().length > 0 || markerWorkPending(db)) && !until(); i++) {
    // startRun schedules at zero. Advancing a full pause immediately can run both jobs before the first read.
    await loopTurn(); await vi.advanceTimersByTimeAsync(i === 0 ? 0 : TICK); await loopTurn();
    each();
    const now = JSON.stringify([jobRows(), left(threads)]); same = now === last ? same + 1 : 0; last = now;
  }
}
const deleteThreads = (from: number, to: number) => { for (let t = from; t < to; t++) messages.deleteThread(thread(t)); };
/** The job row a conversation's deletion queued (rowid order = deletion order here). */
const rewrite = (index: number, edit: (job: Record<string, any>) => string) => { const row = jobRows().filter(r => JSON.parse(r.intent).cause === "thread-deletion")[index]!; db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(edit(JSON.parse(row.intent)), row.id); return row.id; };
const midRowid = () => n(`SELECT rowid FROM memory_scope_bindings WHERE id='${SUBJECT}:kept-${PER_THREAD >> 1}'`);

type Row = { threads: number; passes: number; setup?: () => void; restart?: boolean; overtake?: boolean };
const ROWS: Array<[string, Row]> = [
  ["(1) 3 deletions queued: one pass, every thread's bindings revoked, pending_revocations >= 1 until the last pass ends", { threads: 3, passes: 1 }],
  // the older job's writes fault (each one a backoff) until the newer job's row has ended: the newer job overtakes it (guard below)
  ["(2) the other job sits out a backoff: this job skips, the other carries the pass after its backoff", { threads: 2, passes: 1, overtake: true, setup: () => { [fail, failHold] = jobRows().filter(r => JSON.parse(r.intent).cause === "thread-deletion").map(r => r.id) as [string, string]; } }],
  // the older job already skipped its pass (bindings is behind it) and sits out a backoff in its later phases: the newer job, reaching its
  // pass, has nobody left to lean on and runs it (self-review r33 High 1)
  ["(2b) the job that skipped sits out a backoff after its skip: the other job runs its own pass", { threads: 2, passes: 1, overtake: true, setup: () => { rewrite(0, job => JSON.stringify({ ...job, phases: ["learning", "done"], c: null })); [fail, failHold] = jobRows().filter(r => JSON.parse(r.intent).cause === "thread-deletion").map(r => r.id) as [string, string]; } }],
  // the older job (deletion 0) runs from its first phase; the newer one is already mid-pass (an earlier run's cursor past the first half)
  ["(3) the other job is already mid-pass: this job runs its own pass", { threads: 2, passes: 1, setup: () => { rewrite(1, job => JSON.stringify({ ...job, phases: ["bindings", "learning", "done"], c: { k: EVOLUTION_BINDING_SUBJECTS.indexOf(SUBJECT), after: midRowid() } })); } }],
  ["(4) restart between a skip and the last pass", { threads: 2, passes: 1, restart: true }],
  // the newer job's row in a format this build cannot read (stepJobRow: v !== 2): it is rewalked (carryPhases keeps bindings), so it is not a pass to lean on
  ["(5) the other job's row is unreadable and rewalked: this job runs its own pass", { threads: 2, passes: 2, setup: () => { rewrite(1, job => JSON.stringify({ ...job, v: 1 })); } }],
  ["(6) one job alone: unchanged", { threads: 1, passes: 1 }],
];

it.each(ROWS)("W-BINDPASS %s", async (label, row) => {
  store(row.threads);
  startRunner();
  // the runner's next-job read finds the queue empty, so the Sentinel figures are known before the deletions
  await tick(0, () => false); await loopTurn(); await vi.advanceTimersByTimeAsync(1000);
  expect(pendingRevocationFigures().pending_revocations, "setup: the runner read an empty queue, the figure is known").toBe(0);
  stopMemoryRevocation();
  deleteThreads(0, row.threads);
  row.setup?.();
  expect({ jobs: jobRows().length >= row.threads, ...left(row.threads) }, "setup: each deletion queued its job, every binding is granted").toEqual({ jobs: true, unrevoked: PER_THREAD * row.threads, keptChanged: 0 });
  recording = true;
  const reads: Array<{ pending: number | null; unrevoked: number; ids: string[] }> = [];
  const each = () => {
    reads.push({ pending: pendingRevocationFigures().pending_revocations, unrevoked: left(row.threads).unrevoked, ids: jobRows().map(r => r.id) });
    if (failHold !== null && !reads.at(-1)!.ids.includes(failHold)) failHold = null;
  };
  const [older, newer] = jobRows().map(r => r.id);
  startRunner();
  if (row.restart) {
    const first = jobRows()[0]!.id;
    await tick(row.threads, () => !jobRows().some(r => r.id === first), each);
    expect(jobRows().length, "setup: the first job ended and another is still queued before the restart").toBeGreaterThan(0);
    expect(jobRows().some(r => r.id === first)).toBe(false);
    expect(passes, "the skip committed before the last pass starts").toBe(0);
    stopMemoryRevocation(); closeDatabase(); store0Reopen();
    startRunner();
  }
  await tick(row.threads, () => false, each);
  process.stdout.write(`Q26BINDPASS ${label.slice(0, 3)} passes=${passes} reads=${reads.length} jobs=${jobRows().length}\n`);
  expect(fail, "setup: a planted backoff fault fired").toBeNull();
  if (row.overtake) expect(reads.some(r => r.ids.includes(older!) && !r.ids.includes(newer!)), "setup: the newer job ended while the backed-off older one was still queued").toBe(true);
  // the privacy invariant: the queue emptied with every binding citing a deleted conversation revoked, none citing the kept source changed
  expect({ jobs: jobRows().length, ...left(row.threads) }, "queue empty, every deleted conversation's binding revoked, kept ones untouched").toEqual({ jobs: 0, unrevoked: 0, keptChanged: 0 });
  // the behaviour (M03): how many bindings passes the queue ran
  expect(passes, "bindings passes the queued deletions ran").toBe(row.passes);
  if (label.startsWith("(1)")) {
    // Sentinel's pending_revocations (MAIN-RULING :23296): a number at every read, >= 1 while any copied binding is unrevoked, 0 at the end
    expect(reads.length > 0 && reads.every(r => typeof r.pending === "number"), "every read of pending_revocations is a number").toBe(true);
    expect(reads.filter(r => r.unrevoked > 0).length, "reads taken while a copied binding was unrevoked").toBeGreaterThanOrEqual(2);
    expect(reads.filter(r => r.unrevoked > 0 && r.pending! < 1), "reads with a copied binding unrevoked and pending_revocations 0").toEqual([]);
    expect(reads.map(({ pending, unrevoked }) => ({ pending, unrevoked })).at(-1), "pending_revocations 0 only once every thread's bindings are revoked").toEqual({ pending: 0, unrevoked: 0 });
  }
}, 600_000);

/** A restart: the app's connection reopened on the same data dir, the witness's counter on it again. */
function store0Reopen(): void {
  db = database();
  const prepare = db.prepare.bind(db);
  (db as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    if (/FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=\? AND rowid>\?/.test(sql)) {
      const f = statement.all.bind(statement) as (...args: never[]) => unknown[];
      (statement as unknown as Record<string, unknown>).all = (...args: never[]) => { if (recording && args[0] === EVOLUTION_BINDING_SUBJECTS[0] && Number(args[1]) === 0) passes++; return f(...args); };
    }
    return statement;
  };
}
