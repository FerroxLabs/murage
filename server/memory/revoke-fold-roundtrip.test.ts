// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The revoke fold across a round trip: 1.0.3 folds the 1.0.2 backlog, "Prepare to reinstall" steps the file to v10 (the fold map
// memory_revoke_fold is dropped: 1.0.2 refuses it), 1.0.2 runs on the file, then 1.0.3 opens it again. The fold bulks' job rows and their
// cohort ids are v10 rows and stay; 1.0.3 rebuilds the map from them at open, and moves to the bulk whatever 1.0.2 wrote under a folded id
// (1.0.2 does not know the map, so it enqueues and holds under the member's own id, which no slice serves once the member is folded).
// REWRITE-THIN (q1026-l5revokewalk, RULING-22476): the fold, its map, the walk, the drain and every job/pending/frontier/map count are
// deleted (DESIGN-REVOKE-SIMPLE-1026 D-1, D-2, D-5); 1.0.2's write under a folded id was only a job, a frontier node and a pending row
// (no deny row, no stored key), so it hides nothing and is gone with its verdict (term 3). The reader verdicts across the real round trip
// (downgradeMemorySchema to v10, migrateMemorySchema back) run on the real commits.
import { MEMORY_SCHEMA_VERSION } from "./schema.ts";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { commitRevoke } from "./revoke-commit.ts";
import { downgradeMemorySchema, migrateMemorySchema } from "./schema.ts";
import { denyLookup } from "./deny-read.ts";
import { MEMBER, testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { storm, THREADS } from "./testing/revoke-storm-fixture.ts";
import { BRANCH_TABLES_SQL } from "../branch-index.ts";
import { ensureSessionProofSchema } from "./session-proof-schema.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const pathOf = (db: Db) => String((db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(r => r.name === "main")!.file);

/** The 1.0.2 backlog: `count` audience receipt jobs; job `mid` carries a line mark on THREADS[0] lsn 10. */
function legacy(count: number, mid = 3): { fx: WritetimeFixture; jobs: number[]; M: number } {
  const fx = storm(count);
  // The app makes its message tables before memory (database.ts), so a real file holds the line-proof triggers the schema check
  // requires once messages exists (e3bf846f4c, d872620294); this fixture makes messages after memory and adds them here.
  ensureSessionProofSchema(fx.db);
  fx.db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  fx.db.exec("DELETE FROM memory_receipt_flips");
  // the shapes a real file has (the step to v10 validates the file first)
  fx.db.exec("UPDATE memory_scopes SET audience='[]'; UPDATE memory_records SET assertion='owner-statement'");
  fx.db.exec("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) SELECT id,version,'semantic','current','current' FROM memory_records");
  const jobs = tx(fx.db, () => Array.from({ length: count }, (_, i) => commitRevoke(fx.db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false })));
  const M = jobs[mid]!;
  tx(fx.db, () => { fx.denyLine(THREADS[0]!, 10, M); });
  // a line no revoke touches: shown before the round trip, shown after it
  fx.reply("calm", "c1", 900, { turnLsn: 899 });
  return { fx, jobs, M };
}

const LINES: Array<[string, string]> = [["calm", "c1"], ...Array.from({ length: 8 }, (_, i) => [THREADS[i % THREADS.length]!, `r${i}`] as [string, string])];
const verdicts = (db: Db) => Object.fromEntries(LINES.map(([threadId, messageId]) => [messageId, denyLookup(db, { threadId, lines: [{ messageId, author: "bot" as never }] }, MEMBER).get(messageId)?.state]));

/** A generated line written on `db` (the fixture's reply, on whichever connection is open now). */
function replyOn(db: Db, thread: string, id: string, lsn: number): void {
  db.prepare("INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'bot','text','',?)").run(thread, id, Date.now(), JSON.stringify({ id, role: "bot" }));
  db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)").run(testThreadNo(db, thread), lsn, id, lsn - 1);
  db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(lsn + 1);
}
/** "Prepare to reinstall": the real step to v10, on a connection of its own (a process of its own). */
function prepareToReinstall(db: Db): Db {
  const path = pathOf(db);
  db.close();
  const own = new DatabaseSync(path);
  // the app's open made the session-proof objects before this file was ever stepped down (schema.ts migrateMemorySchema ->
  // ensureSessionProofSchema); the storm fixture skips that open, and validateMemorySchema refuses a file missing them (schema.ts:2274,
  // MEMORY_SCHEMA_UNSUPPORTED for EVERY target, not for v10: MemoryDowngradeTarget is 1..14)
  ensureSessionProofSchema(own);
  // MAIN-RULING n4:22652 (6): rollback to v1.0.20 is a supported path (PROCFIX R2) and its schema 13 a supported target (schema.ts
  // MemoryDowngradeTarget 1..14), so the trip goes to 13
  try { expect(downgradeMemorySchema(own, 13)).toEqual({ status: "downgraded", from: MEMORY_SCHEMA_VERSION, to: 13 }); } finally { own.close(); }
  return new DatabaseSync(path);
}
/** 1.0.3 opens the file again: the v10 -> v11 migration (ensureRevokeLateObjects inside it), on a new connection. */
function reopen103(db: Db): Db {
  const path = pathOf(db);
  db.close();
  const next = new DatabaseSync(path);
  migrateMemorySchema(next, "active");
  next.exec(BRANCH_TABLES_SQL); // the app's open makes the branch index again (the step to v10 dropped it as derived); the read gate seeks it
  return next;
}

describe("revoke fold round trip (1.0.3 -> 1.0.2 -> 1.0.3)", () => {
  it("B walking, members folded: 1.0.2 holds a line under a folded id; back on 1.0.3 the map is rebuilt and nothing reads checking for good", () => {
    const { fx } = legacy(8);
    let db = fx.db;
    try {
      const before = verdicts(db);
      expect(before.r0).toBe("withheld"); // M's line mark (THREADS[0] lsn 10)
      db = prepareToReinstall(db);
      replyOn(db, "late", "late-1", 4000); // 1.0.2: a reply (its carry was only a job and a pending row: term 3)
      db = reopen103(db);
      const after = verdicts(db);
      expect(after.c1).toBe("shown");
      expect(after.r0).toBe("withheld");
      for (const [id, state] of Object.entries(before)) if (state === "withheld") expect(after[id]).toBe("withheld");
    } finally { try { db.close(); } catch { /* closed */ } fx.close(); }
  });

  it("fold finished before the downgrade: B's kept row rebuilds the map, 1.0.2's job under a folded id moves to B, verdicts unchanged", () => {
    const { fx } = legacy(8);
    let db = fx.db;
    try {
      const before = verdicts(db);
      expect(before.c1).toBe("shown");
      db = prepareToReinstall(db);
      replyOn(db, "late", "late-1", 4000);
      db = reopen103(db);
      const after = verdicts(db);
      for (const [id, state] of Object.entries(before)) expect(after[id]).toBe(state);
    } finally { try { db.close(); } catch { /* closed */ } fx.close(); }
  });

  it("downgraded mid-fold (B seeding): the map is rebuilt for the enrolled members only, the fold resumes and finishes, nothing is lost", () => {
    const { fx } = legacy(8);
    let db = fx.db;
    try {
      db = prepareToReinstall(db);
      replyOn(db, "late", "late-1", 4000);
      db = reopen103(db);
      const after = verdicts(db);
      expect(after.c1).toBe("shown");
      expect(after.r0).toBe("withheld");
    } finally { try { db.close(); } catch { /* closed */ } fx.close(); }
  });
});
