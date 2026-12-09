// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memblocked (MAIN-RULING :18788 (1); owners: fix + witnesses = q1025-memblocked, rulings = laptop MAIN). Sean's index reset of 12-05
// stayed 'requested' for days (11072 BG_DEFERRED in 30 min) and the shared index reader stayed shut, so every recall was index=blocked.
// A finished reset's receipts are closing work: never refused by the background minute.
// q1025-realreset (MAIN-RULING 2026-12-08T10:32Z; owners: fix + witnesses = q1025-realreset-fable, rulings = laptop MAIN): the closing work
// was one 256-receipt page every RESET_PAGE_GAP_MS; on real data a page cost about 1 MiB of log (each receipt on a table leaf of its
// own), 14-15 MiB a minute for an hour with the reader shut. It is now ONE transaction at the helper's message; the reader opens with it. Entry: the helper's `initialised` message (dispatchWorkerMessage, worker-controller.ts) and the
// controller's own timer tick (schedule -> withSource("memory-worker", tick)), on a minute the real I/O ledger has spent. The helper child
// is a fake (no index process here); the controller, io-budget ledger, store and index_overrun row are the real ones.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { holdWritersForIndexBuild, writersHeldForIndexBuild } from "../db-busy.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { captureSource } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, notifyOwnerSave, publishMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryIndexReaderState, ownerIndexHandle, unblockMemoryIndexReader } from "./index-reader.ts";
import { RECALL_CHANGE_SET } from "./recall-view-schema.ts";
import {
  indexResetDue, indexResetPending, MemoryWorkerController, noteIndexStop, resetCompletionIo,
} from "./worker-controller.ts";

type FakeChild = import("node:events").EventEmitter & { sent: Array<Record<string, unknown>>; killed: string[]; connected: boolean; stderr: null; send(m: Record<string, unknown>): boolean; kill(signal?: string): boolean };
const h = vi.hoisted(() => ({ children: [] as unknown[], drain: null as null | ((cap: number) => Promise<"drained" | "stuck">), drains: 0, scans: 0, logs: [] as string[] }));
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const fork = () => {
    const child = Object.assign(new EventEmitter(), { sent: [] as Array<Record<string, unknown>>, killed: [] as string[], connected: true, stderr: null,
      send(m: Record<string, unknown>) { child.sent.push(m); return true; }, kill(signal?: string) { child.killed.push(String(signal)); return true; } });
    h.children.push(child);
    return child;
  };
  return { ...real, fork, default: { ...real, fork } };
});
vi.mock("./index-reader.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./index-reader.ts")>();
  return { ...real, drainMemoryIndexReaders: (cap: number) => { h.drains++; return h.drain ? h.drain(cap) : real.drainMemoryIndexReaders(cap); }, memoryIndexScansActive: () => h.scans || real.memoryIndexScansActive() };
});
// WP1 exports removeStopMarker (r3.2.8 3.3 step 2); until WP1 is merged under this branch, its exact body stands in here.
vi.mock("./index-quarantine.ts", async importOriginal => {
  const real = await importOriginal<Record<string, unknown>>();
  if (typeof real.removeStopMarker === "function") return real;
  const { closeSync, fsyncSync, openSync, unlinkSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const syncDirectory = (dir: string) => { if (process.platform === "win32") return; const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } };
  const removeStopMarker = (indexPath: string, io: { unlink?: (file: string) => void; fsyncDir?: (dir: string) => void } = {}) => {
    try { (io.unlink ?? unlinkSync)(`${indexPath}-walstop`); } catch (error) { if ((error as { code?: unknown })?.code !== "ENOENT") throw error; }
    (io.fsyncDir ?? syncDirectory)(dirname(indexPath));
  };
  return { ...real, removeStopMarker };
});
vi.mock("./worker-log.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./worker-log.ts")>();
  return { ...real, logSwallowed: (...args: Parameters<typeof real.logSwallowed>) => { h.logs.push(String(args[1] instanceof Error ? args[1].message : args[1])); return real.logSwallowed(...args); } };
});

type Internals = {
  child: FakeChild | null; ready: boolean; idleExit: unknown; resetDoneSeen: number | null; startReset: { child: unknown; resetId: number } | null; resetDrainRetryAt: number;
  spawn(): void; tick(requested?: boolean): void; onWorkerMessage(child: unknown, message: unknown): void; dispatchWorkerMessage(child: unknown, message: unknown): void;
  heldMessages: unknown[]; };
const THREAD = "7f00a32e-17a4-426b-bdc6-910220ba66c9";
const roster = { bots: [{ id: "bot", threadId: THREAD }], groups: [] };
const MARKER = () => join(DATA_DIR, "memory-index.db-walstop");
let controller: MemoryWorkerController, internals: Internals;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("capture");
  h.children.length = 0; h.drain = null; h.drains = 0; h.scans = 0; h.logs.length = 0;
  delete resetCompletionIo.unlink; delete resetCompletionIo.fsyncDir;
  controller = new MemoryWorkerController({ startHoldMs: 0, manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } as never, modelDirectory: "/unused/model" });
  internals = controller as unknown as Internals;
});
import { ioBudget } from "../io-budget.ts";
afterEach(async () => { if (writersHeldForIndexBuild()) holdWritersForIndexBuild(false); vi.useRealTimers(); await controller.stop().catch(() => {}); unblockMemoryIndexReader(); closeDatabase(); });
function pendingRecord() {
  const messageId = randomUUID();
  storeAnchorMessage(database(), THREAD, messageId, "the harbour gate code " + messageId, "user");
  captureSource(database(), { id: `message:${THREAD}:${randomUUID()}`, threadId: THREAD, messageId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: "the harbour gate code " + messageId });
  const work = claimMemoryJob("reset-fixture")!;
  publishMemoryWork(work, "reset-fixture", captureWork(work));
}
function requestReset(): number {
  noteIndexStop({ fileId: "f1", seq: 0, kind: "stop" } as never);
  const due = indexResetDue()!;
  writeFileSync(MARKER(), JSON.stringify({ fileId: "f1", seq: 0, kind: "stop" }));
  return due.resetId;
}
const readerBlocked = () => { ownerIndexHandle(); return memoryIndexReaderState() === "blocked"; };
function startHelper(): FakeChild {
  internals.spawn();
  const child = h.children.at(-1) as FakeChild;
  internals.onWorkerMessage(child, { type: "ready" });
  return child;
}
/** The minute's background room is spent (controller-refusal-retry.test.ts fill): every memory-source write is refused until it rolls. */
function spendMinute() {
  for (let size = 16 * 1024 * 1024; size >= 4096; size >>= 1) for (let t = ioBudget.admit("BG", size); t; t = ioBudget.admit("BG", size)) ioBudget.settle(t, t.bytes);
  expect(ioBudget.admit("BG", 4096), "spent-minute fixture: the ledger admits no background write").toBeNull();
}
/** The retry gap after a busy database (worker-controller.ts RESET_PAGE_GAP_MS); a literal so the identical file runs on the pre-fix sha. */
const RESET_PAGE_GAP_MS = 4_000;
const owed = () => Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status IN ('pending','pending-archive')").get()!.n);
const rowState = () => String(database().prepare("SELECT state FROM index_overrun WHERE id=1").get()!.state);
/** One firing of the controller's own timer (schedule: withSource("memory-worker", tick)), after `ms` of fake time. */
function timerTick(ms: number) { vi.advanceTimersByTime(ms); spendMinute(); ioBudget.withSource("memory-worker", () => internals.tick(false)); }
function setup(n: number, beforeMessage: () => void = () => {}, ingress = false) {
  const R = requestReset();
  const child = startHelper();
  for (let i = 0; i < n; i++) pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const receipts = Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts").get()!.n);
  expect({ blocked: readerBlocked(), owed: owed(), receipts: receipts > 2 * RECALL_CHANGE_SET }).toEqual({ blocked: true, owed: 0, receipts: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  spendMinute();
  beforeMessage();
  if (ingress) child.emit("message", { type: "initialised", resetDone: R, walOverStop: null }); else internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: R, walOverStop: null });
  return receipts;
}
const journal = () => database().prepare("SELECT kind,count(*) n FROM memory_recall_changes GROUP BY kind").all().reduce<Record<string, number>>((all, row) => ({ ...all, [String(row.kind)]: Number(row.n) }), {});

it("W1 RESET-DONE ON A SPENT MINUTE: the helper's resetDone = R completes the reset at that message, in one step (row complete, every receipt owed, one journal range row per 256 receipts, reader open, no BG_DEFERRED)", () => {
  let before: Record<string, number> = {};
  const receipts = setup(600, () => { before = journal(); });
  const after = journal();
  expect({ state: rowState(), pending: indexResetPending(), owed: owed(), blocked: readerBlocked(), marker: existsSync(MARKER()), deferred: h.logs.filter(l => /BG_DEFERRED/.test(l)).length,
    ranges: (after.receipts ?? 0) - (before.receipts ?? 0), perReceipt: (after.record ?? 0) - (before.record ?? 0) })
    .toEqual({ state: "complete", pending: false, owed: receipts, blocked: false, marker: false, deferred: 0, ranges: Math.ceil(receipts / RECALL_CHANGE_SET), perReceipt: 0 });
}, 120_000);

it("W3 THE CLOSING TRANSACTION KEEPS THE 50 ms LOCK WAIT (ASTRA :18824, MAIN :18827): a competing writer holds messages.db at the helper's message, the closing work gives up fast with nothing written, and the next tick at the retry gap completes it", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let waitedMs = Infinity, during = -1, stateDuring = "", receipts = -1;
  try {
    let started = 0n;
    receipts = setup(600, () => { holder.exec("BEGIN IMMEDIATE"); started = process.hrtime.bigint(); });
    waitedMs = Number(process.hrtime.bigint() - started) / 1e6;
    holder.exec("COMMIT");
    during = owed(); stateDuring = rowState();
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  timerTick(RESET_PAGE_GAP_MS);
  expect({ fast: waitedMs < 500, during, stateDuring, state: rowState(), owed: owed(), blocked: readerBlocked() })
    .toEqual({ fast: true, during: 0, stateDuring: "requested", state: "complete", owed: receipts, blocked: false });
}, 120_000);

// (q1025-memblocked's W4, a lock taken between the last page and the 'complete' write, has no interval left to stand in: the receipts and
// the 'complete' write are one transaction. W3 is the lock witness of that transaction.)

it("W5 NO CLOSING WORK UNDER A WRITER HOLD (ASTRA precheck pass 2 on 6b93084fe6): the message's attempt met a busy database and an index build's hold began; nothing is written while it is in force, the reset completes after its release", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let receipts = -1;
  try { receipts = setup(600, () => holder.exec("BEGIN IMMEDIATE")); holder.exec("COMMIT"); }
  finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  const first = owed();
  holdWritersForIndexBuild(true);
  for (let i = 0; i < 3; i++) timerTick(RESET_PAGE_GAP_MS);
  const held = { owed: owed(), state: rowState() };
  holdWritersForIndexBuild(false);
  timerTick(RESET_PAGE_GAP_MS);
  expect({ first, held, released: { owed: owed(), state: rowState() } }).toEqual({ first: 0, held: { owed: 0, state: "requested" }, released: { owed: receipts, state: "complete" } });
}, 120_000);

// D-2 (MAIN-RULING 2026-12-08T11:44Z on DESIGN q1025-realreset rev1; ASTRA precheck pass 1 on cb4287880a): the first attempt, at the helper's
// message itself, is the synchronous transaction too, so it has the same two guards as the retry.
it("W6 NO CLOSING TRANSACTION UNDER AN OWNER TURN AT THE HELPER'S MESSAGE: a turn is held when the helper says resetDone = R; nothing is written and the reader stays shut until the turn is released, then the tick completes the reset", () => {
  let release = () => {};
  const receipts = setup(600, () => { release = controller.holdForTurn(); });
  const held = { owed: owed(), state: rowState(), blocked: readerBlocked() };
  release();
  timerTick(RESET_PAGE_GAP_MS);
  expect({ held, released: { owed: owed(), state: rowState(), blocked: readerBlocked() } })
    .toEqual({ held: { owed: 0, state: "requested", blocked: true }, released: { owed: receipts, state: "complete", blocked: false } });
}, 120_000);

// MAIN-RULING 2026-12-08T12:44:29Z (3) (ASTRA on 0c830f2bc3): in production the helper's message arrives at the child's "message" listener (onWorkerMessage), which
// QUEUES an 'initialised' that comes under a writer hold and dispatches it when the hold is released (heldMessages / drainHeldMessages). W7 below calls the
// dispatch directly; this row emits the message on the child: nothing is written while it waits in the queue, and the release itself closes the reset (no tick).
it("W7-INGRESS THE HELPER'S MESSAGE THROUGH THE REAL INGRESS QUEUE UNDER A WRITER HOLD: the 'initialised' with resetDone = R is queued while an index build's hold is in force (nothing written, reader shut); the release dispatches it and the reset completes in that step", async () => {
  const receipts = setup(600, () => holdWritersForIndexBuild(true), true);
  const held = { queued: internals.heldMessages.length, owed: owed(), state: rowState(), blocked: readerBlocked() };
  holdWritersForIndexBuild(false);
  for (let i = 0; i < 20; i++) await Promise.resolve(); // the release resolves the writer gate; the controller drains its queue on that promise
  expect({ held, released: { queued: internals.heldMessages.length, owed: owed(), state: rowState(), blocked: readerBlocked() } })
    .toEqual({ held: { queued: 1, owed: 0, state: "requested", blocked: true }, released: { queued: 0, owed: receipts, state: "complete", blocked: false } });
}, 120_000);

it("W7 NO CLOSING TRANSACTION UNDER A WRITER HOLD AT THE HELPER'S MESSAGE: an index build's hold is in force when the helper says resetDone = R; nothing is written until its release, then the tick completes the reset", () => {
  const receipts = setup(600, () => holdWritersForIndexBuild(true));
  const held = { owed: owed(), state: rowState(), blocked: readerBlocked() };
  holdWritersForIndexBuild(false);
  timerTick(RESET_PAGE_GAP_MS);
  expect({ held, released: { owed: owed(), state: rowState(), blocked: readerBlocked() } })
    .toEqual({ held: { owed: 0, state: "requested", blocked: true }, released: { owed: receipts, state: "complete", blocked: false } });
}, 120_000);

// MAIN (seat r6; ASTRA on 760073d634, PROCFIX P1): settleOverrun has two more callers, the owner-save flush (sendOwnerSaves) and the helper's
// `index-stop` message. One row each, through its own entry point, on a STARTED controller (its own timers run on the fake clock; `ticks`
// counts the timer ticks, so the closing step is the caller's, not a tick's). Both rows begin alike on the fixed and the pre-fix code: the
// helper's `initialised` (emitted on the child) meets a busy database, so R is kept with nothing written; then an index build's writer
// hold begins and the retry gap passes under it.
async function resetSeenThenBuildHold() {
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let receipts = -1;
  try { receipts = setup(600, () => { controller.start(); holder.exec("BEGIN IMMEDIATE"); }, true); holder.exec("COMMIT"); }
  finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  const first = { owed: owed(), state: rowState() };
  holdWritersForIndexBuild(true);
  vi.advanceTimersByTime(RESET_PAGE_GAP_MS); spendMinute();
  return { receipts, first, child: h.children.at(-1) as FakeChild };
}
const settled = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }; // the release resolves the writer gate; the controller resumes on that promise

it("W-OWNERSAVE THE OWNER-SAVE FLUSH (notifyOwnerSave -> indexOwnerSave -> sendOwnerSaves -> settleOverrun): an owner's save arrives while R waits behind an index build's hold; nothing is written under the hold, and at its release the flush itself completes the reset in one step (row complete, every receipt owed, reader open, no tick) and sends the save to the helper", async () => {
  const s = await resetSeenThenBuildHold();
  const save = database().prepare("SELECT record_id id,record_version version FROM memory_projection_receipts ORDER BY rowid LIMIT 1").get()!;
  const sent = () => s.child.sent.filter(m => m.type === "index" && (m.records as Array<{ id: string }>).some(r => r.id === String(save.id))).length;
  notifyOwnerSave(String(save.id), Number(save.version));
  await new Promise<void>(resolve => setImmediate(resolve)); // the flush is a step on the next turn of the loop (later: a real setImmediate, queued before this one)
  const held = { owed: owed(), state: rowState(), blocked: readerBlocked(), sent: sent() };
  const ticks = controller.wakeCount;
  holdWritersForIndexBuild(false);
  await settled();
  expect({ first: s.first, held, released: { owed: owed(), state: rowState(), blocked: readerBlocked(), sent: sent(), ticks: controller.wakeCount - ticks } })
    .toEqual({ first: { owed: 0, state: "requested" }, held: { owed: 0, state: "requested", blocked: true, sent: 0 }, released: { owed: s.receipts, state: "complete", blocked: false, sent: 1, ticks: 0 } });
}, 120_000);

it("W-INDEXSTOP THE HELPER'S index-stop MESSAGE (child \"message\" listener -> receiveWorkerMessage -> hold queue -> settleOverrun): it is queued under the build's hold with nothing written; dispatched at the release while an owner turn is held it still writes nothing; the next index-stop after the turn completes the reset in one step (row complete, every receipt owed, reader open, no tick)", async () => {
  const s = await resetSeenThenBuildHold();
  const stop = { type: "index-stop", stop: { fileId: "f1", seq: 0, kind: "stop" } }; // the stop the row already names: noteIndexStop changes nothing for it
  s.child.emit("message", stop);
  const held = { queued: internals.heldMessages.length, owed: owed(), state: rowState(), blocked: readerBlocked() };
  const ticks = controller.wakeCount;
  const releaseTurn = controller.holdForTurn();
  holdWritersForIndexBuild(false);
  await settled();
  const underTurn = { queued: internals.heldMessages.length, owed: owed(), state: rowState(), blocked: readerBlocked() };
  releaseTurn();
  s.child.emit("message", stop);
  expect({ first: s.first, held, underTurn, released: { owed: owed(), state: rowState(), blocked: readerBlocked(), ticks: controller.wakeCount - ticks } })
    .toEqual({ first: { owed: 0, state: "requested" }, held: { queued: 1, owed: 0, state: "requested", blocked: true }, underTurn: { queued: 0, owed: 0, state: "requested", blocked: true }, released: { owed: s.receipts, state: "complete", blocked: false, ticks: 0 } });
}, 120_000);

// ---- q1025-realreset r5 (DESIGN q1025-realreset rev1 (d), MAIN-RULING 2026-12-08T11:44:44Z; owners: witnesses = q1025-realreset, rulings =
// laptop MAIN). Counted unit: transactions that change receipts per reset (one) and the reset row after ONE settle. D-rows below are the
// design's W-numbers; every row enters through the helper's `initialised` message or the controller's timer tick.
/** A store of `n` captured records, every receipt indexed, a 'requested' reset R carried by a started helper; the minute spent; R reported. */
function setupN(n: number, beforeMessage: () => void = () => {}, spend = true) {
  const R = requestReset();
  const child = startHelper();
  for (let i = 0; i < n; i++) pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const receipts = Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts").get()!.n);
  expect({ blocked: readerBlocked(), owed: owed(), receipts: receipts >= n, state: rowState() }).toEqual({ blocked: true, owed: 0, receipts: true, state: "requested" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  if (spend) spendMinute();
  beforeMessage();
  internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: R, walOverStop: null });
  return { R, child, receipts };
}
/** The closing write fails before its commit (a crash inside it): a TEMP trigger on the server's own connection aborts the 'complete' write. */
const failCompleteWrite = () => database().exec("CREATE TEMP TRIGGER rr5_crash BEFORE UPDATE ON main.index_overrun WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'rr5 crash before commit'); END");
const dropFailCompleteWrite = () => database().exec("DROP TRIGGER IF EXISTS temp.rr5_crash");
const ranges = () => journal().receipts ?? 0;
const status = () => database().prepare("SELECT lexical_status s,count(*) n FROM memory_projection_receipts GROUP BY 1").all().reduce<Record<string, number>>((all, row) => ({ ...all, [String(row.s)]: Number(row.n) }), {});

it.each([10, 1000])("D-W1/W2 N=%i ONE SETTLE: the helper's resetDone = R turns the row complete with every receipt owed, one journal range row per 256", n => {
  let before = 0;
  const { receipts } = setupN(n, () => { before = ranges(); });
  expect({ state: rowState(), owed: owed(), ranges: ranges() - before, blocked: readerBlocked() })
    .toEqual({ state: "complete", owed: receipts, ranges: Math.ceil(receipts / RECALL_CHANGE_SET), blocked: false });
}, 180_000);

it("D-W1 N=10 ONE TRANSACTION: the closing write fails before its commit, and NO receipt was owed (the receipts and the 'complete' write commit together); the retry at the gap completes it", () => {
  const { receipts } = setupN(10, failCompleteWrite);
  const failed = { state: rowState(), owed: owed() };
  dropFailCompleteWrite();
  timerTick(RESET_PAGE_GAP_MS);
  expect({ failed, retried: { state: rowState(), owed: owed() } }).toEqual({ failed: { state: "requested", owed: 0 }, retried: { state: "complete", owed: receipts } });
}, 180_000);

it("D-W3 RESTART: the server dies inside the closing transaction (N=1000); nothing was kept, and after a restart the new helper's report closes the reset in one settle", async () => {
  const { receipts } = setupN(1000, failCompleteWrite, false); // the minute is left unspent: the restarted helper's start asks the same ledger
  const died = { state: rowState(), owed: owed() };
  vi.useRealTimers();
  await controller.stop().catch(() => {});
  closeDatabase(); // the TEMP trigger dies with the connection, as a crash would end it
  // a new process starts on a new I/O minute (the ledger is this test process's own, and phase 1 spent it): the clock rolls one minute
  // first, and the new controller is built on that clock
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  vi.advanceTimersByTime(61_000);
  controller = new MemoryWorkerController({ startHoldMs: 0, manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } as never, modelDirectory: "/unused/model" });
  internals = controller as unknown as Internals;
  const R = Number(database().prepare("SELECT reset_id FROM index_overrun WHERE id=1").get()!.reset_id);
  const children = h.children.length;
  const child = startHelper();
  expect({ forked: h.children.length - children, carried: internals.startReset?.resetId }).toEqual({ forked: 1, carried: R });
  spendMinute();
  internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: R, walOverStop: null });
  expect({ died, restarted: { state: rowState(), owed: owed(), blocked: readerBlocked() } })
    .toEqual({ died: { state: "requested", owed: 0 }, restarted: { state: "complete", owed: receipts, blocked: false } });
}, 180_000);

it("D-W4 UPGRADE-SHAPED STORE: a days-old requested row (resets 3, kind delete) over receipts half owed by old pages, delete-pending, deleted and an archived record: one settle completes it and leaves the deletes alone", () => {
  let before: Record<string, number> = {}, archived = "";
  const { receipts } = setupN(1000, () => {
    database().prepare("UPDATE index_overrun SET resets=3, kind='delete' WHERE id=1").run();
    const ids = database().prepare("SELECT rowid r, record_id id FROM memory_projection_receipts ORDER BY rowid").all();
    const set = (s: string, from: number, to: number) => database().prepare("UPDATE memory_projection_receipts SET lexical_status=? WHERE rowid IN (SELECT rowid FROM memory_projection_receipts ORDER BY rowid LIMIT ? OFFSET ?)").run(s, to - from, from);
    set("pending", 0, 300); set("delete-pending", 300, 310); set("deleted", 310, 320);
    archived = String(ids[400]!.id);
    database().prepare("UPDATE memory_records SET state='archived' WHERE id=?").run(archived);
    before = status();
  });
  const archivedStatus = String(database().prepare("SELECT lexical_status s FROM memory_projection_receipts WHERE record_id=?").get(archived)!.s);
  expect({ before: { pending: before.pending, dp: before["delete-pending"], del: before.deleted }, state: rowState(), after: status(), archivedStatus })
    .toEqual({ before: { pending: 300, dp: 10, del: 10 }, state: "complete", after: { pending: receipts - 21, "pending-archive": 1, "delete-pending": 10, deleted: 10 }, archivedStatus: "pending-archive" });
}, 180_000);

it("D-W7 WARM HIT: R reported again after 'complete' answers none and writes nothing (data_version by PRAGMA on an observer connection)", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { R, child } = setupN(1000);
  expect(rowState()).toBe("complete");
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const observer = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const dv = () => Number((observer.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
    const v0 = dv();
    internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: R, walOverStop: null });
    timerTick(RESET_PAGE_GAP_MS);
    expect({ state: rowState(), owed: owed(), changed: dv() !== v0 }).toEqual({ state: "complete", owed: 0, changed: false });
  } finally { observer.close(); }
}, 180_000);

it.each(["none", "other", "waiting"] as const)("D-W8 MISS (%s): a report that does not match a 'requested' row of the same reset writes nothing", async kind => {
  const { DatabaseSync } = await import("node:sqlite");
  const R = requestReset();
  const child = startHelper();
  for (let i = 0; i < 10; i++) pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed'").run();
  if (kind === "none") database().prepare("DELETE FROM index_overrun").run();
  if (kind === "waiting") database().prepare("UPDATE index_overrun SET state='waiting', due_at=? WHERE id=1").run(Date.now() + 86_400_000); // not due yet
  if (kind === "other") database().prepare("UPDATE index_overrun SET reset_id=reset_id+1 WHERE id=1").run(); // a newer reset than the one this helper carried
  const reported = R;
  const observer = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const dv = () => Number((observer.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
    const v0 = dv(), rowBefore = JSON.stringify(database().prepare("SELECT * FROM index_overrun").all());
    internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: reported, walOverStop: null });
    expect({ owed: owed(), row: JSON.stringify(database().prepare("SELECT * FROM index_overrun").all()), changed: dv() !== v0 }).toEqual({ owed: 0, row: rowBefore, changed: false });
  } finally { observer.close(); }
}, 180_000);

it("D-W9 FOREIGN COMMIT: capture adds a receipt between the report (database busy) and the retry; the retry owes all of them, the new one too", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let receipts = -1;
  try { receipts = setupN(1000, () => holder.exec("BEGIN IMMEDIATE")).receipts; holder.exec("COMMIT"); }
  finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  const during = rowState();
  pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const total = Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts").get()!.n);
  timerTick(RESET_PAGE_GAP_MS);
  expect({ during, grew: total > receipts, state: rowState(), owed: owed() }).toEqual({ during: "requested", grew: true, state: "complete", owed: total });
}, 180_000);

it("D-W10 EDIT: a record is archived between the report (database busy) and the retry; its receipt is owed as pending-archive, the rest pending", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let receipts = -1;
  try { receipts = setupN(1000, () => holder.exec("BEGIN IMMEDIATE")).receipts; holder.exec("COMMIT"); }
  finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  const archived = String(database().prepare("SELECT record_id id FROM memory_projection_receipts ORDER BY rowid LIMIT 1 OFFSET 500").get()!.id);
  database().prepare("UPDATE memory_records SET state='archived' WHERE id=?").run(archived);
  timerTick(RESET_PAGE_GAP_MS);
  expect({ state: rowState(), after: status() }).toEqual({ state: "complete", after: { pending: receipts - 1, "pending-archive": 1 } });
}, 180_000);
