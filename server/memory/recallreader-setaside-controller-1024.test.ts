// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 q1024-recallreader, the controller's side (worker-controller.ts): which starts shut the main process's index reader at the fork,
// and how a helper's ask to set the index aside is answered. The helper is a fake child (the fork is replaced); every message enters the
// way a real one does, through the child's "message" event. The real helper and the turn's recall are in recallreader-plain-start-1024.test.ts.
// - a plain start (reset not requested, no stop marker, a regular index file) leaves the reader open;
// - a start that replaces the file without asking shuts it at the fork, as every start did: reset requested, stop marker, no index file,
//   an index path that is not a regular file;
// - index-setaside-request: granted only after the reader drain answered "drained" and only to the helper that is still the helper; the
//   reader then stays shut until that helper's `initialised` or exit; "stuck" is refused, logged, and the reader opens again;
// - a reset that became 'requested' between a plain fork and `ready`: init carries R only after the readers are drained.
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, holdWritersForIndexBuild } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { closeSealed, openTestIndex } from "./testing/open-index.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { closeMemoryIndexReader, memoryIndexReaderState, ownerIndexHandle, unblockMemoryIndexReader } from "./index-reader.ts";
import { indexResetDue, MemoryWorkerController, noteIndexStop } from "./worker-controller.ts";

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
// the real drain, counted; a test may answer it by hand (a scan that does not end cannot be made from here)
vi.mock("./index-reader.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./index-reader.ts")>();
  return { ...real, drainMemoryIndexReaders: (cap: number) => { h.drains++; return h.drain ? (real.blockMemoryIndexReader(), h.drain(cap)) : real.drainMemoryIndexReaders(cap); }, memoryIndexScansActive: () => h.scans || real.memoryIndexScansActive() };
});
vi.mock("./worker-log.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./worker-log.ts")>();
  return { ...real, logSwallowed: (...args: Parameters<typeof real.logSwallowed>) => { h.logs.push(String(args[1] instanceof Error ? args[1].message : args[1])); return real.logSwallowed(...args); } };
});

type Internals = { child: FakeChild | null; ready: boolean; spawn(): void };
const THREAD = "7f00a32e-17a4-426b-bdc6-910220ba66c9";
const roster = { bots: [{ id: "bot", threadId: THREAD }], groups: [] };
const INDEX = () => join(DATA_DIR, "memory-index.db");
const MARKER = () => `${INDEX()}-walstop`;
let controller: MemoryWorkerController, internals: Internals;
beforeEach(() => {
  unblockMemoryIndexReader(); closeMemoryIndexReader();
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("active");
  h.children.length = 0; h.drain = null; h.drains = 0; h.scans = 0; h.logs.length = 0;
  controller = new MemoryWorkerController({ startHoldMs: 0, manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } as never, modelDirectory: "/unused/model" });
  internals = controller as unknown as Internals;
});
afterEach(async () => { await controller.stop().catch(() => {}); vi.useRealTimers(); unblockMemoryIndexReader(); closeMemoryIndexReader(); closeDatabase(); });

/** A healthy index file, closed the way a helper's exit leaves it. */
async function indexFile() { await closeSealed(await openTestIndex(INDEX())); }
/** An open reset episode made 'requested' (what a durable stop leads to). */
function requestReset(): number {
  noteIndexStop({ fileId: "f1", seq: 0, kind: "stop" } as never);
  return indexResetDue()!.resetId;
}
const readerShut = () => { ownerIndexHandle(); return memoryIndexReaderState() === "blocked"; };
const readerOpen = () => ownerIndexHandle() !== null && memoryIndexReaderState() === "ready";
/** The start an owner's typing makes (index.ts warmForIntent -> warm -> spawn). */
function typingStart(): FakeChild {
  controller.start(); controller.warmForIntent();
  expect(h.children).toHaveLength(1);
  return h.children[0] as FakeChild;
}
const acks = (child: FakeChild) => child.sent.filter(m => m.type === "index-setaside-ack").map(m => [m.requestId, m.granted]);
const turn = () => new Promise(resolve => setImmediate(resolve));

it("a plain start leaves the main process's index reader open from the fork to ready", async () => {
  await indexFile();
  expect(readerOpen()).toBe(true);
  const child = typingStart();
  expect(readerOpen()).toBe(true);
  child.emit("message", { type: "ready" });
  expect(child.sent.find(m => m.type === "init")).toMatchObject({ type: "init" });
  expect(child.sent.find(m => m.type === "init")).not.toHaveProperty("reset");
  expect(readerOpen()).toBe(true);
  child.emit("message", { type: "initialised", walOverStop: null });
  expect(internals.ready).toBe(true);
  expect(readerOpen()).toBe(true);
});

it.each([
  { held: "a reset is requested", arrange: async () => { await indexFile(); requestReset(); } },
  { held: "the stop marker is there", arrange: async () => { await indexFile(); writeFileSync(MARKER(), "{}"); } },
  { held: "there is no index file", arrange: async () => {} },
  { held: "the index path is a link", arrange: async () => { await indexFile(); renameSync(INDEX(), `${INDEX()}.real`); symlinkSync(`${INDEX()}.real`, INDEX()); } },
  { held: "the index file is not a database yet (empty)", arrange: async () => { writeFileSync(INDEX(), ""); } },
  { held: "the index file has no WAL header (a page of something else)", arrange: async () => { writeFileSync(INDEX(), Buffer.alloc(4096, 1)); } },
])("guard: a start that replaces the file set without asking still shuts the reader at the fork: $held", async ({ arrange }) => {
  await arrange();
  typingStart();
  expect(readerShut()).toBe(true);
});

it("index-setaside-request: granted only once the readers drained; the reader then stays shut until that helper is ready", async () => {
  await indexFile();
  const child = typingStart();
  child.emit("message", { type: "ready" });
  let answer: ((verdict: "drained" | "stuck") => void) | null = null;
  h.drain = () => new Promise(resolve => { answer = resolve; });
  child.emit("message", { type: "index-setaside-request", requestId: 7 });
  expect(h.drains).toBe(1);
  // the drain shut the reader at once; nothing is granted while a scan may still hold the file
  expect(readerShut()).toBe(true);
  await turn();
  expect(acks(child)).toEqual([]);
  answer!("drained");
  await turn();
  expect(acks(child)).toEqual([[7, true]]);
  expect(readerShut()).toBe(true);
  // the helper renamed, made a new file and says so: only now the reader opens again (there is no file in this fixture's rename, so "open" is "not shut")
  child.emit("message", { type: "initialised", reset: true, walOverStop: null });
  expect(internals.ready).toBe(true);
  expect(readerShut()).toBe(false);
});

function indexedReceipt() {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES('kept',1,?,'fact','fixture','owner-statement','active',0,0,NULL,NULL,0)").run(ensureScope("bot", "bot"));
  db.exec("INSERT INTO memory_projection_receipts VALUES('kept',1,0,'indexed','indexed',NULL)");
  return db;
}

it("W-MISSING-HOLD waits for the writer before marking replay and allowing creation", async () => {
  const db = indexedReceipt();
  const marked = () => !!db.prepare("SELECT 1 FROM transcript_index_state WHERE name='memory:rebuild-receipts'").get();
  const child = typingStart();
  holdWritersForIndexBuild(true);
  try {
    child.emit("message", { type: "ready" });
    await turn();
    expect(marked()).toBe(false);
    expect(child.sent.some(m => m.type === "init")).toBe(false);
  } finally { holdWritersForIndexBuild(false); }
  await turn();
  expect(marked()).toBe(true);
  expect(child.sent.filter(m => m.type === "init")).toHaveLength(1);
});

it.each(["grant", "refuse", "exit"])("W-SETASIDE-HOLD a writer hold starting during drain gates the replay marker and reply (%s)", async outcome => {
  await indexFile();
  const db = indexedReceipt();
  let attempts = 0;
  db.function("observe_marker", () => { attempts++; return outcome === "refuse" ? 1 : 0; });
  db.exec(`CREATE TEMP TRIGGER observe_marker BEFORE INSERT ON transcript_index_state
    WHEN NEW.name='memory:rebuild-receipts' BEGIN SELECT CASE WHEN observe_marker() THEN RAISE(ABORT,'marker refused') END; END`);
  const child = typingStart();
  child.emit("message", { type: "ready" });
  child.emit("message", { type: "index-setaside-request", requestId: 5 });
  expect(h.drains).toBe(1);
  holdWritersForIndexBuild(true);
  try {
    await turn();
    expect(attempts).toBe(0);
    expect(acks(child)).toEqual([]);
    expect(readerShut()).toBe(true);
    if (outcome === "exit") { child.connected = false; child.emit("exit", 1, null); }
  } finally { holdWritersForIndexBuild(false); }
  await turn();
  expect(attempts).toBe(outcome === "exit" ? 0 : 1);
  expect(acks(child)).toEqual(outcome === "exit" ? [] : [[5, outcome === "grant"]]);
  expect(readerShut()).toBe(outcome === "grant");
});

it("index-setaside-request: a drain that is stuck grants nothing, says so, and the reader opens again (the helper exits with nothing renamed)", async () => {
  await indexFile();
  const child = typingStart();
  child.emit("message", { type: "ready" });
  h.drain = () => Promise.resolve("stuck");
  child.emit("message", { type: "index-setaside-request", requestId: 3 });
  await turn();
  expect(acks(child)).toEqual([[3, false]]);
  expect(h.logs).toContain("MEMORY_INDEX_READER_STUCK");
  expect(readerOpen()).toBe(true);
});

it("guard: index-setaside-request: a drain that outlives its helper grants nothing to anyone, and that helper's exit opened the reader", async () => {
  await indexFile();
  const child = typingStart();
  child.emit("message", { type: "ready" });
  let answer: ((verdict: "drained" | "stuck") => void) | null = null;
  h.drain = () => new Promise(resolve => { answer = resolve; });
  child.emit("message", { type: "index-setaside-request", requestId: 1 });
  expect(readerShut()).toBe(true);
  child.connected = false; child.emit("exit", 1, null);
  expect(internals.child).toBeNull();
  expect(readerOpen()).toBe(true);
  (answer as ((verdict: "drained" | "stuck") => void) | null)?.("drained");
  await turn();
  expect(acks(child)).toEqual([]);
  expect(readerOpen()).toBe(true);
});

it("index-setaside-request from a helper that is already ready is refused without a drain", async () => {
  await indexFile();
  const child = typingStart();
  child.emit("message", { type: "ready" });
  child.emit("message", { type: "initialised", walOverStop: null });
  child.emit("message", { type: "index-setaside-request", requestId: 9 });
  await turn();
  expect(h.drains).toBe(0);
  expect(acks(child)).toEqual([[9, false]]);
  expect(readerOpen()).toBe(true);
});

it("a reset requested between a plain fork and ready: init carries R only after the readers drained; a stuck drain is a failed start with no init", async () => {
  await indexFile();
  const child = typingStart();
  const R = requestReset();
  h.scans = 1; // a scan of this process is still running on the file
  let answer: ((verdict: "drained" | "stuck") => void) | null = null;
  h.drain = () => new Promise(resolve => { answer = resolve; });
  child.emit("message", { type: "ready" });
  expect(readerShut()).toBe(true);
  expect(h.drains).toBe(1);
  expect(child.sent.filter(m => m.type === "init")).toEqual([]);
  h.scans = 0; answer!("drained");
  await turn();
  expect(child.sent.find(m => m.type === "init")?.reset).toMatchObject({ resetId: R });
  expect(readerShut()).toBe(true);
  // the same, stuck: no init, the start fails (the helper is ended), the reader stays shut for the requested reset
  child.connected = false; child.emit("exit", 1, null);
  (controller as unknown as { respawnAt: number; nextWarmAt: number }).respawnAt = 0; (controller as unknown as { nextWarmAt: number }).nextWarmAt = 0;
  internals.spawn();
  const next = h.children.at(-1) as FakeChild;
  expect(next).not.toBe(child);
  h.scans = 1; h.drain = () => Promise.resolve("stuck");
  next.emit("message", { type: "ready" });
  await turn();
  expect(next.sent.filter(m => m.type === "init")).toEqual([]);
  expect(h.logs).toContain("MEMORY_INDEX_READER_STUCK");
  expect(next.killed.length).toBeGreaterThan(0);
  expect(readerShut()).toBe(true);
  expect(existsSync(INDEX())).toBe(true);
});

it("guard: a reset that becomes requested during a plain start: the reader is shut when that helper says it is ready (it stays shut while the row is requested, as before)", async () => {
  await indexFile();
  const child = typingStart();
  child.emit("message", { type: "ready" });
  expect(child.sent.find(m => m.type === "init")).not.toHaveProperty("reset");
  requestReset();
  child.emit("message", { type: "initialised", walOverStop: null });
  expect(internals.ready).toBe(true);
  expect(readerShut()).toBe(true);
});
