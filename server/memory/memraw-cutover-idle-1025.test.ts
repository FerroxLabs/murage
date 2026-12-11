// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-memraw-cutover D4, the idle pass (MAIN-RULING n4:12388 answering :12011: Medium, a function-level witness on the one-line
// returns, no new io-budget knob). index.ts onIdleConsolidation asks two functions for old-store work: pendingBotRevealJobs (idle reveal
// scan) and pendingMemoryConsolidationJobs (idle consolidation). With the 1.0.25 core switched on (MURAGE_MEMCORE=1) both hand the idle
// pass nothing, so it captures no reveal and learns no fact into the old store. Each row seeds one job that is pending, asks with the
// switch on FIRST (the scan state is untouched by an early return), then asks again with the switch off as the positive control: the same
// job is handed out, so the seeded job really was pending. The switched-on ask also writes nothing (no scan mark, no receipt) on the
// connection it uses. Owners: these witnesses and both gates = q1025-memraw-cutover.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { pendingMemoryConsolidationJobs } from "./consolidate.ts";
import { pendingBotRevealJobs, resetRevealScan } from "./reveal-capture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const switchBefore = process.env.MURAGE_MEMCORE;
const setSwitch = (on: boolean) => { if (on) process.env.MURAGE_MEMCORE = "1"; else delete process.env.MURAGE_MEMCORE; };
beforeEach(() => { setSwitch(false); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster({ bots: [{ id: "moss", threadId: "private" }], groups: [] }); resetRevealScan(); });
afterEach(() => { if (switchBefore === undefined) delete process.env.MURAGE_MEMCORE; else process.env.MURAGE_MEMCORE = switchBefore; });

/** One completed capture job over an active source in the bot's direct chat (the shape reveal-scan-mark.test.ts seeds). */
function completedJob(id: string, speaker: string) {
  const db = database(), scope = ensureScope("bot", "moss");
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'private',?,NULL,1,?,'text',?,'settled',NULL,'active')").run(`s-${id}`, scope, `m-${id}`, `h-${id}`, speaker);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,1)").run(`s-${id}`, `h-${id}`, JSON.stringify({ text: `words of ${id}` }));
  db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,retry_at,attempts,lease_until,policy_revision,deletion_epoch) VALUES(?,?,1,'capture','1','complete',0,0,0,0,0)").run(id, `s-${id}`);
  return scope;
}
/** Rows written on the server's own connection so far (the scans write their marks through it). */
const written = () => Number((database().prepare("SELECT total_changes() AS n").get() as { n: number }).n);

it("W-D4-IDLE-REVEAL with the switch on the idle reveal scan hands out no job; with it off the same completed bot line is handed out", () => {
  completedJob("idle-reveal-job", "assistant");
  setSwitch(true);
  const before = written();
  expect(pendingBotRevealJobs(4)).toEqual([]);
  expect(written() - before).toBe(0);
  setSwitch(false);
  expect(pendingBotRevealJobs(4)).toEqual(["idle-reveal-job"]);
});

// Two partial slices and one job per ask: the scan's cursor (consolidate.ts consolidationScanCursor) is not moved by a switched-on ask, so
// the first switched-off ask still hands out the first slice, then the second (a guard after the scan would move it past the first).
it("W-D4-IDLE-CONSOLIDATE with the switch on the idle consolidation scan hands out no job; with it off the same partial slices are handed out in order", () => {
  for (const job of ["idle-consolidate-first", "idle-consolidate-second"]) {
    const scope = completedJob(job, "owner");
    database().prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','consolidation-pending',0,'granted',?)").run(`consolidation:${job}`, scope, JSON.stringify({ status: "partial", cursor: 16, jobId: job }));
  }
  setSwitch(true);
  const before = written();
  expect(pendingMemoryConsolidationJobs(1)).toEqual([]);
  expect(written() - before).toBe(0);
  setSwitch(false);
  expect([pendingMemoryConsolidationJobs(1), pendingMemoryConsolidationJobs(1)]).toEqual([["idle-consolidate-first"], ["idle-consolidate-second"]]);
});
