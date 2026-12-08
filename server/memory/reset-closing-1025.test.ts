// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memblocked (MAIN-RULING :18788 (1); owners: fix + witnesses = q1025-memblocked, rulings = laptop MAIN). Sean's index reset of 12-05
// stayed 'requested' for days (11072 BG_DEFERRED in 30 min) and the shared index reader stayed shut, so every recall was index=blocked.
// A finished reset's receipt pages are closing work: never refused by the background minute, one full page a step at RESET_PAGE_GAP_MS,
// the reader opens when the last one lands. Entry: the helper's `initialised` message (dispatchWorkerMessage, worker-controller.ts) and the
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
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryIndexReaderState, ownerIndexHandle, unblockMemoryIndexReader } from "./index-reader.ts";
import { RECALL_CHANGE_SET } from "./recall-view-schema.ts";
import {
  indexResetDue, indexResetPending, MemoryWorkerController, noteIndexStop, resetCompletionIo,
} from "./worker-controller.ts";

type FakeChild = import("node:events").EventEmitter & { sent: Array<Record<string, unknown>>; killed: string[]; connected: boolean; stderr: null; send(m: Record<string, unknown>): boolean; kill(signal?: string): boolean };
const h = vi.hoisted(() => ({ afterDonePage: null as null | (() => void), children: [] as unknown[], drain: null as null | ((cap: number) => Promise<"drained" | "stuck">), drains: 0, scans: 0, logs: [] as string[] }));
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
// W4 only: the moment a closing page that ended the walk has COMMITTED, a competing writer takes the lock, so the next transaction is the
// 'complete' write (worker-controller.ts completeIndexReset). The real transaction (and its lock wait) runs unchanged.
vi.mock("../database.ts", async importOriginal => {
  const real = await importOriginal<typeof import("../database.ts")>();
  const transaction: typeof real.transaction = (operation, options) => {
    const result = real.transaction(operation, options);
    const page = result as { done?: unknown; after?: unknown } | null;
    if (h.afterDonePage && page && typeof page === "object" && page.done === true && "after" in page) { const hook = h.afterDonePage; h.afterDonePage = null; hook(); }
    return result;
  };
  return { ...real, transaction };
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
};
const THREAD = "7f00a32e-17a4-426b-bdc6-910220ba66c9";
const roster = { bots: [{ id: "bot", threadId: THREAD }], groups: [] };
const MARKER = () => join(DATA_DIR, "memory-index.db-walstop");
let controller: MemoryWorkerController, internals: Internals;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("capture");
  h.children.length = 0; h.afterDonePage = null; h.drain = null; h.drains = 0; h.scans = 0; h.logs.length = 0;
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
/** The ruled closing pace (worker-controller.ts RESET_PAGE_GAP_MS); a literal so the identical file runs on the pre-fix sha. */
const RESET_PAGE_GAP_MS = 4_000;
const owed = () => Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE lexical_status IN ('pending','pending-archive')").get()!.n);
const rowState = () => String(database().prepare("SELECT state FROM index_overrun WHERE id=1").get()!.state);
/** One firing of the controller's own timer (schedule: withSource("memory-worker", tick)), after `ms` of fake time. */
function timerTick(ms: number) { vi.advanceTimersByTime(ms); spendMinute(); ioBudget.withSource("memory-worker", () => internals.tick(false)); }
function setup(n: number) {
  const R = requestReset();
  const child = startHelper();
  for (let i = 0; i < n; i++) pendingRecord();
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  const receipts = Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts").get()!.n);
  expect({ blocked: readerBlocked(), owed: owed(), receipts: receipts > 2 * RECALL_CHANGE_SET }).toEqual({ blocked: true, owed: 0, receipts: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  spendMinute();
  internals.dispatchWorkerMessage(child, { type: "initialised", resetDone: R, walOverStop: null });
  return receipts;
}

it("W1 RESET-DONE ON A SPENT MINUTE: the helper's resetDone = R completes the reset at the closing pace (row complete, every receipt owed, reader open, no BG_DEFERRED)", () => {
  const receipts = setup(600);
  const pages = Math.ceil(receipts / RECALL_CHANGE_SET);
  for (let i = 0; i < pages + 2 && rowState() === "requested"; i++) timerTick(RESET_PAGE_GAP_MS);
  expect({ state: rowState(), pending: indexResetPending(), owed: owed(), blocked: readerBlocked(), marker: existsSync(MARKER()), deferred: h.logs.filter(l => /BG_DEFERRED/.test(l)).length })
    .toEqual({ state: "complete", pending: false, owed: receipts, blocked: false, marker: false, deferred: 0 });
}, 120_000);

it("W2 CLOSING PACE: one full page of receipts at the helper's message on a spent minute, no second page before RESET_PAGE_GAP_MS, the next one at it", () => {
  setup(600);
  const first = owed();
  for (let i = 0; i < 5; i++) timerTick(Math.floor(RESET_PAGE_GAP_MS / 8));
  const early = owed();
  timerTick(RESET_PAGE_GAP_MS);
  expect({ first, early, next: owed() }).toEqual({ first: RECALL_CHANGE_SET, early: RECALL_CHANGE_SET, next: 2 * RECALL_CHANGE_SET });
}, 120_000);

it("W3 CLOSING PAGE KEEPS THE 50 ms LOCK WAIT (ASTRA :18824, MAIN :18827): a competing writer holds messages.db, the page gives up fast and the next one runs at the pace", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  setup(600);
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let waitedMs = Infinity, during = -1;
  try {
    vi.advanceTimersByTime(RESET_PAGE_GAP_MS); spendMinute();
    holder.exec("BEGIN IMMEDIATE");
    const started = process.hrtime.bigint();
    ioBudget.withSource("memory-worker", () => internals.tick(false));
    waitedMs = Number(process.hrtime.bigint() - started) / 1e6;
    holder.exec("COMMIT");
    during = owed();
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  timerTick(RESET_PAGE_GAP_MS);
  expect({ fast: waitedMs < 500, during, state: rowState(), next: owed() })
    .toEqual({ fast: true, during: RECALL_CHANGE_SET, state: "requested", next: 2 * RECALL_CHANGE_SET });
}, 120_000);

it("W4 THE 'COMPLETE' WRITE KEEPS THE 50 ms LOCK WAIT (ASTRA precheck on 05304a3700): a writer takes the lock right after the last page, the complete write gives up fast and the reset completes at the pace", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const receipts = setup(600);
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  let locked = false, slowestMs = 0, stateWhileLocked = "";
  try {
    h.afterDonePage = () => { holder.exec("BEGIN IMMEDIATE"); locked = true; };
    for (let i = 0; i < 10 && !locked; i++) {
      vi.advanceTimersByTime(RESET_PAGE_GAP_MS); spendMinute();
      const started = process.hrtime.bigint();
      ioBudget.withSource("memory-worker", () => internals.tick(false));
      slowestMs = Math.max(slowestMs, Number(process.hrtime.bigint() - started) / 1e6);
    }
    stateWhileLocked = rowState();
  } finally { if (holder.isTransaction) holder.exec("ROLLBACK"); holder.close(); }
  const pages = Math.ceil(receipts / RECALL_CHANGE_SET);
  for (let i = 0; i < pages + 2 && rowState() === "requested"; i++) timerTick(RESET_PAGE_GAP_MS);
  expect({ locked, fast: slowestMs < 500, stateWhileLocked, state: rowState(), owed: owed(), blocked: readerBlocked() })
    .toEqual({ locked: true, fast: true, stateWhileLocked: "requested", state: "complete", owed: receipts, blocked: false });
}, 120_000);

it("W5 NO CLOSING PAGE UNDER A WRITER HOLD (ASTRA precheck pass 2 on 6b93084fe6, worker-controller.ts:1425): an index build's hold begins after the first page; no page is written while it is in force, the walk goes on after its release", () => {
  setup(600);
  const first = owed();
  holdWritersForIndexBuild(true);
  for (let i = 0; i < 3; i++) timerTick(RESET_PAGE_GAP_MS);
  const held = owed();
  holdWritersForIndexBuild(false);
  timerTick(RESET_PAGE_GAP_MS);
  expect({ first, held, released: owed() }).toEqual({ first: RECALL_CHANGE_SET, held: RECALL_CHANGE_SET, released: 2 * RECALL_CHANGE_SET });
}, 120_000);
