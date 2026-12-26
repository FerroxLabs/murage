// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-revokestorm W-CKPT-NOLOCK (MAIN-RULING :21384, ledger M20 step 2). Owners: fix + witness = q1026-revokestorm; rulings = MAIN.
// Real store (seandb-1209 copy, board :21371): the controller's checkpoint roll (worker-controller.ts refreshCheckpoint ->
// consolidate.ts rollCheckpoint) judged its evidence inside BEGIN IMMEDIATE and held the messages.db write lock 120-150 ms, 30 times in
// 24 minutes, changing 0 rows each time (evidence still being checked while a revoke is marked). Now the roll is judged on a read
// snapshot first and takes the write lock only when it has rows to change.
// The real controller, the real database and debt marker, a real revoke pending window. The only hook is a probe on the roll's evidence read
// (the excerpt query of consolidate.ts checkpointEvidence, read while the roll judges): it delegates to the real prepare and, during a roll,
// tries BEGIN IMMEDIATE on a second connection to the same file with no busy wait. W-CKPT-SETTLED also probes at the roll's head read.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDatabase, database, transaction } from "../database.ts";
import { ownerFirst } from "../owner-first.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureMessage } from "./capture.ts";
import { threadCheckpointId } from "./checkpoints.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { memoryLookup } from "./deny-read.ts";
import { memoryRefKey } from "./lineage-types.ts";
import { resetHealthScan } from "./health.ts";
import { notifyMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { resetRetentionScan } from "./retention.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { freshDataDir } from "./testing/recall-fixture.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { buildWindowSummariesNow } from "./window-summary.ts";
import { MEMORY_IDLE_SWEEP_MS, MemoryWorkerController } from "./worker-controller.ts";
import type { Message } from "../store.ts";

const probe = vi.hoisted(() => ({ rolling: false, path: "", tries: [] as { roll: number; ok: boolean }[], outcomes: [] as string[] }));
vi.mock("./consolidate.ts", async original => {
  const actual = await original<typeof import("./consolidate.ts")>();
  return { ...actual, refreshMemoryCheckpoint: (...args: Parameters<typeof actual.refreshMemoryCheckpoint>) => {
    probe.rolling = true;
    try { const outcome = actual.refreshMemoryCheckpoint(...args); probe.outcomes.push(`${outcome.status}:${outcome.reason ?? ""}`); return outcome; }
    finally { probe.rolling = false; }
  } };
});

const THREAD = "t-0";
let controller: MemoryWorkerController | undefined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date", "performance"] });
  vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  reconcileMemoryRoster({ memoryRosterRevision: 1, bots: [{ id: "bot-0", threadId: THREAD }], groups: [] });
  const fixture = new WritetimeFixture(database()).cert(true);
  fixture.ready(THREAD, true);
  resetHealthScan(); resetRetentionScan();
  vi.spyOn(ownerFirst, "admit").mockReturnValue({ admitted: true, forced: false });
  probe.path = String((database().prepare("PRAGMA database_list").get() as { file: string }).file);
  probe.tries = []; probe.outcomes = []; probe.rolling = false;
  // the handle's own prepare (io-budget.ts meters it per connection), so the probe sees every statement the roll prepares
  const handle = database(), prepare = handle.prepare.bind(handle);
  vi.spyOn(handle, "prepare").mockImplementation((sql: string) => {
    if (probe.rolling && (sql.includes("AS excerpt") || sql === "SELECT * FROM memory_checkpoint_heads WHERE family_id=?")) {
      const other = new DatabaseSync(probe.path, { timeout: 0 });
      try { other.exec("BEGIN IMMEDIATE"); other.exec("ROLLBACK"); probe.tries.push({ roll: probe.outcomes.length, ok: true }); }
      catch { probe.tries.push({ roll: probe.outcomes.length, ok: false }); } finally { other.close(); }
    }
    return prepare(sql);
  });
});
afterEach(async () => { await controller?.stop(); controller = undefined; closeDatabase(); vi.restoreAllMocks(); vi.useRealTimers(); });

function owedToolRow(id: string) {
  transaction(db => {
    storeAnchorMessage(db, THREAD, id, "notes.md: 3 lines kept", "bot");
    captureMessage(db, THREAD, { at: 1, id, role: "bot", kind: "activity", turnId: `turn-${id}`, text: "notes.md: 3 lines kept", tool: { name: "read_file", ok: true } } as unknown as Message);
  });
}
/** Every row a roll may write, in a fixed order, ids of generated records kept (the same fixture writes the same ids). */
function checkpointRows() {
  const db = database(), rows: Record<string, unknown[]> = {};
  for (const [table, order] of [["memory_checkpoint_heads", "family_id"], ["memory_checkpoint_members", "record_id"], ["memory_checkpoint_publications", "job_id"],
    ["memory_evidence", "record_id,source_id"], ["memory_projection_receipts", "record_id"], ["memory_recall_changes", "object_id"]] as const)
    rows[table] = db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
  rows.records = db.prepare("SELECT id,version,kind,text,assertion,state FROM memory_records ORDER BY id").all();
  rows.debts = db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('checkpoint-pending','checkpoint-disposition') ORDER BY id").all();
  return JSON.parse(JSON.stringify(rows)) as Record<string, unknown[]>;
}
async function runController(ms: number) {
  setMemoryMode("capture");
  controller ??= new MemoryWorkerController({});
  controller.start();
  notifyMemoryWork();
  await vi.advanceTimersByTimeAsync(ms);
}

it("W-CKPT-NOLOCK an unchanged controller roll (evidence still being checked) takes no write lock: a second connection's BEGIN IMMEDIATE during it succeeds at once (base: refused every roll)", async () => {
  owedToolRow("tool-1");
  // a revoke is still being marked on the thread: the roll's evidence is "checking", so the roll defers and changes nothing
  const scope = String((database().prepare("SELECT scope_id FROM memory_sources LIMIT 1").get() as { scope_id: string }).scope_id);
  new WritetimeFixture(database()).job(1, 0).pending(THREAD, 0, 1).pendingScope(scope, 0, 1);
  await runController(MEMORY_IDLE_SWEEP_MS);
  expect(probe.outcomes.length, "fixture: the controller rolled the debt").toBeGreaterThan(0);
  // the first roll writes the family's head row; every later one has nothing to change
  const before = checkpointRows(), first = probe.outcomes.length;
  await vi.advanceTimersByTimeAsync(4 * MEMORY_IDLE_SWEEP_MS);
  expect(probe.outcomes.length - first, `fixture: the controller rolled the debt again: ${JSON.stringify(probe.outcomes)}`).toBeGreaterThan(0);
  expect(new Set(probe.outcomes), `fixture: every roll deferred on checking evidence: ${JSON.stringify(probe.outcomes)}`).toEqual(new Set(["deferred:evidence-checking"]));
  const tries = probe.tries.filter(t => t.roll >= first);
  expect(tries.length, "fixture: the probe ran inside the unchanged rolls").toBeGreaterThan(0);
  expect(checkpointRows(), "an unchanged roll changes no row").toEqual(before);
  expect(tries.filter(t => !t.ok).length, `second connection BEGIN IMMEDIATE refused during unchanged rolls: ${JSON.stringify(tries)}`).toBe(0);
}, 60_000);

it("W-CKPT-SAMEROWS a changed controller roll writes the checkpoint rows as before and still writes under the lock (equality control)", async () => {
  owedToolRow("tool-1");
  await runController(3 * MEMORY_IDLE_SWEEP_MS);
  const rows = checkpointRows();
  // the base's rows for this fixture: one head on record <family>:1, one member with the tool row's handle, one publication, the debt gone
  expect(rows.memory_checkpoint_heads).toHaveLength(1);
  const head = rows.memory_checkpoint_heads[0] as { family_id: string; record_id: string; record_version: number; sequence: number; state: string };
  expect({ record: head.record_id, version: head.record_version, sequence: head.sequence, state: head.state }).toEqual({ record: `${head.family_id}:1`, version: 1, sequence: 1, state: "active" });
  expect(rows.records).toEqual([{ id: head.record_id, version: 1, kind: "checkpoint", assertion: "assistant-inference", state: "active",
    text: 'Working evidence; statements are not fulfilled commitments.\nObserved tool outcome (completed): "read_file\\nnotes.md: 3 lines kept"' }]);
  expect(rows.memory_checkpoint_members).toHaveLength(1);
  const handles = JSON.parse(String((rows.memory_checkpoint_members[0] as { handles: string }).handles)) as { sourceId: string; revision: number; startByte: number; endByte: number }[];
  expect(handles).toHaveLength(1);
  // full rows (ASTRA r17 Medium): the evidence is the member's one handle, the publication names the tool row's job, the receipt is pending
  const source = database().prepare("SELECT s.id,s.revision,j.id AS job FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id").get() as { id: string; revision: number; job: string };
  expect(handles[0]).toMatchObject({ sourceId: source.id, revision: source.revision, startByte: 0 });
  expect(rows.memory_evidence).toEqual([{ record_id: head.record_id, record_version: 1, source_id: source.id, source_revision: source.revision, start_byte: 0, end_byte: handles[0].endByte }]);
  expect(rows.memory_checkpoint_publications).toEqual([{ family_id: head.family_id, job_id: source.job, record_id: head.record_id, record_version: 1 }]);
  expect(rows.memory_projection_receipts).toEqual([{ record_id: head.record_id, record_version: 1, index_generation: 0, lexical_status: "pending", embedding_status: "pending", error: null }]);
  expect(rows.debts, "the debt marker is settled").toEqual([]);
  expect(probe.outcomes[0], "the roll published").toBe("updated:");
  // the changed roll is judged again under the write lock: the probe saw the lock held
  expect(probe.tries.some(t => !t.ok), `a changed roll writes under the lock: ${JSON.stringify(probe.tries)}`).toBe(true);
}, 60_000);

// W-CKPT-SETTLED (ASTRA r17 High, SITES.md): a roll of a job that is already settled (published or disposed, its debt gone) changes no row and
// takes no write lock. One row per guarded write site of rollCheckpoint; each is driven by the shared refresh every caller uses
// (consolidate.ts refreshMemoryCheckpoint, as precompact-flush.ts:114 / recent.ts:31 call it) after the real controller settled the debt.
const sourceOf = (n: number) => database().prepare("SELECT s.id,s.revision,s.scope_id FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id ORDER BY j.rowid LIMIT 1 OFFSET ?").get(n - 1) as { id: string; revision: number; scope_id: string };
const jobOf = (n: number) => String((database().prepare("SELECT id FROM memory_jobs ORDER BY rowid LIMIT 1 OFFSET ?").get(n - 1) as { id: string }).id);
async function publishTwo() { owedToolRow("tool-1"); await runController(3 * MEMORY_IDLE_SWEEP_MS); owedToolRow("tool-2"); notifyMemoryWork(); await vi.advanceTimersByTimeAsync(3 * MEMORY_IDLE_SWEEP_MS); }
const SETTLED: [site: string, settle: () => Promise<void>, outcome: string][] = [
  ["publishedResult debt DELETE (consolidate.ts publishedResult): a published job retried, head still on it", async () => { owedToolRow("tool-1"); await runController(3 * MEMORY_IDLE_SWEEP_MS); }, "unchanged:"],
  ["publishedResult debt DELETE: an older published job retried after the head moved on", publishTwo, "unchanged:"],
  ["noCheckpoint UPDATE (consolidate.ts noCheckpoint): an archived head, the debt already disposed", async () => { owedToolRow("tool-1"); await runController(3 * MEMORY_IDLE_SWEEP_MS); database().exec("UPDATE memory_checkpoint_heads SET state='archived'"); }, "deferred:owner-archived-checkpoint"],
  ["published head clear UPDATE (published path, evidence gone): an older publication withheld, the head on a newer one", async () => { await publishTwo(); database().prepare("UPDATE memory_records SET state='superseded' WHERE id=(SELECT record_id FROM memory_checkpoint_publications WHERE job_id=?)").run(jobOf(1)); }, "deferred:published-evidence-unavailable"],
  ["no-items head clear UPDATE (nothing to quote): the head already empty, the debt already disposed", async () => {
    owedToolRow("tool-1"); const source = sourceOf(1), family = threadCheckpointId(source.scope_id, THREAD);
    database().prepare("INSERT INTO memory_checkpoint_heads(family_id,scope_id,thread_id) VALUES(?,?,?)").run(family, source.scope_id, THREAD);
    database().prepare("INSERT INTO memory_checkpoint_exclusions VALUES(?,?,?)").run(family, source.id, source.revision);
    await runController(3 * MEMORY_IDLE_SWEEP_MS); }, "deferred:no-current-completed-evidence"],
];
it.each(SETTLED)("W-CKPT-SETTLED %s: the retry changes no row and takes no write lock", async (_site, settle, outcome) => {
  await settle();
  expect(probe.outcomes.length, `fixture: the controller settled the debt: ${JSON.stringify(probe.outcomes)}`).toBeGreaterThan(0);
  const before = checkpointRows(), first = probe.outcomes.length;
  expect(before.debts.filter(d => !String((d as { intent: string }).intent).includes("disposition")), "fixture: no debt left").toEqual([]);
  const result = refreshMemoryCheckpoint(jobOf(1));
  expect(`${result.status}:${result.reason ?? ""}`, "fixture: the retry reached the site").toBe(outcome);
  const tries = probe.tries.filter(t => t.roll >= first);
  expect(tries.length, "fixture: the probe ran inside the retry").toBeGreaterThan(0);
  expect(checkpointRows(), "a settled retry changes no row").toEqual(before);
  expect(tries.filter(t => !t.ok).length, `second connection BEGIN IMMEDIATE refused during a settled retry: ${JSON.stringify(tries)}`).toBe(0);
}, 60_000);

// W-CKPT-OVERFLOW (ASTRA :21870 High, LATE): the roll's read pass must judge a published checkpoint as the write pass does. A scope past
// PENDING_READ_LIMIT pending rows is answered by its window summary (window-summary.ts summaryWindow), which lives on the connection; the
// read pass handed the lookup a fresh proxy, so the summary was never found, everything was held and the settled retry deferred until the
// backlog drained. Here every pending window starts after the checkpoint was made, and the real connection's summary proves it.
/** The controller publishes, then 300 pending windows on the checkpoint's scope start at `since(created lsn)`; the summary is built on the
 * real connection (the wake's build, run here at once) and the settled job is retried through the shared refresh. */
async function overflowRetry(since: (created: number) => number) {
  owedToolRow("tool-1"); await runController(3 * MEMORY_IDLE_SWEEP_MS);
  const db = database(), head = db.prepare("SELECT record_id,record_version FROM memory_checkpoint_heads").get() as { record_id: string; record_version: number };
  const scope = String((db.prepare("SELECT scope_id FROM memory_records WHERE id=?").get(head.record_id) as { scope_id: string }).scope_id);
  const created = Number((db.prepare("SELECT created_lsn AS c FROM memory_record_lsn WHERE id=? AND version=?").get(head.record_id, head.record_version) as { c: number }).c);
  expect(Number.isSafeInteger(created) && created > 0, "fixture: the checkpoint has a created lsn").toBe(true);
  const fixture = new WritetimeFixture(db);
  transaction(() => { for (let j = 1; j <= 300; j++) fixture.job(j, created + 2000 + j).pendingScope(scope, since(created), j); });
  const ref = { kind: "record" as const, id: head.record_id, version: head.record_version, scopeId: scope }, key = memoryRefKey(ref);
  // the overflowing key holds until its summary is built, then the real connection reads the checkpoint by the summary's window
  memoryLookup(db, [ref], { audience: null });
  expect(buildWindowSummariesNow(db), "fixture: the summary was built").toBeGreaterThan(0);
  const state = memoryLookup(db, [ref], { audience: null }).get(key)?.state;
  const before = checkpointRows(), first = probe.outcomes.length;
  const result = refreshMemoryCheckpoint(jobOf(1));
  return { state, outcome: `${result.status}:${result.reason ?? ""}`, before, tries: probe.tries.filter(t => t.roll >= first) };
}
it("W-CKPT-OVERFLOW a settled retry on a scope with 300 pending windows, all after the checkpoint, is unchanged (not deferred) and takes no write lock", async () => {
  const got = await overflowRetry(created => created + 1000);
  expect(got.state, "fixture: the real connection's summary shows the checkpoint").toBe("shown");
  expect(got.outcome, "a settled retry under a summarised backlog is judged as the write pass judges it").toBe("unchanged:");
  expect(got.tries.length, "fixture: the probe ran inside the retry").toBeGreaterThan(0);
  expect(checkpointRows(), "the retry changes no row").toEqual(got.before);
  expect(got.tries.filter(t => !t.ok).length, `second connection BEGIN IMMEDIATE refused during the retry: ${JSON.stringify(got.tries)}`).toBe(0);
}, 60_000);
