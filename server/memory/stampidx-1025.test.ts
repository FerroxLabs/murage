// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-idlefix r3 (MAIN-RULING 2026-12-08 06:2x (2)): the learning-fence stamp read (learning-send.ts STAMP_SQL) must not walk the
// revocation-job rows of memory_scope_bindings. A held revoke backlog leaves thousands of job rows on an owner store, and every fence
// sample walked all of them: Sean's idle "[sqlite] slow op=SELECT (SELECT (policy_revision-deletion_epoch)..." line.
// W-SI1: the cost of a fence sample (sampleLearningFence) and of a gate check (learningGate check) does not grow with the job rows.
// W-SI2: the stamp still sees every row it saw before: a binding written in each key range moves it, a job row or a quiet row does not.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { learningGate, sampleLearningFence } from "./learning-send.ts";
import { ensureScope } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { closeDatabase(); });

const JOBS = 150_000;
let seq = 0;
function bind(scope: string, type: string, subject: string, intent = "{}"): void {
  database().prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,?,?,?,0,'granted',?)")
    .run(`b-${++seq}`, scope, type, subject, intent);
}
function jobs(scope: string, n: number, subject = "memory-revocation"): void {
  // the runner's queue rows (memory-revocation.ts startRevocationJob shape: a JSON intent per held revoke)
  transaction(() => { for (let i = 0; i < n; i++) bind(scope, "system", subject, JSON.stringify({ revokeId: `r-${i}`, cursor: i, phase: "records", pad: "x".repeat(120) })); });
}
const scope = () => { setMemoryMode("active"); return ensureScope("workspace", "stampidx-fixture"); };
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function cost(run: () => void): number {
  for (let i = 0; i < 3; i++) run();
  const times: number[] = [];
  for (let i = 0; i < 15; i++) { const t = performance.now(); run(); times.push(performance.now() - t); }
  return median(times);
}

describe("W-SI1 a fence sample does not walk the revocation job rows (rig: slow stamp reads ~0/min)", () => {
  // SITES.md: both production readers of the stamp, readCounter via sampleLearningFence and via the gate's re-check. Each site is built
  // after the rows are in place; only the read itself is timed (the gate's sample is taken outside the timed check: Astra pass 1 High).
  const sites: [string, () => () => void][] = [
    ["sampleLearningFence (learning-send.ts sample)", () => () => { expect(sampleLearningFence()?.stamp).toBeTypeOf("string"); }],
    ["learningGate check (learning-send.ts current)", () => {
      const at = sampleLearningFence();
      expect(at?.stamp).toBeTypeOf("string");
      const gate = learningGate("extraction", at);
      return () => { gate.check(); };
    }],
  ];
  it.each(sites)("%s costs the same with 10 and with 150k job rows", (_name, site) => {
    const s = scope();
    for (const t of ["human-thread", "person", "workspace-member"]) bind(s, t, `${t}-1`);
    jobs(s, 10);
    const few = cost(site());
    jobs(s, JOBS - 10);
    expect(database().prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='memory-revocation'").get()?.n).toBe(JOBS);
    const many = cost(site());
    // a walk of 150k rows is tens of ms per read (the full-walk read at base); an indexed read stays near the 10-row cost
    expect({ few: Number(few.toFixed(2)), many: Number(many.toFixed(2)), flat: many < few * 4 + 3 }).toMatchObject({ flat: true });
  }, 120_000);
});

describe("W-SI2 the stamp still covers every row outside the left-out subjects", () => {
  const rows: [string, string, string, boolean][] = [
    ["a type before 'system'", "person", "p-2", true],
    ["a type after 'system'", "workspace-member", "w-2", true],
    ["a system subject before every left-out one", "aaa-grant", "x", true],
    ["a system subject between left-out ones", "memory-evolution-corpus", "x", true],
    ["a system subject after every left-out one", "zzz-grant", "x", true],
    ["a revocation job row", "memory-revocation", "x", false],
    ["a quiet row (checkpoint-pending)", "checkpoint-pending", "x", false],
  ];
  it.each(rows)("%s: moves the stamp = %s", (_name, a, b, moves) => {
    const s = scope();
    jobs(s, 50);
    const before = sampleLearningFence()?.stamp;
    expect(before).toBeTypeOf("string");
    // system rows carry the subject in subject_id; other types the subject id
    if (a === "person" || a === "workspace-member") bind(s, a, b); else bind(s, "system", a);
    const after = sampleLearningFence()?.stamp;
    expect(after).toBeTypeOf("string");
    expect(after !== before).toBe(moves);
  });
});
