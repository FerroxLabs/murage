// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 warm memory on the 1.0.23 train: the v15 step renames memory_deny_pending aside and copies it back (r5: the scope and thread_no
// tables are no longer rebuilt). A handle that has read a pending window holds the window summary's TEMP triggers (window-summary.ts); one of them,
// mem_c_ws_job_i, is ON memory_revoke_jobs and names memory_deny_pending in its WHEN. SQLite rewrites it to the renamed copy, the copy is
// dropped, and the next ALTER of the step failed with "no such table: main.memory_deny_pending_v14" (or _v13 on the way up). One row per
// rename site in schema.ts (SITES.md): the 15 -> 14 step, the 15 -> 13 and 15 -> 12 peels, and the 14 -> 15 and 13 -> 15 upgrades, each on a handle whose triggers are
// installed by the production reader before the step.
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BRANCH_TABLES_SQL } from "../branch-index.ts";
import { memoryLookup } from "./deny-read.ts";
import { memoryRefKey, type MemoryRef } from "./lineage-types.ts";
import { downgradeMemorySchema, migrateMemorySchema, validateMemorySchema } from "./schema.ts";
import { prepareWindowSummary } from "./window-summary.ts";
import { CONTENT, MESSAGES_SQL } from "./testing/writetime-fixture.ts";

const version = (db: DatabaseSync) => Number(db.prepare("SELECT schema_version FROM memory_meta").get()!.schema_version);
const armed = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM temp.sqlite_master WHERE type='trigger' AND name='mem_c_ws_job_i'").get());
function open() {
  const db = new DatabaseSync(":memory:");
  db.exec(MESSAGES_SQL);
  migrateMemorySchema(db, "active");
  db.exec(BRANCH_TABLES_SQL);
  db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('s-room','room','s-room','[]',0)");
  db.prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES('s-room',9,1)").run();
  return db;
}
/** The production reader: a content lookup reads the pending windows; prepareWindowSummary is the installer deny-read.ts windowsMemo
 * calls ahead of its memo read (once per handle, outside a transaction), so the summary triggers are on this handle as on a serving one. */
function read(db: DatabaseSync) {
  const ref: MemoryRef = { kind: "source", id: "a", version: 1 };
  const state = memoryLookup(db, [ref], CONTENT).get(memoryRefKey(ref))?.state;
  prepareWindowSummary(db);
  return state;
}

/** A v13 or v14 file reopened on a fresh handle (an older build's file at the next start): the reader arms the summary, then the upgrade runs. */
function olderHandle(from: 13 | 14): { db: DatabaseSync; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "warm-v15-tt-")), file = join(dir, "memory.db");
  const first = new DatabaseSync(file);
  first.exec(MESSAGES_SQL); migrateMemorySchema(first, "active"); first.exec(BRANCH_TABLES_SQL);
  first.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('s-room','room','s-room','[]',0)");
  first.prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES('s-room',9,1)").run();
  downgradeMemorySchema(first, from); first.close();
  const db = new DatabaseSync(file);
  return { db, done: () => { try { db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}
const SITES: Array<{ site: string; make: () => { db: DatabaseSync; done: () => void }; run: (db: DatabaseSync) => void; want: number; arm: "read" | "installer" }> = [
  { site: "schema.ts downgradeMemorySchema 15 -> 14 step", make: () => { const db = open(); return { db, done: () => db.close() }; }, run: db => { downgradeMemorySchema(db, 14); }, want: 14, arm: "read" },
  { site: "schema.ts downgradeMemorySchema 15 -> 13 (peels the warm step first)", make: () => { const db = open(); return { db, done: () => db.close() }; }, run: db => { downgradeMemorySchema(db, 13); }, want: 13, arm: "read" },
  { site: "schema.ts downgradeMemorySchema 15 -> 12 (peels the warm step first)", make: () => { const db = open(); return { db, done: () => db.close() }; }, run: db => { downgradeMemorySchema(db, 12); }, want: 12, arm: "read" },
  { site: "schema.ts migrateMemorySchema 14 -> 16 upgrade (through the 14 -> 15 step; v16 is q1026-portl5 ce93b7195d)", make: () => olderHandle(14), run: db => { migrateMemorySchema(db, "active"); }, want: 16, arm: "installer" },
  { site: "schema.ts migrateMemorySchema 13 -> 16 upgrade (through the 13 -> 15 steps; v16 is q1026-portl5 ce93b7195d)", make: () => olderHandle(13), run: db => { migrateMemorySchema(db, "active"); }, want: 16, arm: "installer" },
];

for (const { site, make, run, want, arm } of SITES) {
  it(`W-TT ${site}: the step runs on a handle with the window summary armed and leaves a valid file`, () => {
    const { db, done } = make();
    try {
      if (arm === "installer") prepareWindowSummary(db); else read(db); // a v13 or v14 handle cannot run the v15 reader; the installer arms it as that reader would
      expect(armed(db)).toBe(true); // precondition: the trigger that names memory_deny_pending is on this handle
      expect(() => run(db)).not.toThrow(); // W-TT-step: the behavioural line (base = the step without dropTempTriggersNamingRebuilt throws here)
      expect(() => validateMemorySchema(db)).not.toThrow();
      // a revoke job written on this handle after the step: the job trigger's WHEN reads the pending tables, never a dropped copy
      expect(() => db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(77,'inherit','{}',1,1,'mark','','active')").run()).not.toThrow(); // W-TT-job
      expect(version(db)).toBe(want);
    } finally { done(); }
  });
}
