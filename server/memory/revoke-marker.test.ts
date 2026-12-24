// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Write-time privacy, S3 (DESIGN-WRITETIME 3, Opus section 4): the revoke commit, the pending window and the marker. Lineage rows are
// written here as S1's writers will write them (S1's writeLineage is still a stub), and every verdict is read through `verdict` below,
// the design's read predicate (section 1) over the tables S3 writes: S4's deny-read.ts is the production reader of the same rows.
// The revbound r3 cases closed in the write-time slices (REPORT.md A1-A6, FABLE-REPORT.md P1-1/P1-2 as F1/F2) have their commit side
// here; S4 owns their reader side (lessons.ts, readable.ts, deny-read.ts) and references these tests. Every test runs on Hetzner.
import { existsSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureThreadDeletion } from "./capture.ts";
import { forgetMemory } from "./forget.ts";
import * as revocation from "./memory-revocation.ts";
import { INLINE_REVOCATION, runRevocationJobsNow, stopMemoryRevocation } from "./memory-revocation.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
/** (read through the namespace so the failing-first run on the base, which has no such export, fails on its assertion, not its import) */
const SOURCE_WORK_ROWS = (revocation as { SOURCE_WORK_ROWS?: number }).SOURCE_WORK_ROWS ?? 256;
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { commitRevoke, inheritMarks, undoRevoke } from "./revoke-commit.ts";
import { markerSlice } from "./revoke-marker.ts";
import { FIRST_LSN, lineChildRef } from "./lineage-types.ts";
import { MESSAGES_SQL, testThreadNo } from "./testing/writetime-fixture.ts";
import { noteReceiptOutput } from "./receipt-outputs.ts";
import { migrateMemorySchema } from "./schema.ts";
import { memoryLookup, sessionLookup } from "./deny-read.ts";
import { writetimeRecordRefusal } from "./readable.ts";
import { mergeDestinationMemoryDeletions } from "./restore.ts";

const inline = { ...INLINE_REVOCATION };
const dirs: string[] = [], dbs: DatabaseSync[] = [];
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => {
  stopMemoryRevocation(); Object.assign(INLINE_REVOCATION, inline); vi.restoreAllMocks();
  for (const db of dbs.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});
/** No bookkeeping step inside the commit, no runner: the window stays open until a test drains it. */
const stopJobs = () => { INLINE_REVOCATION.rows = 1; INLINE_REVOCATION.ms = 0; stopMemoryRevocation(); };
function fresh(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "murage-marker-")); dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db")); dbs.push(db);
  // the chat lines table every real file has before its memory schema: the commit reads a carried line's message to tell a mirrored copy
  // (revoke-commit.ts writeCopies)
  db.exec(MESSAGES_SQL);
  migrateMemorySchema(db, "active");
  return db;
}

// ---- lineage as S1 writes it
function takeLsn(db: DatabaseSync): number {
  const lsn = Number(db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
  db.prepare("UPDATE memory_lsn SET next=next+1 WHERE id=1").run();
  return lsn;
}
function addLine(db: DatabaseSync, thread: string, id: string, generated: boolean, turnLsn?: number): number {
  const lsn = takeLsn(db);
  db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)").run(testThreadNo(db, thread), lsn, id, generated ? turnLsn ?? lsn : null);
  return lsn;
}
/** A thread of n lines, owner and generated in turn (each reply's turn built at its owner line). Returns the message ids by index. */
function thread(db: DatabaseSync, name: string, n: number): string[] {
  const ids: string[] = [];
  let lsn = Number(db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
  const insert = db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,?,?,?,NULL,NULL)");
  db.exec("BEGIN");
  const no = testThreadNo(db, name);
  for (let i = 0; i < n; i++) {
    const id = `${name}-${i}`, generated = i % 2 === 1;
    insert.run(no, lsn, id, generated ? lsn - 1 : null);
    ids.push(id); lsn++;
  }
  db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn);
  db.exec("COMMIT");
  return ids;
}
const lsnOf = (db: DatabaseSync, t: string, id: string) => Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, t), id)!.lsn);
/** A point carry (a copy, a quote, a hand-off result) from a line into a new generated line of another thread. */
function copyInto(db: DatabaseSync, from: [string, string], to: string, id: string): number {
  const lsn = addLine(db, to, id, true);
  const at = lsnOf(db, from[0], from[1]);
  db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)").run(testThreadNo(db, from[0]), at, at, lineChildRef(lsn), testThreadNo(db, to));
  db.prepare("INSERT OR IGNORE INTO memory_thread_flow VALUES(?,?,?)").run(from[0], to, lsn);
  return lsn;
}

// ---- the design's read predicate (DESIGN-WRITETIME 1) over what S3 writes; S4's deny-read.ts is its production form
type V = "shown" | "withheld" | "checking";
function verdict(db: DatabaseSync, t: string, id: string): V {
  const row = db.prepare("SELECT lsn,turn_lsn,turn_lsn IS NOT NULL AS generated FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, t), id);
  if (!row) return "checking";
  const lsn = Number(row.lsn);
  if (db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id=?").get(t)) return "withheld";
  if (db.prepare("SELECT 1 FROM memory_deny_point WHERE thread_id=? AND lsn=?").get(t, lsn)) return "withheld";
  if (Number(row.generated) !== 1) return "shown";
  const turn = row.turn_lsn === null ? lsn : Number(row.turn_lsn);
  if (db.prepare("SELECT 1 FROM memory_deny_range WHERE thread_id=? AND from_lsn<? AND ?<until_turn_lsn").get(t, lsn, turn)) return "withheld";
  if (db.prepare("SELECT 1 FROM memory_deny_pending WHERE thread_id IN (?,'*') AND since_lsn<=?").get(t, lsn)) return "checking";
  return "shown";
}
function memVerdict(db: DatabaseSync, kind: "record" | "source", id: string, version: number, scopeId: string): V {
  if (db.prepare("SELECT 1 FROM memory_deny_object WHERE kind=? AND id=? AND version IN (0,?)").get(kind, id, version)) return "withheld";
  if (db.prepare("SELECT 1 FROM memory_deny WHERE kind='scope' AND id=?").get(scopeId)) return "withheld";
  const created = kind === "record" ? db.prepare("SELECT created_lsn AS c FROM memory_record_lsn WHERE id=? AND version=?").get(id, version)?.c : undefined;
  const pending = db.prepare("SELECT 1 FROM memory_deny_pending_scope WHERE scope_id IN (?,'*') AND (? IS NULL OR since_lsn<=?)").get(scopeId, created ?? null, created ?? null);
  return pending ? "checking" : "shown";
}
/** Counts the statements a step runs and the rows they return or change: its work, which does not depend on how busy the machine is. */
function measured<T>(db: DatabaseSync, step: () => T): { out: T; statements: number; rows: number } {
  const original = db.prepare.bind(db);
  const work = { statements: 0, rows: 0 };
  (db as { prepare: unknown }).prepare = (sql: string) => {
    const statement = original(sql) as unknown as Record<string, (...args: unknown[]) => unknown>;
    return new Proxy(statement, { get(target, name) {
      const value = target[name as string];
      if (typeof value !== "function") return value;
      if (name === "all" || name === "get" || name === "run" || name === "iterate") return (...args: unknown[]) => {
        const result = value.apply(target, args) as { length?: number; changes?: number | bigint } | undefined;
        work.statements++;
        work.rows += Array.isArray(result) ? result.length : result && typeof result === "object" ? ("changes" in result ? Number(result.changes) : 1) : 0;
        return result;
      };
      return value.bind(target);
    } });
  };
  try { return { out: step(), statements: work.statements, rows: work.rows }; }
  finally { delete (db as { prepare?: unknown }).prepare; }
}
/** Drains every revoke in marker slices of the production budget; returns the most work any one slice did. Work is counted in statements and
 * rows, not wall time: under a parallel test load the process is descheduled mid-slice and the clock measures the other tests (the slice's own
 * clock budget, 8 ms, is checked inside markerSlice; its row budget is the 256 passed here). */
function drain(db: DatabaseSync, each?: () => void): { maxStatements: number; maxRows: number; slices: number } {
  const out = { maxStatements: 0, maxRows: 0, slices: 0 };
  for (;;) {
    db.exec("BEGIN IMMEDIATE");
    const slice = measured(db, () => markerSlice(db, 256, 8));
    out.maxStatements = Math.max(out.maxStatements, slice.statements);
    out.maxRows = Math.max(out.maxRows, slice.rows);
    db.exec("COMMIT");
    if (!slice.out) return out;
    out.slices++;
    each?.();
  }
}
const count = (db: DatabaseSync, sql: string, ...args: unknown[]) => Number(db.prepare(sql).get(...args as never[])!.n);

// ---- the commit and the window

it("forgetting an early line in a 200k-line thread: the commit is flat, every later line of the thread is withheld from it, copies in other chats are NOT PROMISED (shown, never checking), and nothing is left for a runner", { tags: ["nightly"], timeout: 240_000 }, () => {
  const db = fresh();
  const ids = thread(db, "T", 200_000);
  // 60 replies elsewhere carried a late line of T (copies, quotes, hand-off results)
  const copies: string[] = [];
  for (let i = 0; i < 60; i++) { copyInto(db, ["T", ids[100_001 + 2 * i * 500]!], "U", `u-${i}`); copies.push(`u-${i}`); }
  // every tenth reply was captured into memory (the walk reaches each capture after the forgotten line)
  const capture = db.prepare("INSERT INTO memory_line_capture VALUES(?,?,?)"), tNo = testThreadNo(db, "T");
  db.exec("BEGIN"); for (let i = 1; i < ids.length; i += 20) capture.run(tNo, lsnOf(db, "T", ids[i]!), `message:T:${ids[i]}`); db.exec("COMMIT");
  const untouched = copyInto(db, ["T", ids[2]!], "V", "v-0"); // carried a line from before the forgotten one
  void untouched;
  const forgotten = ids[10]!, a = lsnOf(db, "T", forgotten);
  db.exec("BEGIN IMMEDIATE");
  // measured without the inline marker (inline: false): markInline (revoke-commit.ts) runs marker slices until INLINE_REVOCATION.ms of wall
  // clock has passed, so the statements it adds depend on the machine's speed, not on the thread (3.2k on the box that set the old bound,
  // 5,064 on a faster macOS runner, nightly 40179756396). That marking is the same slice work drain() bounds per slice below. What is left
  // is the commit's own writes for one forgotten line: a fixed few dozen statements (job row, line and range marks, one frontier node, the
  // pending windows, one flow seed), none of them a loop over the thread's lines. 200 leaves room for that set to grow by a few rows and
  // still fails on any per-line or per-capture work in the commit.
  const commit = measured(db, () => commitRevoke(db, { kind: "line", threadId: "T", messageIds: [forgotten], cause: "forget" }, { inline: false }));
  const R = commit.out;
  // the commit's own work is flat in the thread's length
  expect(commit.statements).toBeLessThan(200);
  db.exec("COMMIT");
  expect(R).toBeGreaterThan(0);
  // from the commit (P1): every generated line after the forgotten one in T is withheld, the lines before it shown
  for (let i = 11; i < ids.length; i += 2) expect(verdict(db, "T", ids[i]!)).toBe("withheld");
  for (let i = 1; i < 10; i += 2) expect(verdict(db, "T", ids[i]!)).toBe("shown");
  // P2 + NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3)): a copy in another chat that carried a later line of T is not chased and never reads checking
  for (const id of copies) expect(verdict(db, "U", id), "NOT PROMISED (S1): a copy in another chat").toBe("shown");
  // 1.0.26 has no walk (D-1/D-2): a runner finds nothing to do and nothing changes
  drain(db);
  for (const id of copies) expect(verdict(db, "U", id)).toBe("shown");
  expect(verdict(db, "V", "v-0")).toBe("shown"); // its parent came before the forgotten line
  for (let i = 11; i < ids.length; i += 2) expect(verdict(db, "T", ids[i]!)).toBe("withheld");
  // the job is done: no pending row, no queue, no visited row is left; one range row in T (never one row per line)
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_pending")).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_pending_scope")).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_frontier")).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_reached")).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='T'")).toBe(1);
  expect(Number(db.prepare("SELECT from_lsn FROM memory_deny_range WHERE thread_id='T'").get()!.from_lsn)).toBe(a);
});

/** Counts the statements a call runs and the rows they return, on a wrapper of the connection. */
function instrumented(db: DatabaseSync) {
  const stats = { statements: 0, rows: 0, sql: new Set<string>() };
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, { get(s, p) {
          const value = Reflect.get(s, p) as unknown;
          if (p === "get" || p === "all" || p === "run") return (...args: unknown[]) => {
            stats.statements++; stats.sql.add(sql);
            const out = (value as (...a: unknown[]) => unknown).apply(s, args);
            if (p === "all") stats.rows += (out as unknown[]).length; else if (p === "get") stats.rows += out ? 1 : 0;
            return out;
          };
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(s) : value;
        } });
      };
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { proxy: proxy as DatabaseSync, stats };
}
/** No statement a hot path runs reads a lineage or mark table whole. */
function noFullScans(db: DatabaseSync, sql: Iterable<string>) {
  for (const text of sql) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all().map(row => String(row.detail));
    for (const line of plan) expect(line, `${text}\n${plan.join("\n")}`).not.toMatch(/^SCAN (memory_line_lineage|memory_lineage_carry|memory_deny_|memory_line_capture|memory_thread_flow|memory_revoke_frontier|memory_revoke_reached|memory_record_lsn)/);
  }
}

it("the revoke commit and inheritance at write cost the same statements and rows at 1k and 100k lines", () => {
  // Both sizes must finish the same inline work. A real 8 ms deadline makes the row/statement comparison depend on machine load.
  vi.spyOn(performance, "now").mockReturnValue(0);
  const measure = (n: number) => {
    const db = fresh();
    const ids = thread(db, "T", n);
    // a few earlier revokes in the thread, as a used file has
    for (const i of [3, 7]) { db.exec("BEGIN"); commitRevoke(db, { kind: "line", threadId: "T", messageIds: [ids[i]!], cause: "hide" }); db.exec("COMMIT"); }
    const { proxy, stats } = instrumented(db);
    db.exec("BEGIN");
    commitRevoke(proxy, { kind: "line", threadId: "T", messageIds: [ids[Math.floor(n / 2)]!], cause: "forget" });
    db.exec("COMMIT");
    const commit = { statements: stats.statements, rows: stats.rows };
    noFullScans(db, stats.sql);
    stats.statements = 0; stats.rows = 0; stats.sql.clear();
    const child = addLine(db, "W", "w-1", true);
    db.exec("BEGIN");
    const last = lsnOf(db, "T", ids[n - 1]!);
    inheritMarks(proxy, { kind: "line", threadId: "W", lsn: child }, [], [{ threadId: "T", from: last, to: last }, { threadId: "T", from: FIRST_LSN, to: last }]);
    db.exec("COMMIT");
    noFullScans(db, stats.sql);
    return { commit, inherit: { statements: stats.statements, rows: stats.rows } };
  };
  const small = measure(1_000), large = measure(100_000);
  expect(large).toEqual(small);
}, 120_000);

it("undo by revoke id restores what that revoke alone withheld, and keeps another revoke's rows; the copy in another chat is NOT PROMISED either way", () => {
  const db = fresh();
  const ids = thread(db, "T", 1_000);
  copyInto(db, ["T", ids[301]!], "U", "u-1");
  db.exec("BEGIN");
  const hide = commitRevoke(db, { kind: "line", threadId: "T", messageIds: [ids[100]!], cause: "hide" });
  const forget = commitRevoke(db, { kind: "line", threadId: "T", messageIds: [ids[600]!], cause: "forget" });
  db.exec("COMMIT");
  drain(db);
  expect(verdict(db, "T", ids[201]!)).toBe("withheld");
  expect(verdict(db, "U", "u-1"), "NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3))").toBe("shown");
  db.exec("BEGIN"); undoRevoke(db, hide); db.exec("COMMIT");
  drain(db);
  expect(verdict(db, "T", ids[201]!)).toBe("shown");
  expect(verdict(db, "U", "u-1")).toBe("shown");
  expect(verdict(db, "T", ids[601]!)).toBe("withheld"); // the forget's own marks stay
  for (const table of ["memory_deny_point", "memory_deny_range", "memory_deny_pending", "memory_deny_pending_scope", "memory_revoke_frontier", "memory_revoke_reached"])
    expect(count(db, `SELECT count(*) AS n FROM ${table} WHERE revoke_id=?`, hide), table).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_range WHERE revoke_id=?", forget)).toBe(1);
});

// DESIGN-REVOKE-SIMPLE-1026 INHERITANCE AT WRITE: a child written under a parent a revoke denies writes no mark, job or pending row, and
// nothing reads checking (P2). A child in another chat is NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3)).
it("inheritance at write: a child in another chat of a line before or after a forgotten one writes no mark and reopens no job; neither reads checking", () => {
  const db = fresh();
  const ids = thread(db, "T", 100);
  db.exec("BEGIN");
  const R = commitRevoke(db, { kind: "line", threadId: "T", messageIds: [ids[10]!], cause: "forget" });
  db.exec("COMMIT");
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='done' AND revoke_id=?", R), "the forget ends at its commit").toBe(1);
  expect(verdict(db, "T", ids[51]!), "P1: the forgotten line's own chat after it").toBe("withheld");
  const early = addLine(db, "X", "x-1", true);
  const at5 = lsnOf(db, "T", ids[5]!);
  db.exec("BEGIN"); inheritMarks(db, { kind: "line", threadId: "X", lsn: early }, [], [{ threadId: "T", from: at5, to: at5 }]); db.exec("COMMIT");
  expect(verdict(db, "X", "x-1")).toBe("shown"); // its parent (line 5) came before the forgotten line
  const late = addLine(db, "Y", "y-1", true);
  const at51 = lsnOf(db, "T", ids[51]!);
  db.exec("BEGIN"); inheritMarks(db, { kind: "line", threadId: "Y", lsn: late }, [], [{ threadId: "T", from: at51, to: at51 }]); db.exec("COMMIT");
  expect(verdict(db, "Y", "y-1"), "NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3)): a child in another chat").not.toBe("checking");
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_point WHERE thread_id IN ('X','Y')"), "the child writes no mark").toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'"), "no job reopens").toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_pending"), "no pending window").toBe(0);
  drain(db);
  expect(verdict(db, "T", ids[51]!)).toBe("withheld");
  expect(verdict(db, "X", "x-1")).toBe("shown");
});

it("a new memory record version carries its created lsn (memory_record_lsn, the one v10 column S3 adds)", () => {
  const db = fresh();
  addLine(db, "T", "t-0", false); addLine(db, "T", "t-1", true);
  db.prepare("INSERT INTO memory_scopes VALUES('s','bot','b','[]',0)").run();
  db.prepare("INSERT INTO memory_records VALUES('r',1,'s','fact','x','owner-statement','active',0,1,NULL,NULL,1)").run();
  expect(db.prepare("SELECT created_lsn FROM memory_record_lsn WHERE id='r' AND version=1").get()?.created_lsn).toBe(3);
});

// ---- the revbound r3 cases (REPORT.md A1-A6, FABLE-REPORT.md P1-1 = F1, P1-2 = F2), commit side. S4 owns the reader side.

function live(): string {
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "private", section: "team-a" }], groups: [] });
  setMemoryMode("active");
  return ensureScope("bot", "bot");
}
function source(id: string, scope: string, thread: string | null, message: string | null, revisions = 1, hash = (r: number) => `h-${id}-${r}`) {
  const db = database();
  db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,?,?,'text','bot','recorded',NULL,'active')").run(id, scope, thread, message, revisions, hash(revisions));
  const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,?,?,?,1)");
  for (let r = 1; r <= revisions; r++) version.run(id, r, hash(r), JSON.stringify({ text: `rev ${r}` }));
}
function record(id: string, scope: string, version = 1, evidence: Array<[string, number]> = []) {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,?,?,'fact','secret CORAL','assistant-inference','active',0,1,NULL,NULL,1)").run(id, version, scope);
  for (const [s, r] of evidence) db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,0,5)").run(id, version, s, r);
}
const drainAll = () => transaction(db => runRevocationJobsNow(db));

it("A1/F2: deleting a conversation nothing was captured from writes its deny fact and a revoke that ends at the commit; its own line is withheld, a reply in another chat carrying it is withheld from other readers", () => {
  live();
  const db = database();
  addLine(db, "X", "xo", false); addLine(db, "X", "xb", true);
  copyInto(db, ["X", "xb"], "Y", "y-1");
  db.prepare(`INSERT INTO memory_lessons(id,version,parent_id,bot_id,scope,recipients,kind,text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at,spec,where_,thread_id,source_message_id,target_message_id)
    VALUES('L1',1,NULL,'bot','bot',NULL,'note','Use the CORAL code','typed','active',?,0,NULL,1,1,NULL,NULL,'X',NULL,NULL)`).run(JSON.stringify([{ messageId: "xo" }]));
  expect(db.prepare("SELECT 1 FROM memory_sources WHERE thread_id='X'").get()).toBeUndefined();
  const epoch = Number(db.prepare("SELECT deletion_epoch FROM memory_meta").get()!.deletion_epoch);
  stopJobs();
  transaction(tx => captureThreadDeletion(tx, "X"));
  // The commit denies this conversation (including uncaptured lesson evidence) without moving the global epoch.
  expect(db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id='X'").get()).toBeTruthy();
  expect(Number(db.prepare("SELECT deletion_epoch FROM memory_meta").get()!.deletion_epoch)).toBe(epoch);
  // UPGRADE 6: the deletion's job is written 'done' at the commit, nothing is left active
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE kind='thread' AND state='done'")).toBe(1);
  expect(count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='active'")).toBe(0);
  expect(verdict(db, "X", "xb")).toBe("withheld");
  // D1 (MAIN r322, r324, r337): deleting a whole chat, unlike forgetting one line, now keeps a reply that carries its words from other readers
  expect(verdict(db, "Y", "y-1"), "D1: the kept reply is withheld from an audience reader").toBe("withheld");
  drainAll();
  expect(verdict(db, "X", "xb")).toBe("withheld");
  expect(verdict(db, "Y", "y-1")).toBe("withheld");
});

it("A2: forgetting a record with more supporting rows than the commit tombstones withholds a record resting on an older supporting source from the commit", () => {
  const scope = live();
  const db = database();
  // R has 100 versions, each resting on its own source (the commit tombstones the newest 64); C rests on the source of version 1
  for (let v = 1; v <= 100; v++) { source(`s-${v}`, scope, null, null); record("R", scope, v, [[`s-${v}`, 1]]); }
  record("C", scope, 1, [["s-1", 1]]);
  expect(memVerdict(db, "record", "C", 1, scope)).toBe("shown");
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: "R" });
  // cause10 v2 (FORGET-ATOMIC, MAIN-RULING 2026-11-21T15:05Z): the older supporting source's key is written in the commit (r3 asserted
  // it was still the job's here), and the reader's verdict on that source (deny-read.ts memoryLookup, which reads the key) is a definite
  // refusal from the commit.
  expect(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id='s-1' AND revision=1 AND reason='forgotten-supporting-source'").get()).toBeDefined();
  expect(memoryLookup(db, [{ kind: "source", id: "s-1", version: 1 }], { audience: null }).values().next().value!.state).toBe("withheld");
  // cause10 v2 r2: this file's memVerdict reads only the write-time marks (memory_deny_object) and the revoke's pending window, never
  // a tombstone. Those marks are still the marker's and the job's work, so it answers "checking" (held, not shown) until the drain, as
  // r3 asserted; v2 changed these two lines to "withheld" in a commit that never ran (red on ff40e6d6ac: logs a2-base).
  // P1 (a record whose evidence is a hidden source rests on it DIRECTLY by a stored key) + P2 (nothing reads checking): C is refused by the
  // production reader from the commit, before any runner
  expect(recallVerdict(db, "C", 1, [["s-1", 1]]), "P1: the production recall verdict refuses C from the commit").toBe("withheld");
  expect(memVerdict(db, "record", "C", 1, scope)).not.toBe("checking");
  expect(memVerdict(db, "source", "s-1", 0, scope)).not.toBe("checking");
  // P1 on memoryLookup from the commit, before any drain ends s-1 (the tombstone read, not the runner's endSource)
  expect(memoryLookup(db, [{ kind: "record", id: "C", version: 1 }], { audience: null }).values().next().value!.state, "P1 from the commit").toBe("withheld");
  drainAll();
  // 1.0.23 deny rule: C was reached through its evidence (s-1), so it takes no row of its own; the production reader withholds it through
  // s-1's row (deny-rule.ts). memVerdict reads explicit rows only, so C is asked of the reader itself.
  // P1 "a record whose evidence is a hidden source" on the production reader memoryLookup (working-context, authority, lessons, project
  // notes). 1.0.26 has no walk to write a deny row on s-1: the reader withholds C through the commit's 'forgotten-supporting-source'
  // tombstone on its evidence (deny-rule.ts evidenceTombstonedSql; FABLE :18078 / ASTRA :18079, RED on 46fe31649f here)
  expect(memoryLookup(db, [{ kind: "record", id: "C", version: 1 }], { audience: null }).values().next().value!.state).toBe("withheld");
  // the same through memoryVerdict's unversioned path (no batchRecords row: the latest version's evidence is read on its own)
  expect(memoryLookup(db, [{ kind: "record", id: "C" }], { audience: null }).values().next().value!.state, "P1 unversioned").toBe("withheld");
  expect(memoryLookup(db, [{ kind: "source", id: "s-1", version: 1 }], { audience: null }).values().next().value!.state).toBe("withheld");
  expect(memoryLookup(db, [{ kind: "record", id: "R", version: 1 }], { audience: null }).values().next().value!.state).toBe("withheld");
});

/** The production recall verdict on a record (readable.ts writetimeRecordRefusal, what recall and the reply's write-time check ask):
 * "withheld" is a definite refusal (the record or a source it rests on), "checking" is a pending window only. */
function recallVerdict(db: DatabaseSync, id: string, version: number, evidence: Array<[string, number]>): V {
  try { return writetimeRecordRefusal(db, { kind: "record", id, version }, evidence.map(([sourceId, revision]) => ({ sourceId, revision, startByte: 0, endByte: 5 }))) ? "withheld" : "shown"; }
  catch (error) { if (String(error).includes("MEMORY_REPLAY_LIMIT")) return "checking"; throw error; }
}

it("A2b: a record resting on an older supporting source of a forgotten record (past the newest 64) is refused by the production recall verdict once the Forget's job is lost (a backup from before it restored: only the merged ledger carries over, no job, no marker mark)", async () => {
  const scope = live();
  for (let v = 1; v <= 100; v++) { source(`s-${v}`, scope, null, null); record("R", scope, v, [[`s-${v}`, 1]]); }
  record("C", scope, 1, [["s-1", 1]]);
  expect(recallVerdict(database(), "C", 1, [["s-1", 1]])).toBe("shown");
  // cause10 v2 r4 (ASTRA cbea3962df A2 evidence gap): A2 asks the mark-only helper while the job is pending, and on the live file the
  // revoke's marker withholds C on its own (memory_deny_object). A restore carries neither the job nor those marks, only the ledger.
  const candidate = mkdtempSync(join(tmpdir(), "marker-restore-"));
  dirs.push(candidate);
  await backup(database(), join(candidate, "messages.db"));
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: "R" });
  // a restore runs on a stopped installation (installation-restore.ts:97-103, the data-dir lease): the owner's Forget above woke the
  // revocation runner again (forget.ts:37), and its tick (memory-revocation.ts:1490) reopened the live file through database() at the
  // await below, after the close. That connection is what the copy onto the old file met (node:sqlite "not an error", errcode 0, some
  // runs on dc1c416a31, af7570d9fd and 6f76daa000 alike), and with the file moved aside, database() below kept answering from it.
  stopJobs();
  closeDatabase(); await stopWalMaintenance();
  expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).history).toBe("destination-ledger-preserved");
  // the swap as installation-restore.ts makes it: the replaced file moves aside with its -wal and -shm (the original directory is renamed,
  // :143), and the restored copy takes a path no old sidecar names (:150).
  const previous = join(DATA_DIR, "replaced");
  mkdirSync(previous, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(DATA_DIR, `messages.db${suffix}`))) renameSync(join(DATA_DIR, `messages.db${suffix}`), join(previous, `messages.db${suffix}`));
  const restored = new DatabaseSync(join(candidate, "messages.db"));
  // cl-restorecarry1c (MAIN 04:16Z ruling): the restore re-commits the Forget's marks from its carried tombstone (memory/restore.ts
  // recommitCarriedForgets); taken out again here, the verdict is asked as on a copy whose marks are lost
  let recommitted = 0;
  try {
    recommitted = count(restored, "SELECT count(*) AS n FROM memory_deny_object");
    restored.exec("DELETE FROM memory_deny_object");
    await backup(restored, join(DATA_DIR, "messages.db"));
  } finally { restored.close(); }
  expect(recommitted).toBeGreaterThan(0);
  const db = database();
  expect(count(db, "SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_id='memory-revocation'")).toBe(0);
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_object")).toBe(0);
  expect(recallVerdict(db, "C", 1, [["s-1", 1]])).toBe("withheld");
});

it("A3/A4: the reply a lesson cites is withheld from the commit; a copy of it in another chat is NOT PROMISED (shown, never checking)", () => {
  const scope = live();
  const db = database();
  addLine(db, "T", "q", false); addLine(db, "T", "a", true); addLine(db, "T", "b", true); addLine(db, "T", "own", false);
  source("message:T:a", scope, "T", "a");
  copyInto(db, ["T", "b"], "U", "mirror");
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:T:a" });
  expect(verdict(db, "T", "b")).toBe("withheld"); // A4: lessons and feedback citing b read this (S4: lessons.ts through denyLookup)
  expect(verdict(db, "T", "own")).toBe("shown");
  expect(verdict(db, "U", "mirror"), "NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3))").toBe("shown");
  drainAll();
  expect(verdict(db, "U", "mirror")).toBe("shown"); // A3 under S1
  expect(verdict(db, "T", "b")).toBe("withheld");
});

it("A5: one much-revised source never ends all of its history in one statement: the commit cancels a page, the job the rest", { tags: ["nightly"] }, () => {
  const scope = live();
  const db = database();
  addLine(db, "T", "m", true);
  source("message:T:m", scope, "T", "m", 2_000);
  const job = db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,policy_revision,deletion_epoch) VALUES(?,?,?,'capture','1','pending',0,0)");
  db.exec("BEGIN"); for (let r = 1; r <= 2_000; r++) job.run(`j-${r}`, "message:T:m", r); db.exec("COMMIT");
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:T:m" });
  expect(count(db, "SELECT count(*) AS n FROM memory_jobs WHERE status='cancelled'")).toBe(SOURCE_WORK_ROWS);
  drainAll();
  expect(count(db, "SELECT count(*) AS n FROM memory_jobs WHERE status='cancelled'")).toBe(2_000);
  // a deleted conversation's much-revised source: its payloads are blanked a page at a time
  source("message:Z:z", scope, "Z", "z", 2_000);
  transaction(tx => captureThreadDeletion(tx, "Z"));
  drainAll();
  expect(count(db, "SELECT count(*) AS n FROM memory_source_versions WHERE source_id='message:Z:z' AND json_extract(payload,'$.deleted') IS NULL")).toBe(0);
});

it("A6: a forgotten source's import keys are written in the commit; a re-import of its older hash never reads checking", () => {
  const scope = live();
  const db = database();
  source("legacy:x", scope, null, null, 100);
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "legacy:x" });
  // cause10 v2 (FORGET-ATOMIC): every revision's import key is written in the commit, so admission (import.ts) refuses that hash from the commit
  expect(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND target_id=? AND content_hash='h-legacy:x-5'").get(scope)).toBeTruthy();
  source("legacy:y", scope, null, null, 1, () => "h-legacy:x-5");
  // P2: nothing reads checking because of a Forget. The real import path never admits legacy:y (admission refuses the tombstoned hash
  // above); this fixture writes it past admission, so only the P2 fact is asserted on it
  expect(memVerdict(db, "source", "legacy:y", 0, scope)).not.toBe("checking");
  drainAll();
  expect(memVerdict(db, "source", "legacy:y", 0, scope)).not.toBe("checking");
  expect(count(db, "SELECT count(*) AS n FROM memory_deny_pending_scope")).toBe(0);
});

it("F1: the record resting on a forgotten line is withheld from the commit; its promoted copy (no evidence) is NOT PROMISED; a reply under a receipt citing the copy never reads checking and is withheld by the receipt pages (R-2)", () => {
  const scope = live();
  const db = database();
  db.prepare("INSERT INTO memory_scopes VALUES('proj-scope','room','proj','[]',0)").run();
  addLine(db, "room-1", "q", false); addLine(db, "room-1", "a", true);
  source("message:room-1:a", scope, "room-1", "a");
  record("R", scope, 1, [["message:room-1:a", 1]]);
  record("C", "proj-scope", 1, []);
  db.prepare("INSERT INTO memory_derivations VALUES('R',1,'C',1)").run();
  addLine(db, "proj", "po", false); addLine(db, "proj", "pr", true);
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('cites-C','proj','d','n','[{\"id\":\"C\",\"version\":1}]','[]','[\"pr\"]',0,0,0,'delivered',0)").run();
  db.prepare("INSERT OR IGNORE INTO memory_thread_flow VALUES('scope:proj-scope','proj',?)").run(lsnOf(db, "proj", "pr"));
  // the receipt's range (receipt-outputs.ts), as linkMemoryDisclosureOutput writes it when pr is linked
  noteReceiptOutput(db, "cites-C", "proj", lsnOf(db, "proj", "pr"), { driverInstance: "d", nativeSession: "n" });
  expect(verdict(db, "proj", "pr")).toBe("shown");
  stopJobs();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:room-1:a" });
  expect(memoryLookup(db, [{ kind: "record", id: "R", version: 1 }], { audience: null }).values().next().value!.state, "P1: the record resting on the forgotten line").toBe("withheld");
  // NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :30-32, :273; MAIN-RULING :18060 (3)): a record derived with no shared evidence, and a reply in another chat that read it
  expect(verdict(db, "proj", "pr"), "P2: the reply under the copy's receipt never reads checking").not.toBe("checking");
  expect(memVerdict(db, "record", "C", 1, "proj-scope"), "NOT PROMISED (S1): the promoted copy").toBe("shown");
  drainAll();
  // RECEIPTS R-2 (P3's one stated exception): the receipt citing C is revoked and its rows are written right after the request, so the
  // reply it produced and its session are withheld; the copy itself stays NOT PROMISED
  expect(verdict(db, "proj", "pr")).toBe("withheld");
  expect(db.prepare("SELECT 1 FROM memory_deny_session WHERE thread_id='proj' AND native_session='n'").get()).toBeTruthy();
  expect(memVerdict(db, "record", "C", 1, "proj-scope")).toBe("shown");
  expect(verdict(db, "room-1", "a")).toBe("withheld");
});

// the session readers of memory/dispatch.ts (an owner room or direct chat reads by content, every other room for its audience)
const CONTENT_SESSION_READER = { audience: null }, AUDIENCE_SESSION_READER = { audience: { owner: false, scopeIds: [] as string[] } };
// 1.0.3 keep-all refused (Fable High): a room member's engine keeps its session across turns with memory off. A line its first prompt carried
// is then forgotten or edited: the walker marks that session (deny_session), so the room path's session check resets it, owner room included.
it("a room member's retained session that held a forgotten or edited room line reads deny-session, for the content reader too", async () => {
  for (const cause of ["forget", "edit"] as const) {
    // the WAL checkpointer thread must have exited before its folder is removed (park-audit: ENOTEMPTY and database is locked otherwise)
    closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    const scope = live();
    setMemoryMode("off");
    const db = database();
    const room = `room-${cause}`;
    const q = addLine(db, room, "q", false);
    addLine(db, room, "a", true, q);
    const q2 = addLine(db, room, "q2", false);
    addLine(db, room, "a2", true, q2);
    if (cause === "forget") source(`message:${room}:q`, scope, room, "q");
    // the member's engine session: begun on q (its first prompt's head) and resumed through the second turn
    db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) VALUES(?,?,?,?,?)").run(room, "keep", "s1", q, q2 + 1);
    const key = { threadId: room, driverInstance: "keep", nativeSession: "s1" };
    expect(sessionLookup(db, key, CONTENT_SESSION_READER)).toEqual({ state: "shown" });
    if (cause === "forget") forgetMemory(ownerMemoryTicket(), { kind: "source", id: `message:${room}:q` });
    else transaction(tx => commitRevoke(tx, { kind: "line", threadId: room, messageIds: ["q"], cause: "edit" }));
    drainAll();
    // DESIGN-REVOKE-SIMPLE-1026 TARGETS: the commit writes the line's range row and no deny_session row (the walk wrote one); the session
    // readers below read that range row (deny-read.ts heldSpanRevoked). The store is fresh per cause, so the newest job is this commit's.
    const commitId = (db.prepare("SELECT max(revoke_id) AS id FROM memory_revoke_jobs").get() as { id: number | null }).id;
    expect(commitId).not.toBeNull();
    expect(db.prepare("SELECT 1 FROM memory_deny_range WHERE thread_id=? AND revoke_id=? AND from_lsn<=? AND until_turn_lsn>?").get(room, commitId, q, q)).toBeTruthy();
    expect(sessionLookup(db, key, CONTENT_SESSION_READER)).toEqual({ state: "withheld", reason: "deny-session" });
    expect(sessionLookup(db, key, AUDIENCE_SESSION_READER)).toEqual({ state: "withheld", reason: "deny-session" });
  }
});

// "a carried range held by a window past 256 other pending rows still inherits that window" (Astra delta High 2) is deleted with the
// inherit windows (DESIGN-REVOKE-SIMPLE-1026 D-5, MAIN-RULING :18060 (3)): a 1.0.26 child writes no pending row (INHERITANCE AT WRITE).
it("a current-version open moves no cap: the activation runs only in the v10 to v12 step (Revision 3b, boot path)", () => {
  const db = fresh();
  db.prepare(`INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(4,'bulk','{"kind":"bulk","cause":"u2"}',5,20,'flow','','active')`).run();
  db.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('U',5,30,4,'forget')").run();
  migrateMemorySchema(db, "active");
  expect(Number(db.prepare("SELECT started_lsn FROM memory_revoke_jobs WHERE revoke_id=4").get()!.started_lsn)).toBe(20);
});
