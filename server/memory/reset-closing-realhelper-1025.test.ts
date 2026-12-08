// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-realreset r6 (DESIGN q1025-realreset rev1 (d), MAIN-RULING 2026-12-08T11:44:44Z; PRECHECK H2 of r5; owners: witnesses = q1025-realreset,
// fix = q1025-realreset-fable, ingress W7 + tip rig = q1025-realreset-fable r5, rulings = laptop MAIN). The design's rows with the REAL helper:
// nothing is forked by a fake. The controller's own start() forks the product's helper (SPAWNED_PROXIES.memoryWorker); the helper is sent the
// reset R the durable row asks for, opens a new index, writes reset_done = R and says `initialised` with resetDone = R; that message reaches
// settleOverrun -> completeIndexReset through the controller's own ingress (receiveWorkerMessage -> dispatchWorkerMessage, under the memory
// source). A row's fixture step (a lock, a hold, a crash trigger, an edit) runs just before that real message is handled, and the state is
// read just after it, before the helper is sent any batch. From that message on the controller's timers are fake, so the retry is the
// controller's own tick at RESET_PAGE_GAP_MS. D-W4 opens a store file written by 1.0.24's own code (testdata/reset-1024-requested.db.gz).
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { holdWritersForIndexBuild, writersHeldForIndexBuild } from "../db-busy.ts";
import { ioBudget } from "../io-budget.ts";
import { DatabaseSync } from "../sqlite-open.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { captureSource } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryIndexReaderState, ownerIndexHandle, unblockMemoryIndexReader } from "./index-reader.ts";
import { RECALL_CHANGE_SET } from "./recall-view-schema.ts";
import { indexResetDue, MemoryWorkerController, noteIndexStop } from "./worker-controller.ts";

type Message = Record<string, unknown>;
type Internals = { child: unknown; startReset: { resetId: number } | null; dispatchWorkerMessage(child: unknown, message: unknown): void; tick(requested?: boolean): void };
const THREAD = "7f00a32e-17a4-426b-bdc6-910220ba66c9";
const controllers: MemoryWorkerController[] = [];
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: THREAD }], groups: [] }); setMemoryMode("capture");
});
afterEach(async () => {
  if (writersHeldForIndexBuild()) holdWritersForIndexBuild(false);
  vi.useRealTimers();
  for (const c of controllers.splice(0)) await c.stop().catch(() => {});
  unblockMemoryIndexReader(); closeDatabase();
});
/** The retry gap after a busy database (worker-controller.ts RESET_PAGE_GAP_MS); a literal so the identical file runs on the pre-fix sha. */
const RESET_PAGE_GAP_MS = 4_000;
function pendingRecord() {
  const messageId = randomUUID();
  storeAnchorMessage(database(), THREAD, messageId, "the harbour gate code " + messageId, "user");
  captureSource(database(), { id: `message:${THREAD}:${randomUUID()}`, threadId: THREAD, messageId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: "the harbour gate code " + messageId });
  const work = claimMemoryJob("reset-fixture")!;
  publishMemoryWork(work, "reset-fixture", captureWork(work));
}
/** `n` captured records, every receipt indexed, and the reset the next helper start must carry ('requested'). */
function store(n: number): number {
  for (let i = 0; i < n; i++) pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  noteIndexStop({ fileId: "f1", seq: 0, kind: "stop" } as never);
  return indexResetDue()!.resetId;
}
const owed = () => Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status IN ('pending','pending-archive')").get()!.n);
const receiptCount = () => Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts").get()!.n);
const rowState = () => String(database().prepare("SELECT state FROM index_overrun WHERE id=1").get()?.state ?? "none");
const ranges = () => Number(database().prepare("SELECT count(*) n FROM memory_recall_changes WHERE kind='receipts'").get()!.n);
const status = () => database().prepare("SELECT lexical_status s,count(*) n FROM memory_projection_receipts GROUP BY 1").all().reduce<Record<string, number>>((all, row) => ({ ...all, [String(row.s)]: Number(row.n) }), {});
const readerBlocked = () => { ownerIndexHandle(); return memoryIndexReaderState() === "blocked"; };
/** The closing write fails before its commit (a crash inside it): a TEMP trigger on the server's own connection aborts the 'complete' write. */
const failCompleteWrite = () => database().exec("CREATE TEMP TRIGGER rr6_crash BEFORE UPDATE ON main.index_overrun WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'rr6 crash before commit'); END");
const dropFailCompleteWrite = () => database().exec("DROP TRIGGER IF EXISTS temp.rr6_crash");

type Settled<T> = { at: T; owed0: number; ms: number; carried: number | null; message: Message; child: unknown; controller: MemoryWorkerController; replay(): void };
/** The controller's own start forks the real helper; `before` runs just before its real `initialised` is handled, `read` just after (given
 * the receipts owed at that moment: the start may capture one of its own, so "nothing owed" is counted from the message). */
async function realStart<T>(before: () => void, read: (owed0: number) => T): Promise<Settled<T>> {
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  const internals = controller as unknown as Internals;
  const dispatch = internals.dispatchWorkerMessage.bind(controller);
  let seen = false;
  const settled = new Promise<Settled<T>>((resolve, reject) => {
    internals.dispatchWorkerMessage = (child, message) => {
      if (seen || (message as Message)?.type !== "initialised") { dispatch(child, message); return; }
      seen = true;
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
        const carried = internals.startReset?.resetId ?? null;
        before();
        const owed0 = owed();
        const t0 = process.hrtime.bigint();
        dispatch(child, message);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        resolve({ at: read(owed0), owed0, ms, carried, message: message as Message, child, controller, replay: () => dispatch(child, message) });
      } catch (error) { reject(error); }
    };
  });
  controller.start(); controller.warmForIntent();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = globalThis.setTimeout(() => reject(new Error("setup: the real helper never said initialised")), 150_000); });
  try { return await Promise.race([settled, late]); } finally { globalThis.clearTimeout(timer); }
}
/** One firing of the controller's own timer after the retry gap (schedule: withSource("memory-worker", tick)). */
function retryTick(controller: MemoryWorkerController) { vi.advanceTimersByTime(RESET_PAGE_GAP_MS); ioBudget.withSource("memory-worker", () => (controller as unknown as Internals).tick(false)); }
const T = 200_000;
/** The minute's background room is spent (controller-refusal-retry.test.ts fill), as on the owner's store (11072 BG_DEFERRED in 30 min): every
 * memory-source write is refused until it rolls; the closing transaction is not one of them. */
function spendMinute() {
  for (let size = 16 * 1024 * 1024; size >= 4096; size >>= 1) for (let t = ioBudget.admit("BG", size); t; t = ioBudget.admit("BG", size)) ioBudget.settle(t, t.bytes);
  expect(ioBudget.admit("BG", 4096), "setup: the ledger admits no background write").toBeNull();
}

it.each([10, 1000])("RH-W1/W2 N=%i ONE SETTLE AT THE REAL HELPER'S MESSAGE ON A SPENT MINUTE: the row turns complete with every receipt owed, one journal range row per 256, the reader open", async n => {
  const R = store(n);
  let before = 0;
  const s = await realStart(() => { spendMinute(); before = ranges(); }, () => ({ state: rowState(), owed: owed(), ranges: ranges() - before, blocked: readerBlocked() }));
  expect({ carried: s.carried, resetDone: s.message.resetDone }, "setup: the real helper carried R and finished it").toEqual({ carried: R, resetDone: R });
  expect(s.at).toEqual({ state: "complete", owed: receiptCount(), ranges: Math.ceil(receiptCount() / RECALL_CHANGE_SET), blocked: false });
}, T);

it.each([10, 1000])("RH-W1 N=%i ONE TRANSACTION: the closing write fails before its commit and NO receipt was owed, so no page of receipts committed on its own (the count of receipt transactions is 1); the retry completes it", async n => {
  store(n);
  const s = await realStart(failCompleteWrite, o => ({ state: rowState(), owed: owed() - o }));
  dropFailCompleteWrite();
  retryTick(s.controller);
  expect({ failed: s.at, retried: { state: rowState(), owed: owed() } }).toEqual({ failed: { state: "requested", owed: 0 }, retried: { state: "complete", owed: receiptCount() } });
}, T);

it("RH-W3 RESTART: the server dies inside the closing transaction (N=1000); a new controller's real helper carries R again and its report closes the reset in one settle", async () => {
  const R = store(1000);
  const first = await realStart(failCompleteWrite, o => ({ state: rowState(), owed: owed() - o }));
  vi.useRealTimers();
  await first.controller.stop().catch(() => {});
  closeDatabase(); // the TEMP trigger dies with the connection, as a crash would end it
  const second = await realStart(() => {}, () => ({ state: rowState(), owed: owed(), blocked: readerBlocked() }));
  expect({ carried: second.carried }, "setup: the restarted helper carried R").toEqual({ carried: R });
  expect({ died: first.at, restarted: second.at }).toEqual({ died: { state: "requested", owed: 0 }, restarted: { state: "complete", owed: receiptCount(), blocked: false } });
}, T);

// testdata/reset-1024-requested.db.gz was written by 1.0.24's own code (0b2ac81e51: database(), its memory schema and migrations, capture,
// noteIndexStop/indexResetDue) in the job dir of q1025-realreset r6, then VACUUMed: 600 captured records, receipts 280 indexed, 300 pending
// (owed by old pages), 10 delete-pending, 10 deleted, one record archived, index_overrun row 'requested' 3 days old, resets 3, kind delete.
it("RH-W4 UPGRADE FROM A REAL 1.0.24 STORE: this build opens 1.0.24's file, the real helper carries the days-old R, and one settle completes it, deletes untouched, the archived record pending-archive", async () => {
  closeDatabase(); for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
  writeFileSync(join(DATA_DIR, "messages.db"), gunzipSync(readFileSync(new URL("./testdata/reset-1024-requested.db.gz", import.meta.url))));
  const row = database().prepare("SELECT resets,kind,state FROM index_overrun WHERE id=1").get();
  const archived = String(database().prepare("SELECT id FROM memory_records WHERE state='archived'").get()!.id);
  const before = status();
  expect({ row: { ...row }, before }, "setup: the 1.0.24 file as written").toEqual({ row: { resets: 3, kind: "delete", state: "requested" }, before: { indexed: 280, pending: 300, "delete-pending": 10, deleted: 10 } });
  const s = await realStart(() => {}, () => ({ state: rowState(), after: status(), archived: String(database().prepare("SELECT lexical_status s FROM memory_projection_receipts WHERE record_id=?").get(archived)!.s) }));
  const after = s.at.after;
  expect({ state: s.at.state, archived: s.at.archived, indexed: after.indexed ?? 0, deletes: [after["delete-pending"], after.deleted], owedAll: (after.pending ?? 0) + (after["pending-archive"] ?? 0) === receiptCount() - 20 })
    .toEqual({ state: "complete", archived: "pending-archive", indexed: 0, deletes: [10, 10], owedAll: true });
}, T);

it("RH-W5 BUSY: another connection holds the write lock at the real helper's message; the closing work gives up within about 50 ms with nothing written, the retry at the gap completes it", async () => {
  store(1000);
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const s = await realStart(() => holder.exec("BEGIN IMMEDIATE"), o => { holder.exec("COMMIT"); return { state: rowState(), owed: owed() - o }; });
    retryTick(s.controller);
    expect({ fast: s.ms < 500, during: s.at, retried: { state: rowState(), owed: owed() } }).toEqual({ fast: true, during: { state: "requested", owed: 0 }, retried: { state: "complete", owed: receiptCount() } });
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
}, T);

it.each(["owner turn", "writer hold"] as const)("RH-W6 HOLD AT THE REAL HELPER'S MESSAGE (%s): nothing is written and the reader stays shut while it is in force; the tick after its release completes the reset", async hold => {
  store(1000);
  let release = () => {};
  const s = await realStart(() => {
    if (hold === "owner turn") release = controllers.at(-1)!.holdForTurn();
    else { holdWritersForIndexBuild(true); release = () => holdWritersForIndexBuild(false); }
  }, o => ({ state: rowState(), owed: owed() - o, blocked: readerBlocked() }));
  release();
  retryTick(s.controller);
  expect({ held: s.at, released: { state: rowState(), owed: owed(), blocked: readerBlocked() } })
    .toEqual({ held: { state: "requested", owed: 0, blocked: true }, released: { state: "complete", owed: receiptCount(), blocked: false } });
}, T);

it("RH-W7 WARM HIT: the real helper's own resetDone = R message delivered again after 'complete' writes nothing (data_version by PRAGMA on an observer connection)", async () => {
  store(1000);
  const s = await realStart(() => {}, () => rowState());
  for (let i = 0; i < 12 && rowState() !== "complete"; i++) retryTick(s.controller); // the pre-fix pages close it a tick at a time; the fix at the message
  expect(rowState(), "setup: the reset is complete before the replay").toBe("complete");
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const observer = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const dv = () => Number((observer.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
    const v0 = dv();
    s.replay();
    retryTick(s.controller);
    expect({ state: rowState(), owed: owed(), changed: dv() !== v0 }).toEqual({ state: "complete", owed: 0, changed: false });
  } finally { observer.close(); }
}, T);

it.each(["none", "other", "waiting"] as const)("RH-W8 MISS (%s): the real helper's report no longer matches a 'requested' row of its reset; nothing is owed and the row is unchanged", async kind => {
  store(10);
  let rowBefore = "";
  const s = await realStart(() => {
    if (kind === "none") database().prepare("DELETE FROM index_overrun").run();
    if (kind === "waiting") database().prepare("UPDATE index_overrun SET state='waiting', due_at=? WHERE id=1").run(Date.now() + 86_400_000);
    if (kind === "other") database().prepare("UPDATE index_overrun SET reset_id=reset_id+1 WHERE id=1").run();
    rowBefore = JSON.stringify(database().prepare("SELECT * FROM index_overrun").all());
  }, o => ({ owed: owed() - o, row: JSON.stringify(database().prepare("SELECT * FROM index_overrun").all()) }));
  expect(s.at).toEqual({ owed: 0, row: rowBefore });
}, T);

it("RH-W9 FOREIGN COMMIT: capture adds a receipt between the real helper's report (database busy) and the retry; the retry owes all of them, the new one too", async () => {
  store(1000);
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const s = await realStart(() => holder.exec("BEGIN IMMEDIATE"), () => { holder.exec("COMMIT"); return rowState(); });
    const before = receiptCount();
    pendingRecord();
    database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
    retryTick(s.controller);
    expect({ during: s.at, grew: receiptCount() > before, state: rowState(), owed: owed() }).toEqual({ during: "requested", grew: true, state: "complete", owed: receiptCount() });
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
}, T);

it("RH-W10 EDIT: a record is archived between the real helper's report (database busy) and the retry; its receipt is owed as pending-archive, the rest pending", async () => {
  store(1000);
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const s = await realStart(() => holder.exec("BEGIN IMMEDIATE"), () => { holder.exec("COMMIT"); return rowState(); });
    const archived = String(database().prepare("SELECT record_id id FROM memory_projection_receipts ORDER BY rowid LIMIT 1 OFFSET 500").get()!.id);
    database().prepare("UPDATE memory_records SET state='archived' WHERE id=?").run(archived);
    retryTick(s.controller);
    expect({ during: s.at, state: rowState(), after: status() }).toEqual({ during: "requested", state: "complete", after: { pending: receiptCount() - 1, "pending-archive": 1 } });
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
}, T);
