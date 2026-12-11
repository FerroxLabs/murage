// SPDX-License-Identifier: AGPL-3.0-or-later
// W-BOOT-STATUS (q1024-bootload, 1.0.24): a start does not walk the whole memory store for the Memory Details figures.
// Owners: the memory worker controller's status-scan trigger (server/memory/worker-controller.ts independentWorkOnce) and this witness.
// Real data (installed RC, 1.0.24): `SELECT rowid AS rid,state,length(CAST(text AS BLOB)) AS bytes FROM memory_records WHERE rowid>?`
// x79 a minute right after launch, then the same over every source payload: the health and retention figures were measured "once at
// start-up" on every start, an O(stored memory) walk redone on each restart for a line only Memory Details shows. They are measured
// when Details asks (memv2 E6), and only then. Entry point: MemoryWorkerController.start(), the production start.
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { memoryHealth, resetHealthScan } from "./health.ts";
import { memoryRetentionStatus, resetRetentionScan } from "./retention.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));

/** A store the size of the owner's (rowid scan x79 a minute of up to 400-row pages): well past the on-the-spot limit (SMALL_STORE_ROWS). */
const RECORDS = 40_000, SOURCES = 20_000, DISCLOSURES = 2_000;
const restore: Array<() => void> = [];
let controller: MemoryWorkerController;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-01T13:20:00Z"));
  setMemoryMode("capture");
  resetHealthScan(); resetRetentionScan();
  const db = database();
  db.exec("INSERT OR IGNORE INTO memory_scopes VALUES('fixture-scope','workspace','fixture-owner','{}',0)");
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${RECORDS})
    INSERT INTO memory_records SELECT 'fixture-record-'||x,1,'fixture-scope','constraint','fixture remembered words '||x,'owner-statement','active',0,1,NULL,NULL,1 FROM n`);
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${SOURCES})
    INSERT INTO memory_sources SELECT 'fixture-source-'||x,'fixture-scope','fixture-thread',CAST(x AS TEXT),NULL,1,'h'||x,'text','owner','none',NULL,'active' FROM n`);
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${SOURCES})
    INSERT INTO memory_source_versions SELECT 'fixture-source-'||x,1,'h'||x,'{"text":"fixture captured words"}',1 FROM n`);
  // delivered receipts past the supplied figures' on-the-spot limit (health.ts SUPPLIED_SMALL_ROWS): their scan pages too (ASTRA :12514 H1)
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${DISCLOSURES})
    INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at)
    SELECT 'fixture-bundle-'||x,'fixture-thread','fixture-driver',NULL,'[{"id":"fixture-record-1","version":1}]','[]','[]',1,0,10,'delivered',x FROM n`);
  vi.mocked(fork).mockImplementation(() => { throw new Error("no helper is spawned in this test"); });
});
afterEach(async () => { await controller?.stop().catch(() => {}); for (const f of restore.splice(0).reverse()) f(); closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

/** Pages of the two whole-store walks (retention.ts records/sources pages, health.ts source pages) run on this connection. */
function countWalkPages(db: DatabaseSync) {
  const real = db.prepare, wrapped = new WeakSet<object>();
  // every PagedScan site of the status figures (SITES.md I1): retention records, retention sources, captured health, supplied health
  const sites = { records: "SELECT rowid AS rid,state,length(CAST(text AS BLOB)) AS bytes FROM memory_records WHERE rowid>?",
    sources: "SELECT rowid AS rid,length(CAST(payload AS BLOB)) AS bytes FROM memory_source_versions WHERE rowid>?", health: "SELECT s.rowid AS rid,coalesce(",
    supplied: "SELECT rowid AS rid,state,json_array_length(record_versions) AS refs,created_at AS at FROM memory_disclosures WHERE rowid>?" };
  const walks = Object.values(sites);
  let pages = 0;
  const bySite: Record<string, number> = { records: 0, sources: 0, health: 0, supplied: 0 };
  db.prepare = function (this: DatabaseSync, sql: string, ...rest: unknown[]): StatementSync {
    const statement = (real as (...args: unknown[]) => StatementSync).call(this, sql, ...rest);
    if (!walks.some(walk => sql.startsWith(walk)) || wrapped.has(statement)) return statement;
    wrapped.add(statement);
    const all = statement.all as (...args: unknown[]) => unknown[];
    const site = Object.entries(sites).find(([, walk]) => sql.startsWith(walk))![0];
    (statement as unknown as Record<string, unknown>).all = (...args: unknown[]) => { pages++; bySite[site]++; return all.apply(statement, args); };
    return statement;
  } as typeof db.prepare;
  restore.push(() => { db.prepare = real; });
  const read = () => pages;
  read.bySite = () => ({ ...bySite });
  return read;
}

it("W-BOOT-STATUS: a start on an owner-sized store walks no memory row for the Details figures; opening Details measures them", { timeout: 60_000 }, async () => {
  const pages = countWalkPages(database());
  controller = new MemoryWorkerController();
  controller.start();
  // two idle minutes after launch: the base measured the whole store 5 s in
  await vi.advanceTimersByTimeAsync(120_000);
  const startPages = pages();
  console.error(`bootload-status N=${RECORDS}+${SOURCES}+${DISCLOSURES} startPages=${startPages} bySite=${JSON.stringify(pages.bySite())}`);
  expect(startPages, "pages of the whole-store walks run by a start with no Details ask").toBe(0);

  // Opening Memory Details asks (health.ts memoryHealth -> noteStatusAsked): the figures are measured then, and they are the store's.
  memoryHealth(null);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(pages(), "an ask from Details walks the store").toBeGreaterThan(0);
  const retention = memoryRetentionStatus();
  expect(retention.asOf, "the figures carry the time they were taken").not.toBeNull();
  expect(retention.records.reduce((n, row) => n + row.count, 0), "every stored record is counted").toBe(RECORDS);
  // the start's 0 above is not blind to a site: each of the four walks is seen paging once Details asks
  expect(Object.entries(pages.bySite()).filter(([, n]) => n === 0).map(([site]) => site), "status-figure walk sites this witness never saw page").toEqual([]);
});
