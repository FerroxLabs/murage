// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-sendslow (this witness and the consolidate.ts judgeOwnerMessagesAtTurnEnd read); its call at turn end (index.ts prepareTerminalEvent)
// = q1025-cut6; MAIN rules.
// q1025-audit A7 (MAIN-RULING 2026-12-08T12:10:53Z): every owner send on an owner store logged "[sqlite] slow op=SELECT j.id,s.thread_id,s.message_id,
// s.speaker FROM memory_sources s JOIN memory ..." at 500-800 ms. 1.0.24 never ran this read (judgeOwnerMessagesAtTurnEnd is new in 1.0.25). With no
// sqlite_stat1 the planner walked every completed job (memory_jobs_pending status=?) and joined each to its source, so the read grew with the whole
// store, not with the thread. W-SS1: it enters through the thread (memory_sources_thread) and costs the same with 10 and with 60k jobs elsewhere.
// W-SS2: it still judges the thread's newest owner lines only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { database, transaction } from "../database.ts";
import { judgeOwnerMessagesAtTurnEnd } from "./consolidate.ts";
import { ensureScope } from "./policy.ts";
import { freshDataDir, THREAD } from "./testing/recall-fixture.ts";

beforeEach(() => { freshDataDir("active"); });
afterEach(() => { vi.restoreAllMocks(); });

const OTHER = 60_000;
let seq = 0;
/** n owner lines in `thread`, each with its completed capture job (capture.ts + jobs.ts row shapes). */
function owned(thread: string, n: number): string[] {
  const db = database(), scope = ensureScope("workspace", "sendslow-fixture"), ids: string[] = [];
  const source = db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,'h','text','owner','recorded',NULL,'active')");
  const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'h','{}',0)");
  const job = db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,policy_revision,deletion_epoch) VALUES(?,?,1,'capture','1','complete',0,0)");
  transaction(() => { for (let i = 0; i < n; i++) { const id = `s-${++seq}`; source.run(id, scope, thread, `m-${seq}`); version.run(id); job.run(`j-${seq}`, id); ids.push(`j-${seq}`); } });
  return ids;
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function cost(run: () => void): number {
  for (let i = 0; i < 3; i++) run();
  const times: number[] = [];
  for (let i = 0; i < 15; i++) { const t = performance.now(); run(); times.push(performance.now() - t); }
  return median(times);
}
/** The read judgeOwnerMessagesAtTurnEnd prepares, taken from its own call (not a copy of its text). */
function turnEndRead(): string {
  const db = database(), seen: string[] = [], prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => { seen.push(sql); return prepare(sql); });
  judgeOwnerMessagesAtTurnEnd(THREAD);
  vi.restoreAllMocks();
  const read = seen.find(sql => /FROM memory_sources s/.test(sql));
  expect(read, "the turn end reads the thread's owner lines").toBeTypeOf("string");
  return read!;
}

describe("W-SS1 the turn-end read enters through the thread, not through every completed job (A7 slow op on every owner send)", () => {
  it("its plan starts at memory_sources_thread and never walks memory_jobs by status", () => {
    owned(THREAD, 8);
    owned("other-thread", 200);
    const plan = database().prepare("EXPLAIN QUERY PLAN " + turnEndRead()).all(THREAD).map(row => String(row.detail));
    expect(plan, "plan").toEqual(expect.arrayContaining([expect.stringMatching(/^SEARCH s USING INDEX memory_sources_thread \(thread_id=\?\)/)]));
    expect({ first: plan[0], walksJobsByStatus: plan.some(step => /memory_jobs_pending/.test(step)) }).toMatchObject({ first: expect.stringMatching(/^SEARCH s /), walksJobsByStatus: false });
  });
  it("costs the same with 10 and with 60k completed jobs in other threads", () => {
    owned(THREAD, 8);
    owned("other-thread", 10);
    const few = cost(() => judgeOwnerMessagesAtTurnEnd(THREAD));
    owned("other-thread", OTHER - 10);
    expect(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE status='complete'").get()?.n).toBe(OTHER + 8);
    const many = cost(() => judgeOwnerMessagesAtTurnEnd(THREAD));
    // walking 60k completed jobs is tens of ms per turn end (base); entering by the thread stays near the 10-job cost
    expect({ few: Number(few.toFixed(2)), many: Number(many.toFixed(2)), flat: many < few * 4 + 3 }).toMatchObject({ flat: true });
  }, 120_000);
});

describe("W-SS2 the turn end still judges the thread's 8 newest owner lines", () => {
  it("re-owes the checkpoint debt of exactly the newest 8, not older ones or other threads", () => {
    const older = owned(THREAD, 4), newest = owned(THREAD, 8), elsewhere = owned("other-thread", 8);
    const db = database(), debt = db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,?,'system','checkpoint-disposition',0,'granted',?)");
    const scope = ensureScope("workspace", "sendslow-fixture");
    for (const id of [...older, ...newest, ...elsewhere]) debt.run("checkpoint-debt:" + id, scope, JSON.stringify({ disposition: "no-current-completed-evidence" }));
    judgeOwnerMessagesAtTurnEnd(THREAD);
    const owed = db.prepare("SELECT id FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending' ORDER BY id").all().map(row => String(row.id).slice("checkpoint-debt:".length));
    expect(owed.sort()).toEqual([...newest].sort());
  });
});
