// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 W1, A1): the first open of an older file writes the migration's transaction and then
// the older build's settle in a second one, before the checkpoint worker exists. Each stays under the 64 MiB log bound on its own; the
// opening connection copies its log between them (database.ts copyOpenLog), so the settle restarts the log instead of appending to it.
// Entry: the production open (database()) on a file stepped back to v14 by the real downgrade. The migration rebuilds memory_deny_pending
// (schema.ts V15_UP_COPY) in its one transaction; the settle deletes an undoing older-build job's rows (revoke-commit.ts settleIn step 5).
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { downgradeInstallationMemorySchema } from "../installation-memory-downgrade.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { mkdirSync } from "node:fs";
import { MEMORY_SCHEMA_VERSION } from "./schema.ts";
import { denyLookup } from "./deny-read.ts";
import { MESSAGES_SQL, testThreadNo } from "./testing/writetime-fixture.ts";
import { BRANCH_TABLES_SQL } from "../branch-index.ts";
import { INLINE_REVOCATION, stopMemoryRevocation } from "./memory-revocation.ts";

const MiB = 1024 * 1024, BOUND = 64 * MiB;
const inline = { ...INLINE_REVOCATION };
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  INLINE_REVOCATION.rows = 1; INLINE_REVOCATION.ms = 0; stopMemoryRevocation();
});
afterEach(() => { stopMemoryRevocation(); Object.assign(INLINE_REVOCATION, inline); vi.restoreAllMocks(); closeDatabase(); });

const n = (db: DatabaseSync, sql: string, ...args: Array<string | number>) => Number(Object.values(db.prepare(sql).get(...args) ?? { x: NaN })[0]);
// (f) a line the old build forgot (a finished line revoke's range over it) reads withheld BY that range (the verdict and its reason)
const forgotten = (db: DatabaseSync) => denyLookup(db, { threadId: "fixture-forgot", lines: [{ messageId: "forgot", author: "generated" }] }, { audience: null }).get("forgot");
const WITHHELD_BY_RANGE = { state: "withheld", reason: "deny-range" };
const pad = (i: number) => `fixture-thread-${String(i).padStart(8, "0")}-${"p".repeat(160)}`;

it("W1 first open after update: the migration's and the settle's transactions each restart the log, so the open stays within 64 MiB", async () => {
  let db = database();
  // an undoing older-build job (the settle ends it) and a done one whose pending rows the migration copies (ROWS are fixture names only)
  const job = db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk','{\"kind\":\"bulk\",\"cause\":\"u2\"}',?,?,?,'',?)");
  job.run(7, 5, 5, "flow", "undoing");
  // (f) fixture: job 3 (done) forgot the generated line "forgot" at lsn 10 (its range from 9 is what the old build reads as withheld)
  job.run(3, 12, 12, "mark", "done");
  db.exec(MESSAGES_SQL); db.exec(BRANCH_TABLES_SQL);
  db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('fixture-forgot','forgot',1,'bot','text','',?)").run(JSON.stringify({ id: "forgot", role: "bot" }));
  db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,10,'forgot',9,NULL,NULL)").run(testThreadNo(db, "fixture-forgot"));
  db.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('fixture-forgot',9,12,3,'line')").run();
  db.prepare("UPDATE memory_lsn SET next=max(next,20) WHERE id=1").run();
  db.exec("BEGIN");
  const pending = db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,?,?)");
  const scope = db.prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,?,?)");
  for (let i = 0; i < PENDING_ROWS; i++) pending.run(pad(i), 6, 0);
  for (let i = 0; i < SCOPE_ROWS; i++) scope.run(pad(i), 6, 7);
  db.exec("COMMIT");
  expect(forgotten(db), "(f) before the step back").toEqual(WITHHELD_BY_RANGE);
  closeDatabase();
  await downgradeInstallationMemorySchema(DATA_DIR, 14);
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
  expect(n(raw, "SELECT schema_version FROM memory_meta WHERE id=1")).toBe(14);
  expect(n(raw, "SELECT count(*) FROM memory_revoke_jobs WHERE revoke_id=7 AND state='undoing'")).toBe(1);
  // (f) read-only look at the older file before the open: the forgetting row is there as the old build wrote it
  expect(n(raw, "SELECT count(*) FROM memory_deny_range WHERE thread_id='fixture-forgot' AND revoke_id=3")).toBe(1);
  raw.close();
  const file = join(DATA_DIR, "messages.db");
  try { statSync(`${file}-wal`); throw new Error("the fixture's file must start with no log"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }

  // the physical log at every COMMIT of the open (it only grows inside a transaction, so its peak is at a commit), and what each added
  // the physical log at every COMMIT of the open (it only grows inside a transaction, so its peak is at a commit), and the bytes that
  // transaction wrote: its growth, or all of the file when the transaction restarted the log (the header's salt changed)
  const commits: Array<{ wal: number; added: number }> = [];
  const head = () => { try { const bytes = readFileSync(`${file}-wal`); return { size: statSync(`${file}-wal`).size, salt: bytes.subarray(16, 24).toString("hex") }; } catch { return { size: 0, salt: "" }; } };
  let begun = head();
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (/^\s*BEGIN/i.test(sql)) begun = head();
    const out = exec.call(this, sql);
    if (/^\s*COMMIT/i.test(sql)) { const now = head(); commits.push({ wal: now.size, added: now.salt === begun.salt ? now.size - begun.size : now.size }); }
    return out;
  });
  db = database();
  vi.mocked(DatabaseSync.prototype.exec).mockRestore();
  const big = commits.filter(commit => commit.wal > 4 * MiB);
  console.info(`W1 commits=${commits.length} over 4 MiB: ${big.map(commit => `wal=${commit.wal} added=${commit.added}`).join(" | ")}`);
  expect(n(db, "SELECT schema_version FROM memory_meta WHERE id=1")).toBe(MEMORY_SCHEMA_VERSION);
  // (f) right after the open (its last step): the line the old build forgot still reads withheld
  expect(forgotten(db), "(f) after the first open").toEqual(WITHHELD_BY_RANGE);
  // (o) the settle ran: the undoing job ended and its rows are gone
  expect(n(db, "SELECT count(*) FROM memory_revoke_jobs WHERE revoke_id=7 AND state='undone'")).toBe(1);
  expect(n(db, "SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id=7")).toBe(0);
  // each transaction alone is under the bound: what the copy between them separates
  expect(big.length, "the migration and the settle each write a large transaction").toBeGreaterThanOrEqual(2);
  for (const commit of big) expect(commit.added, "no single transaction is over 48 MiB by itself").toBeLessThanOrEqual(48 * MiB);
  // (s) the settle restarts the log the migration left (DESIGN-M300-FIRSTOPEN-WAL-1026 A1, database.ts copyOpenLog before the settle)
  expect(Math.max(...commits.map(commit => commit.wal)), "physical log through the first open stays within the 64 MiB bound").toBeLessThanOrEqual(BOUND);
}, 240_000);
const PENDING_ROWS = 42_000, SCOPE_ROWS = 90_000;
