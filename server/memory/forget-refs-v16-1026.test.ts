// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :33312 (q1026-portl5 r10, OPTION A as memory schema v16): a receipt keeps its memory_disclosure_refs rows when it is revoked,
// so an owner Forget finds a citing receipt that is already revoked (memory off, a roster or settings change; its flip queued or drained)
// through the (kind, CAST(ref_id AS TEXT)) index instead of reading every revoked receipt's JSON inside its write transaction.
//   SCALE      50k revoked receipts x 200 cited items: the Forget of one source marks the one revoked reply that cites it, in bounded time
//              (base dc1c416a31 reads all 10M entries: RED at the time bound).
//   EQP        both Forget reads reach their rows through the refs index (EXPLAIN QUERY PLAN), never a scan of the receipts.
//   FLIP       a state-only flip writes no refs row (the flip drain gains nothing: W13-HTTP-paced); a flip committed from another handle and
//              still queued is found by the next Forget.
//   MALFORMED  a revoked receipt whose list holds an entry that is not an object, or has no text id, still counts as citing (its
//              MALFORMED_REF row); a live receipt's malformed entry still cites nothing (unchanged).
//   RECORD-VERSION  a record Forget naming a version, index ready: a live receipt is cited by that version only, a revoked one at any
//              version (the JSON read's rule; a guard of the ready branch, green on base where the JSON read did it).
//   UPGRADE    a 1.0.25 (v15) file: the upgrade is one transaction, the index is not ready, a Forget before and during an interrupted
//              rebuild finds a revoked citing receipt from its JSON; the finished rebuild is proven and the index then finds it.
//   DOWNGRADE  v16 -> v15: 1.0.25's own validator (testing/schema-1.0.25.ts, 685e4130ed) accepts the result and 1.0.25 opens it; without
//              the step it refuses with MEMORY_SCHEMA_NEWER.
// Fixture data only (ids and threads are synthetic).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { afterEach, expect, it } from "vitest";
import { commitRevoke } from "./revoke-commit.ts";
import { revocationIndexReady } from "./revocation.ts";
import { buildRevocationIndexStep } from "./revocation-index.ts";
import { downgradeMemorySchema, migrateMemorySchema, MEMORY_SCHEMA_VERSION, revocationRefsDiffer, validateMemorySchema } from "./schema.ts";
import * as v1025 from "./testing/schema-1.0.25.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";
import type { MemoryRef } from "./lineage-types.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
function fixture(existing?: DatabaseSync): WritetimeFixture {
  const f = new WritetimeFixture(existing); fixtures.push(f);
  f.cert(true);
  return f;
}
/** A receipt with its cited lists and the first line of its reply (g<lsn> on thread T). */
function receipt(f: WritetimeFixture, bundle: string, lsn: number, sources: unknown[], state = "delivered", records: unknown[] = []): void {
  f.reply("T", `g${lsn}`, lsn);
  f.db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,'T','claude','n',?,?,?,0,0,0,?,0)")
    .run(bundle, JSON.stringify(records), JSON.stringify(sources), JSON.stringify([`g${lsn}`]), state);
  f.db.prepare("INSERT INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,NULL)").run(bundle, testThreadNo(f.db, "T"), lsn);
}
/** A receipt row and its first-line row only (no message line): for a plain file the schema validators read (the writetime fixture's
 * message tables are not memory objects, and validateMemorySchema refuses a file holding them). */
function rawReceipt(db: DatabaseSync, bundle: string, lsn: number, sources: unknown[], state: string, records: unknown[] = []): void {
  db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,'T','claude','n',?,?,?,0,0,0,?,0)")
    .run(bundle, JSON.stringify(records), JSON.stringify(sources), JSON.stringify([`g${lsn}`]), state);
  db.prepare("INSERT INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,NULL)").run(bundle, testThreadNo(db, "T"), lsn);
}
/** The ready proof itself (schema.ts revocationRefsDiffer, both ways, every receipt) at the file's version. */
const proven = (db: DatabaseSync, version = MEMORY_SCHEMA_VERSION) => !revocationRefsDiffer(db, { lo: null, hi: null }, version);
/** The owner forgets through the production commit (commitRevoke, memory root, cause forget). */
function forget(f: WritetimeFixture, ref: MemoryRef): number {
  f.db.exec("BEGIN IMMEDIATE");
  try { const id = commitRevoke(f.db, { kind: "memory", ref, cause: "forget" }); f.db.exec("COMMIT"); return id; }
  catch (error) { f.db.exec("ROLLBACK"); throw error; }
}
const marked = (f: WritetimeFixture, lsn: number, R: number) => Boolean(f.db.prepare("SELECT 1 AS x FROM memory_deny_point WHERE thread_id='T' AND lsn=? AND revoke_id=?").get(lsn, R));

it("SCALE 50k x200: the Forget of one source finds the one revoked reply citing it in bounded time, by index", () => {
  const f = fixture();
  // 50k revoked receipts, 200 cited sources each, none of them the forgotten one (one statement: fixture, not product, rows)
  f.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at)
    SELECT printf('b%06d',i),'T','claude','n','[]',(SELECT json_group_array(json_object('id',printf('s%d-%d',n.i,k.k),'revision',1)) FROM (WITH RECURSIVE k(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM k WHERE k<200) SELECT k FROM k) k),'[]',0,0,0,'revoked',0 FROM n`);
  receipt(f, "x-prime", 5, [{ id: "src-X", revision: 1 }], "revoked");
  expect(revocationIndexReady(f.db)).toBe(true);
  const started = performance.now();
  const R = forget(f, { kind: "source", id: "src-X" });
  const elapsed = performance.now() - started;
  expect(marked(f, 5, R), "CITING MARKED: the revoked reply that cited the forgotten source goes with it").toBe(true);
  expect(elapsed, `BOUNDED: the Forget took ${elapsed.toFixed(0)} ms over 50k revoked receipts x 200 items`).toBeLessThan(250);
}, 600000);

it("EQP: both Forget reads use the refs index, never a scan of the receipts", async () => {
  const f = fixture();
  const m = await import("./revoke-commit.ts") as Record<string, unknown>;
  for (const name of ["CITING_REFS_SQL", "CITING_MALFORMED_SQL"]) {
    expect(typeof m[name], name).toBe("string");
    const sql = String(m[name]), params = name === "CITING_REFS_SQL" ? ["source", "src-X"] : ["source"];
    const plan = (f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => String(row.detail))).join(" | ");
    expect(plan, `${name}: ${plan}`).toMatch(/SEARCH x USING INDEX memory_disclosure_refs_ref/);
    expect(plan, `${name}: ${plan}`).not.toMatch(/SCAN (x|d)\b/);
  }
});

it("FLIP: a state-only flip writes no refs row, and a flip queued from another handle is found by the next Forget", () => {
  const f = fixture();
  receipt(f, "z1", 7, [{ id: "src-Z", revision: 2 }, { id: "src-other", revision: 1 }]);
  const rowids = () => f.db.prepare("SELECT rowid AS r FROM memory_disclosure_refs WHERE bundle_id='z1' ORDER BY rowid").all().map(row => Number(row.r));
  const before = rowids();
  expect(before).toHaveLength(2);
  const other = new DatabaseSync(f.db.location()!);
  let refsWrites: unknown[] = [];
  try {
    other.exec("PRAGMA busy_timeout=5000");
    // every refs row the flip's statement deletes or writes, through its triggers (a TEMP trigger on the flipping handle sees them; rowids,
    // reused after a delete, would not)
    other.exec(`CREATE TEMP TABLE refs_writes(op TEXT);
      CREATE TEMP TRIGGER refs_w_d AFTER DELETE ON main.memory_disclosure_refs BEGIN INSERT INTO refs_writes VALUES('delete'); END;
      CREATE TEMP TRIGGER refs_w_i AFTER INSERT ON main.memory_disclosure_refs BEGIN INSERT INTO refs_writes VALUES('insert'); END;`);
    other.exec("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='z1'");
    refsWrites = other.prepare("SELECT op FROM refs_writes").all().map(row => row.op);
  } finally { other.close(); }
  expect(refsWrites, "FLIP WRITES NO REFS: the state-only flip deletes and writes no refs row").toEqual([]);
  expect(rowids(), "the revoked receipt keeps exactly its rows").toEqual(before);
  expect(Number(f.db.prepare("SELECT count(*) AS n FROM memory_receipt_flips WHERE bundle_id='z1'").get()!.n), "QUEUED").toBe(1);
  const R = forget(f, { kind: "source", id: "src-Z" });
  expect(marked(f, 7, R), "QUEUED FLIP FOUND").toBe(true);
  // a citation rewrite of a revoked receipt moves its rows (the update trigger fires on the lists, whatever the state)
  f.db.prepare("UPDATE memory_disclosures SET source_versions=? WHERE bundle_id='z1'").run(JSON.stringify([{ id: "src-W", revision: 1 }]));
  expect(f.db.prepare("SELECT CAST(ref_id AS TEXT) AS id FROM memory_disclosure_refs WHERE bundle_id='z1'").all().map(row => row.id)).toEqual(["src-W"]);
});

it("MALFORMED: a revoked receipt with a non-object entry or a non-text id counts as citing; a live one does not", () => {
  const f = fixture();
  receipt(f, "m-str", 9, ["junk"], "revoked");
  receipt(f, "m-num", 11, [{ id: 7, revision: 1 }], "revoked");
  receipt(f, "m-live", 13, ["junk", { revision: 1 }], "delivered");
  receipt(f, "clean", 15, [{ id: "src-unrelated", revision: 1 }], "revoked");
  const R = forget(f, { kind: "source", id: "src-Y" });
  expect(marked(f, 9, R), "MALFORMED STRING ENTRY CITES").toBe(true);
  expect(marked(f, 11, R), "NON-TEXT ID CITES").toBe(true);
  expect(marked(f, 13, R), "LIVE MALFORMED UNCHANGED (cites nothing)").toBe(false);
  expect(marked(f, 15, R), "UNRELATED KEPT").toBe(false);
  expect(proven(f.db), "READY PROOF holds with the MALFORMED_REF rows").toBe(true);
});

it("RECORD-VERSION: a record Forget of one version marks a live receipt of that version and a revoked one of any version, by index", () => {
  const f = fixture();
  receipt(f, "rv-live-same", 17, [], "delivered", [{ id: "rec-A", version: 2 }]);
  receipt(f, "rv-live-other", 19, [], "delivered", [{ id: "rec-A", version: 1 }]);
  receipt(f, "rv-revoked-other", 21, [], "revoked", [{ id: "rec-A", version: 1 }]);
  expect(revocationIndexReady(f.db)).toBe(true);
  const R = forget(f, { kind: "record", id: "rec-A", version: 2 });
  expect(marked(f, 17, R), "LIVE SAME VERSION CITES").toBe(true);
  expect(marked(f, 21, R), "REVOKED OTHER VERSION CITES (a revoked receipt cites at any version)").toBe(true);
  expect(marked(f, 19, R), "LIVE OTHER VERSION KEPT (a live receipt cites the version it names)").toBe(false);
});

it("UPGRADE: a 1.0.25 file upgrades in one transaction, a Forget during an interrupted rebuild reads the JSON, the finished rebuild is proven", () => {
  const db = new DatabaseSync(":memory:");
  try {
    v1025.migrateMemorySchema(db, "active");
    expect(Number(db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(15);
    for (let i = 0; i < 40; i++) rawReceipt(db, `r${String(i).padStart(3, "0")}`, 101 + 2 * i, [{ id: `src-${i}`, revision: 1 }], i % 2 ? "revoked" : "delivered");
    rawReceipt(db, "zz-late", 301, [{ id: "src-L", revision: 1 }], "revoked");
    expect(Number(db.prepare("SELECT count(*) AS n FROM memory_disclosure_refs WHERE bundle_id IN (SELECT bundle_id FROM memory_disclosures WHERE state='revoked')").get()!.n), "v15 holds no revoked refs").toBe(0);
    migrateMemorySchema(db, "active");
    expect(Number(db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(MEMORY_SCHEMA_VERSION);
    expect(revocationIndexReady(db), "NOT READY until the rebuild is proven").toBe(false);
    const f = fixture(db);
    for (const lsn of [103, 179, 301]) f.reply("T", `g${lsn}`, lsn);
    let R = forget(f, { kind: "source", id: "src-1" });
    expect(marked(f, 103, R), "FORGET BEFORE THE REBUILD reads the revoked receipt's JSON").toBe(true);
    // interrupted: one slice of 8 receipts, then a Forget of a receipt past the cursor
    expect(buildRevocationIndexStep(db, 8).ready).toBe(false);
    R = forget(f, { kind: "source", id: "src-L" });
    expect(marked(f, 301, R), "FORGET DURING AN INTERRUPTED REBUILD").toBe(true);
    for (let i = 0; i < 20 && !buildRevocationIndexStep(db, 8).ready; i++) { /* the rest of the rebuild */ }
    expect(revocationIndexReady(db)).toBe(true);
    expect(proven(db), "READY PROOF after the rebuild").toBe(true);
    R = forget(f, { kind: "source", id: "src-39" });
    expect(marked(f, 179, R), "FORGET AFTER THE REBUILD finds the revoked receipt by index").toBe(true);
  } finally { db.close(); }
});

it("DOWNGRADE: v16 -> v15 is accepted by the real 1.0.25 validator and opens in 1.0.25; without it 1.0.25 refuses as newer", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrateMemorySchema(db, "active");
    rawReceipt(db, "live", 21, [{ id: "src-A", revision: 1 }], "delivered", [{ id: "rec-A", version: 2 }]);
    rawReceipt(db, "gone", 23, [{ id: "src-B", revision: 1 }], "revoked", [{ id: "rec-B", version: 1 }]);
    rawReceipt(db, "odd", 25, ["junk"], "revoked");
    validateMemorySchema(db);
    expect(() => v1025.validateMemorySchema(db), "1.0.25 refuses a v16 file").toThrow(/MEMORY_SCHEMA_NEWER/);
    expect(() => downgradeMemorySchema(db, 15), "DOWN STEP: v16 -> v15 commits with its own v15 proof").not.toThrow();
    expect(Number(db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(15);
    expect(revocationIndexReady(db)).toBe(true);
    expect(() => v1025.validateMemorySchema(db), "1.0.25's own validator, full proofs").not.toThrow();
    v1025.migrateMemorySchema(db, "active");
    expect(db.prepare("SELECT bundle_id AS b FROM memory_disclosure_refs ORDER BY 1,kind").all().map(row => row.b), "only the live receipt's rows, as 1.0.25 keeps them").toEqual(["live", "live"]);
    // and back up: the rebuild restores the revoked rows and the MALFORMED_REF row
    migrateMemorySchema(db, "active");
    for (let i = 0; i < 20 && !buildRevocationIndexStep(db, 8).ready; i++) { /* rebuild */ }
    validateMemorySchema(db);
    expect(Number(db.prepare("SELECT count(*) AS n FROM memory_disclosure_refs WHERE bundle_id IN ('gone','odd')").get()!.n)).toBe(3);
  } finally { db.close(); }
});

it("DOWNGRADE CLI: memory-downgrade --to 15 (the command 1.0.25's MEMORY_SCHEMA_NEWER names) takes a stopped 1.0.26 folder to a file 1.0.25 accepts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "murage-v16-down-"));
  try {
    const db = new DatabaseSync(join(dir, "messages.db"));
    try {
      migrateMemorySchema(db, "active");
      rawReceipt(db, "live", 21, [{ id: "src-A", revision: 1 }], "delivered");
      rawReceipt(db, "gone", 23, [{ id: "src-B", revision: 1 }], "revoked");
      expect(() => v1025.validateMemorySchema(db)).toThrow(/--to 15/);
    } finally { db.close(); }
    await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", dir, "--to", "15"]), "STEP BACK COMMAND").resolves.toMatchObject({ ok: true, memoryFormat: { from: 16, to: 15 } });
    const after = new DatabaseSync(join(dir, "messages.db"));
    try {
      expect(() => v1025.validateMemorySchema(after), "1.0.25 accepts the stepped-back folder").not.toThrow();
      expect(after.prepare("SELECT DISTINCT bundle_id AS b FROM memory_disclosure_refs").all().map(row => row.b)).toEqual(["live"]);
    } finally { after.close(); }
  } finally { removeTempDirSync(dir); }
});
