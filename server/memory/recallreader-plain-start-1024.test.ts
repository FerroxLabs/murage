// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 q1024-recallreader (QUESTION q1024-recallhydra FABLE-DESIGN). The memory helper's start shut this process's index reader at the
// fork and kept it shut until the helper said it was ready (worker-controller.ts spawn -> blockMemoryIndexReader). On the owner's store a
// start takes seconds, and every turn recall inside one found no word index (index=blocked) and came back empty at a limit.
// Invariant: a helper start alone never takes the word read away from a turn. A plain start (no reset requested, no stop marker, the
// index file there) leaves the reader open; only a helper that must move the file set aside asks this process to close its handles first.
// Every row goes through the turn's recall (buildMemoryBundle with recallBudget(), what dispatch calls) with the product's own helper
// controller, a really forked helper and a real index file.
import { closeSealed, openTestIndex, put } from "./testing/open-index.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import type { IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader, lexicalPage, lexicalPageSliced, memoryIndexReaderState, memoryIndexScansActive, ownerIndexHandle, readerTestHooks, resetScanAdmission, unblockMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache } from "./search.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { captureSource } from "./capture.ts";
import { indexResetDue, MemoryWorkerController, noteIndexStop } from "./worker-controller.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "quiet quay boats";
const TEXT = "quiet quay notes about the boats";
/** Far larger than the newest-first window the fallback scan reads (the owner's store holds about 210k records). */
const STORE = 30_000;
type Helper = { send(message: Record<string, unknown>, ...rest: unknown[]): boolean; once(event: "exit", listener: (code: number | null) => void): unknown; kill(signal: NodeJS.Signals): boolean };
type Internals = { child: Helper | null; ready: boolean };
const controllers: MemoryWorkerController[] = [];
const openConnection = readerTestHooks.openIndexConnection;
beforeEach(() => {
  unblockMemoryIndexReader(); closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
});
afterEach(async () => { readerTestHooks.openIndexConnection = openConnection; for (const c of controllers.splice(0)) await c.stop(); closeMemoryIndexReader(); resetScanAdmission(); });
function accessOf(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const entry = (id: string, scopeId: string, text: string): IndexedMemory => ({ id, version: 1, scopeId, text, deleted: false });
function addRecord(id: string, scope: string, text: string) {
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, scope, text);
  database().prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
}
/** Every id the built bundle carries. */
function carriedIds(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) { value.forEach(item => carriedIds(item, into)); return into; }
  if (!value || typeof value !== "object") return into;
  const id = (value as { id?: unknown }).id;
  if (typeof id === "string") into.add(id);
  Object.values(value).forEach(item => carriedIds(item, into));
  return into;
}
/** The store (one old record the question's words name, under `filler` newer ones) and its index file, closed the way a helper's exit leaves it. */
async function seed(filler: number): Promise<string> {
  const scope = ensureScope("bot", "a");
  addRecord("kept", scope, TEXT);
  const db = database();
  db.exec("BEGIN");
  for (let n = 0; n < filler; n++) addRecord(`old-${String(n).padStart(5, "0")}`, scope, `unrelated filler line number ${n}`);
  db.exec("COMMIT");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  await closeSealed(index);
  return scope;
}
async function until(what: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() >= end) return false; await new Promise(resolve => setTimeout(resolve, 5)); }
  return true;
}
const recall = (controller: MemoryWorkerController) => buildMemoryBundle(QUERY, accessOf(), controller, { allowance: recallBudget(), ownerTurn: true }) as Promise<Record<string, any>>;

/** How each row's helper start comes about; none is caused by the recall under test. */
const STARTS: Array<{ start: string; begin: (controller: MemoryWorkerController) => void }> = [
  // nobody asked: a capture is owed (a message of the owner's waits to be remembered), and the controller's own tick starts the helper
  // for it (tick -> spawnWithReset)
  { start: "background start (the tick, for an owed capture)", begin: controller => {
    storeAnchorMessage(database(), "thread-a", "owed-message", "the harbour gate code", "user");
    captureSource(database(), { id: "message:thread-a:owed", threadId: "thread-a", messageId: "owed-message", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: "the harbour gate code" });
    controller.start();
  } },
  // the owner starts typing (index.ts warmForIntent): the helper is started ahead of the turn, and a quick send finds it mid-start
  { start: "owner typing (warmForIntent)", begin: controller => { controller.start(); controller.warmForIntent(); } },
  // another turn's recall started it a moment ago (search -> spawnWithReset)
  { start: "another turn's recall (search)", begin: controller => { void recall(controller).catch(() => {}); } },
];
it.each(STARTS)("a turn's recall during a plain helper start still answers the word index's hit: $start", async ({ begin }) => {
  await seed(STORE);
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const internals = controller as unknown as Internals;
  begin(controller);
  // setup: a helper was forked by that cause and has not said it is ready (the recall below runs inside its start)
  expect(await until(() => internals.child !== null, 75_000)).toBe(true);
  expect(internals.ready).toBe(false);
  const built = await recall(controller);
  expect(carriedIds(built).has("kept")).toBe(true);
}, 180_000);

it("a plain start that finds a damaged index asks before it renames: the main process closes every handle first, keeps its reader shut until the helper is ready, then reads the new file", async () => {
  const scope = await seed(10);
  // damaged the way the open rule's geometry check refuses (an index_meta key it does not know): the reader still reads the file
  const raw = new DatabaseSync(INDEX_PATH()); raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); raw.close();
  const inoBefore = statSync(INDEX_PATH()).ino;
  // every connection this process's reader opens on the index, so the open ones can be counted
  const opened: DatabaseSync[] = [];
  readerTestHooks.openIndexConnection = (path, options) => { const db = openConnection(path, options); opened.push(db); return db; };
  const live = () => opened.filter(db => db.isOpen).length;
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
  expect(live()).toBeGreaterThan(0);
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const internals = controller as unknown as Internals;
  controller.start(); controller.warmForIntent();
  expect(internals.child).not.toBeNull();
  // (the plain start left the reader open: read here, asserted after the ask, which is this row's subject)
  const openAfterFork = ownerIndexHandle() !== null;
  const child = internals.child!, send = child.send.bind(child);
  const acks: Array<{ granted: unknown; live: number; shut: boolean }> = [];
  // from the grant until this helper says it is ready (the rename and the rebuild), read every 2 ms: never a page, never a handle
  const held = { reads: 0, open: 0 };
  child.send = (message, ...rest) => {
    if (message.type === "index-setaside-ack") {
      acks.push({ granted: message.granted, live: live(), shut: ownerIndexHandle() === null && memoryIndexReaderState() === "blocked" });
      const timer = setInterval(() => {
        if (internals.ready || internals.child !== child) { clearInterval(timer); return; }
        held.reads++;
        if (lexicalPage(QUERY, [scope], 10) !== null || memoryIndexReaderState() !== "blocked" || live() !== 0) held.open++;
      }, 2);
    }
    return send(message, ...rest);
  };
  expect(await until(() => internals.ready || internals.child !== child, 90_000)).toBe(true);
  // the helper asked once and was granted
  expect(acks.map(ack => ack.granted)).toEqual([true]);
  // ... only after this process held no handle on the set (Windows cannot rename a file another process holds open)
  expect(acks[0]!.live).toBe(0);
  // ... with the reader shut at the grant, and still shut afterwards while the helper renames and rebuilds
  expect(acks[0]!.shut).toBe(true);
  expect(held.reads).toBeGreaterThan(0);
  expect(held.open).toBe(0);
  expect(openAfterFork).toBe(true);
  // the helper became ready on a NEW file, and the reader is open again on it
  expect(internals.child === child && internals.ready).toBe(true);
  expect(statSync(INDEX_PATH()).ino).not.toBe(inoBefore);
  expect(await until(() => ownerIndexHandle() !== null, 10_000)).toBe(true);
  const fresh = new DatabaseSync(INDEX_PATH(), { readOnly: true });
  try { expect(fresh.prepare("SELECT 1 FROM index_meta WHERE key='zz-unknown-key'").get()).toBeUndefined(); } finally { fresh.close(); }
}, 150_000);

const replayOwed = () => !!database().prepare("SELECT 1 FROM transcript_index_state WHERE name='memory:rebuild-receipts'").get();

it("W-REPLAY-NOTES a crash after forgetting room notes leaves their index removal owed, with no replay", async () => {
  const scope = await seed(0);
  const notes = "room-notes";
  addRecord(notes, scope, TEXT);
  database().prepare("UPDATE memory_records SET kind='checkpoint',state='archived' WHERE id=?").run(notes);
  const index = await openTestIndex(INDEX_PATH());
  await put(index, [entry(notes, scope, TEXT)]);
  await closeSealed(index);
  const hits = () => lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id);
  expect(hits()).toContain(notes);
  closeMemoryIndexReader();
  // The replacement grant has already left durable replay debt when the owner forgets the notes.
  database().exec("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES('memory:rebuild-receipts',0,0,0)");
  closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);

  const testing = join(import.meta.dirname, "../testing");
  const cut = spawnSync(process.execPath, ["--import", pathToFileURL(join(testing, "forgetkill-1025-preload.mjs")).href, join(testing, "forgetkill-1025-child.ts"), "record", notes], {
    env: { ...process.env, MURAGE_DATA_DIR: DATA_DIR, FORGETKILL_1025_CHILD: "1", FORGETKILL_BOT: "a", FORGETKILL_THREAD: "thread-a", FORGETKILL_AT: "after:0" },
    encoding: "utf8", timeout: 120_000,
  });
  const output = `${cut.stdout}${cut.stderr}`;
  // Windows has no signals: a process that kills itself ends with exit code 1.
  expect(cut.signal ?? cut.status, output).toBe(process.platform === "win32" ? 1 : "SIGKILL");
  expect(output).toContain("FORGETKILL-POINT after:0");
  expect(database().prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(notes)?.n, "the Forget was committed before the crash").toBeGreaterThan(0);
  closeDatabase();
  expect(hits(), "the crash preceded index removal").toContain(notes);

  const db = database();
  let replays = 0;
  db.function("count_note_replay", () => ++replays);
  db.exec(`CREATE TEMP TRIGGER count_note_replays BEFORE UPDATE OF lexical_status ON memory_projection_receipts
    WHEN NEW.record_id='room-notes' AND NEW.lexical_status IN ('pending','pending-archive') BEGIN SELECT count_note_replay(); END`);
  const next = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(next);
  next.start(); next.warmForIntent();
  expect(await until(() => (next as unknown as Internals).ready && !replayOwed(), 90_000)).toBe(true);
  expect(replays, "a forgotten note must never be queued for replay").toBe(0);
  expect(await until(() => hits()?.join() === "kept", 10_000), "only the remaining record is searchable").toBe(true);
}, 230_000);

it("W-REPLAY-GRANT a crash after granting set-aside replays into the old index without duplicating rows", async () => {
  const scope = await seed(0);
  const before = statSync(INDEX_PATH()).ino;
  const keys = () => {
    const raw = new DatabaseSync(INDEX_PATH(), { readOnly: true });
    try { return raw.prepare("SELECT id,version FROM lexical ORDER BY id,version").all(); } finally { raw.close(); }
  };
  const original = keys();
  expect(original).toEqual([{ id: "kept", version: 1 }]);
  // An unrecognized metadata key makes the real helper request set-aside.
  const raw = new DatabaseSync(INDEX_PATH());
  try { raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); } finally { raw.close(); }
  const first = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(first);
  const state = first as unknown as Internals;
  first.start(); first.warmForIntent();
  const child = state.child!, send = child.send.bind(child);
  let owedAtGrant = false;
  child.send = (message, ...rest) => {
    if (message.type !== "index-setaside-ack" || message.granted !== true) return send(message, ...rest);
    owedAtGrant = replayOwed();
    return child.kill("SIGKILL");
  };
  expect(await until(() => state.child !== child, 90_000)).toBe(true);
  expect(owedAtGrant).toBe(true);
  expect(statSync(INDEX_PATH()).ino).toBe(before);
  await first.stop();
  closeMemoryIndexReader(); closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);

  // Allow the same file to open on restart, so replay can overlap the rows it already contains.
  const repaired = new DatabaseSync(INDEX_PATH());
  try { repaired.exec("DELETE FROM index_meta WHERE key='zz-unknown-key'"); } finally { repaired.close(); }
  expect(keys()).toEqual(original);
  const db = database();
  let replays = 0;
  db.function("count_grant_replay", () => ++replays);
  db.exec(`CREATE TEMP TRIGGER count_grant_replays BEFORE UPDATE OF lexical_status ON memory_projection_receipts
    WHEN NEW.lexical_status='pending' BEGIN SELECT count_grant_replay(); END`);
  const next = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(next);
  next.start(); next.warmForIntent();
  const receipt = db.prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id='kept'");
  expect(await until(() => (next as unknown as Internals).ready && !replayOwed(), 90_000)).toBe(true);
  expect(replays).toBe(1);
  expect(await until(() => receipt.get()?.lexical_status === "indexed", 10_000)).toBe(true);
  expect(statSync(INDEX_PATH()).ino).toBe(before);
  expect(keys()).toEqual(original);
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
}, 210_000);

it("W-REPLAY-DAMAGED a refused receipt page survives restart after a damaged index is replaced", async () => {
  const scope = await seed(0);
  const raw = new DatabaseSync(INDEX_PATH()); raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); raw.close();
  const before = statSync(INDEX_PATH()).ino;
  const db = database();
  let refused = false;
  db.function("refuse_page", () => { refused = true; return 0; });
  db.exec(`CREATE TEMP TRIGGER refuse_replay BEFORE UPDATE OF lexical_status ON memory_projection_receipts
    WHEN NEW.lexical_status='pending' BEGIN SELECT refuse_page(); SELECT RAISE(ABORT,'page refused'); END`);
  const first = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(first);
  first.start(); first.warmForIntent();
  const state = first as unknown as Internals;
  const child = state.child!, send = child.send.bind(child);
  let markedAtGrant = false;
  child.send = (message, ...rest) => {
    if (message.type === "index-setaside-ack" && message.granted) markedAtGrant = replayOwed();
    return send(message, ...rest);
  };
  expect(await until(() => state.ready && refused, 90_000)).toBe(true);
  expect(statSync(INDEX_PATH()).ino).not.toBe(before);
  expect(db.prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id='kept'").get()?.lexical_status).toBe("indexed");
  await first.stop();
  closeMemoryIndexReader(); closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);
  expect(lexicalPage(QUERY, [scope], 10)?.hits).toEqual([]);
  const next = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(next);
  next.start(); next.warmForIntent();
  expect(await until(() => (next as unknown as Internals).ready, 90_000)).toBe(true);
  expect(await until(() => lexicalPage(QUERY, [scope], 10)?.hits.some(hit => hit.id === "kept") === true, 10_000), "old words searchable after restart").toBe(true);
  expect(markedAtGrant).toBe(true);
  expect(replayOwed()).toBe(false);
}, 210_000);

it("W-REPLAY-REFUSED failure to persist replay debt denies replacement and reopens the reader", async () => {
  const scope = await seed(0);
  const raw = new DatabaseSync(INDEX_PATH()); raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); raw.close();
  await refuseReplacement();
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
}, 150_000);

it("W-REPLAY-EMPTY-REFUSED a failed marker leaves a truncated file untouched", async () => {
  await seed(0);
  truncateSync(INDEX_PATH(), 0);
  await refuseReplacement();
  expect(statSync(INDEX_PATH()).size).toBe(0);
}, 150_000);

async function refuseReplacement() {
  const before = statSync(INDEX_PATH()).ino;
  database().exec(`CREATE TEMP TRIGGER refuse_marker BEFORE INSERT ON transcript_index_state
    WHEN NEW.name='memory:rebuild-receipts' BEGIN SELECT RAISE(ABORT,'marker refused'); END`);
  const controller = new MemoryWorkerController(); controllers.push(controller);
  controller.start(); controller.warmForIntent();
  const state = controller as unknown as Internals;
  const child = state.child!, send = child.send.bind(child);
  const grants: unknown[] = [];
  child.send = (message, ...rest) => {
    if (message.type === "index-setaside-ack") grants.push(message.granted);
    return send(message, ...rest);
  };
  expect(await until(() => state.ready || state.child !== child, 90_000)).toBe(true);
  expect(grants).toEqual([false]);
  expect(state.child).not.toBe(child);
  expect(statSync(INDEX_PATH()).ino).toBe(before);
  expect(replayOwed()).toBe(false);
}

it("a helper whose ask is refused renames nothing and ends its start: the damaged file stays where it is", async () => {
  await seed(10);
  const raw = new DatabaseSync(INDEX_PATH()); raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); raw.close();
  const inoBefore = statSync(INDEX_PATH()).ino;
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const internals = controller as unknown as Internals;
  controller.start(); controller.warmForIntent();
  expect(internals.child).not.toBeNull();
  const child = internals.child!, send = child.send.bind(child);
  let exitCode: number | null | undefined;
  child.once("exit", code => { exitCode = code; });
  // the main process's answer reaches the helper as a refusal (what a stuck drain answers)
  let asked = 0;
  child.send = (message, ...rest) => {
    if (message.type !== "index-setaside-ack") return send(message, ...rest);
    asked++;
    return send({ ...message, granted: false }, ...rest);
  };
  expect(await until(() => internals.ready || internals.child !== child, 90_000)).toBe(true);
  const ended = internals.child !== child;
  await controller.stop();
  // nothing was renamed: the same file, and no set-aside copy beside it
  expect(statSync(INDEX_PATH()).ino).toBe(inoBefore);
  expect(readdirSync(DATA_DIR).filter(name => name.includes(".corrupt-"))).toEqual([]);
  // the helper found the damage and asked, once; refused, its start ended (a failed start, tried again under the back-off)
  expect(asked).toBe(1);
  expect(ended).toBe(true);
  expect(exitCode).toBe(1);
}, 150_000);

it("a scan of the main process that does not stop: the drain is stuck, the helper is refused, renames nothing and exits 1, and the reader opens again", async () => {
  await seed(10);
  // 6,000 entries that all hold one word, loaded straight into the index file (a scan of them runs long enough to give the loop back),
  // and the damage the open rule's geometry check refuses. FTS automerge is raised for the load (the index runs it at 0) and put back.
  const raw = new DatabaseSync(INDEX_PATH());
  const automerge = (table: string) => Number((raw.prepare(`SELECT v FROM ${table}_config WHERE k='automerge'`).get() as { v?: unknown } | undefined)?.v ?? 4);
  const saved = { lexical: automerge("lexical"), posting_words: automerge("posting_words") };
  for (const table of Object.keys(saved)) raw.prepare(`INSERT INTO ${table}(${table}, rank) VALUES('automerge', 8)`).run();
  raw.exec("BEGIN");
  const entryRow = raw.prepare("INSERT INTO entries VALUES(?,1,'s',?)"), wordRow = raw.prepare("INSERT INTO lexical(id,version,text) VALUES(?,1,?)");
  const words = Array.from({ length: 24 }, (_, n) => `w${String.fromCharCode(97 + n)}azed`).join(" ");
  for (let n = 0; n < 6_000; n++) { const text = `quillwort ${words} ${"pad ".repeat(n % 7)}row ${n}`, id = `q-${String(n).padStart(7, "0")}`; entryRow.run(id, text); wordRow.run(id, text); }
  raw.exec("COMMIT");
  for (const [table, value] of Object.entries(saved)) raw.exec(`INSERT INTO ${table}(${table}, rank) VALUES('automerge', ${Math.trunc(value)})`);
  raw.exec("INSERT INTO index_meta(key,value) VALUES('zz-unknown-key','1')"); raw.close();
  const inoBefore = statSync(INDEX_PATH()).ino;
  // a real scan of this process that never gives its slice back: it holds its connection on the file and ignores the cancellation
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  let release: (() => void) | null = null, holding = false;
  const yieldTurn = () => { if (holding) return tick(); holding = true; return new Promise<void>(resolve => { release = resolve; }); };
  const scan = lexicalPageSliced("quillwort", ["s"], 50, 2_100, yieldTurn, { deadlineAt: Date.now() + 600_000 });
  for (let i = 0; i < 400 && !release; i++) await tick();
  expect(release).not.toBeNull();
  expect(memoryIndexScansActive()).toBe(1);
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const internals = controller as unknown as Internals;
  controller.start(); controller.warmForIntent();
  expect(internals.child).not.toBeNull();
  const child = internals.child!, send = child.send.bind(child);
  let exitCode: number | null | undefined;
  child.once("exit", code => { exitCode = code; });
  const answers: unknown[] = [];
  child.send = (message, ...rest) => { if (message.type === "index-setaside-ack") answers.push(message.granted); return send(message, ...rest); };
  expect(await until(() => internals.ready || internals.child !== child, 90_000)).toBe(true);
  expect(await until(() => exitCode !== undefined || internals.ready, 10_000)).toBe(true);
  // the reader after the refusal, with the stuck scan still holding its own connection
  const reopened = ownerIndexHandle() !== null && memoryIndexReaderState() === "ready";
  const scanStillHeld = memoryIndexScansActive();
  await controller.stop();
  (release as (() => void) | null)?.(); await scan.catch(() => null);
  // nothing was renamed while this process's scan held the file: the same file, no set-aside copy
  expect(statSync(INDEX_PATH()).ino).toBe(inoBefore);
  expect(readdirSync(DATA_DIR).filter(name => name.includes(".corrupt-"))).toEqual([]);
  // the helper asked once, the drain (really stuck on that scan) refused it, and the helper's start ended with exit code 1
  expect(scanStillHeld).toBe(1);
  expect(answers).toEqual([false]);
  expect(exitCode).toBe(1);
  // and recall was not left shut out
  expect(reopened).toBe(true);
}, 150_000);

// index-wal.ts open_rise set-aside (the second place a plain start replaces the file set): the log grew past the newest wal_check row's
// reserve by more than one background copy and past the hard line C (MAIN-RULING 2026-12-16 q1026-mergeover: under C a rise over the
// reserve is no damage, so the tail is 30 MiB), which the open rule sets aside after quick_check and the geometry passed. The file is left
// that way by a real writer in another process that exited without closing it (the fixture of index-debt-matrix-1021 DM-rise-over), on
// the seeded index, so this process's reader holds and reads it when the helper starts.
it("a plain start that finds the log risen past its reserve and the hard line (open_rise) asks before it renames: no handle of the main process at the grant, the reader shut until the helper is ready on a new file", async () => {
  const { execFileSync } = await import("node:child_process");
  const { resolve } = await import("node:path"), { pathToFileURL } = await import("node:url"); // (a file URL: a Windows path is not an import specifier)
  const { bgFrames, INDEX_FRAME_BYTES } = await import("./index-debt-ceiling.ts");
  const scope = await seed(10);
  execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { openIndexWal } from ${JSON.stringify(pathToFileURL(resolve("server/memory/index-wal.ts")).href)};
    const o = openIndexWal(${JSON.stringify(INDEX_PATH())}, { charge: async () => true });
    const v = await o.wal.openCheck();
    if (v.state !== "writable") throw new Error("fixture open " + JSON.stringify(v));
    o.wal.write("open", ${8 * INDEX_FRAME_BYTES}, () => {});
    o.writable.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE legacy_tail(v); INSERT INTO legacy_tail VALUES(zeroblob(31457280))");
    process.exit(0);`], { env: { ...process.env, MURAGE_BG_BOOT: "" }, stdio: "pipe" });
  // setup: the log holds more frames than one background copy at the largest page, and the file is otherwise sound (the reader reads it)
  expect((statSync(`${INDEX_PATH()}-wal`).size - 32) / INDEX_FRAME_BYTES).toBeGreaterThan(bgFrames(65536));
  const inoBefore = statSync(INDEX_PATH()).ino;
  const opened: DatabaseSync[] = [];
  readerTestHooks.openIndexConnection = (path, options) => { const db = openConnection(path, options); opened.push(db); return db; };
  const live = () => opened.filter(db => db.isOpen).length;
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
  expect(live()).toBeGreaterThan(0);
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const internals = controller as unknown as Internals;
  controller.start(); controller.warmForIntent();
  expect(internals.child).not.toBeNull();
  const openAfterFork = ownerIndexHandle() !== null;
  const child = internals.child!, send = child.send.bind(child);
  const acks: Array<{ granted: unknown; live: number; shut: boolean; ino: number }> = [];
  const held = { reads: 0, open: 0 };
  child.send = (message, ...rest) => {
    if (message.type === "index-setaside-ack") {
      acks.push({ granted: message.granted, live: live(), shut: ownerIndexHandle() === null && memoryIndexReaderState() === "blocked", ino: statSync(INDEX_PATH()).ino });
      const timer = setInterval(() => {
        if (internals.ready || internals.child !== child) { clearInterval(timer); return; }
        held.reads++;
        if (lexicalPage(QUERY, [scope], 10) !== null || memoryIndexReaderState() !== "blocked" || live() !== 0) held.open++;
      }, 2);
    }
    return send(message, ...rest);
  };
  expect(await until(() => internals.ready || internals.child !== child, 90_000)).toBe(true);
  // the helper asked once and was granted (it never renames the risen file on its own)
  expect(acks.map(ack => ack.granted)).toEqual([true]);
  // ... the file was still in place at the grant, and this process held no handle on the set
  expect(acks[0]!.ino).toBe(inoBefore);
  expect(acks[0]!.live).toBe(0);
  // ... with the reader shut at the grant and on every read until the helper is ready
  expect(acks[0]!.shut).toBe(true);
  expect(held.reads).toBeGreaterThan(0);
  expect(held.open).toBe(0);
  expect(openAfterFork).toBe(true);
  // the helper became ready on a NEW file (the risen one was set aside), and the reader is open again on it
  expect(internals.child === child && internals.ready).toBe(true);
  expect(statSync(INDEX_PATH()).ino).not.toBe(inoBefore);
  expect(await until(() => ownerIndexHandle() !== null, 10_000)).toBe(true);
  const fresh = new DatabaseSync(INDEX_PATH(), { readOnly: true });
  try { expect(fresh.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_tail'").get()).toBeUndefined(); } finally { fresh.close(); }
}, 150_000);

it("W-REPLAY-HELPER the next helper restores old words when the first creates the index but its initialised report is lost", async () => {
  const scope = ensureScope("bot", "a");
  addRecord("kept", scope, TEXT);
  await loseRebuildReport(scope);
}, 240_000);

it.each(["truncated", "emptied"])("W-REPLAY-EMPTY replaces a %s index before a lost rebuild report", async damage => {
  const scope = await seed(0);
  const before = statSync(INDEX_PATH()).ino;
  expect(replayOwed()).toBe(false);
  if (damage === "truncated") truncateSync(INDEX_PATH(), 0);
  else {
    const raw = new DatabaseSync(INDEX_PATH());
    try { raw.exec("DELETE FROM entries; DELETE FROM lexical; DELETE FROM lexical_keys"); } finally { raw.close(); }
  }
  await loseRebuildReport(scope, before);
}, 240_000);

async function loseRebuildReport(scope: string, before?: number) {
  addRecord("forgotten", scope, TEXT);
  database().exec("UPDATE memory_projection_receipts SET lexical_status='deleted',embedding_status='deleted' WHERE record_id='forgotten'");
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  const state = controller as unknown as Internals & {
    receiveWorkerMessage(child: Helper & { kill(): void }, message: { type: string; reset?: boolean }): void;
  };
  const receive = state.receiveWorkerMessage.bind(controller);
  const resets: Array<boolean | undefined> = [];
  state.receiveWorkerMessage = (child, message) => {
    if (message.type === "initialised") {
      resets.push(message.reset);
      if (resets.length === 1) { child.kill(); return; }
    }
    receive(child, message);
  };
  controller.start(); controller.warmForIntent();
  const first = state.child;
  expect(first).not.toBeNull();
  const grants: unknown[] = [], send = first!.send.bind(first);
  first!.send = (message, ...rest) => {
    if (message.type === "index-setaside-ack") grants.push([message.granted, replayOwed()]);
    return send(message, ...rest);
  };
  expect(await until(() => state.child !== first, 90_000)).toBe(true);
  if (before !== undefined) {
    expect(grants).toEqual([[true, true]]);
    expect(statSync(INDEX_PATH()).ino).not.toBe(before);
  }
  expect(resets).toEqual([true]);
  expect(state.ready).toBe(false);
  expect(replayOwed()).toBe(true);
  const created = statSync(INDEX_PATH()).ino;
  expect(lexicalPage(QUERY, [scope], 10)?.hits).toEqual([]);
  expect(await until(() => { if (!state.child) controller.warmForIntent(); return state.ready; }, 120_000)).toBe(true);
  expect(resets).toEqual([true, false]);
  expect(statSync(INDEX_PATH()).ino).toBe(created);
  expect(await until(() => lexicalPage(QUERY, [scope], 10)?.hits.some(hit => hit.id === "kept") === true, 10_000), "old words searchable without server restart").toBe(true);
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
  expect(database().prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id='forgotten'").get()?.lexical_status).toBe("deleted");
  expect(replayOwed()).toBe(false);
}

it("W-REPLAY-PLAIN opening a healthy index without debt leaves indexed receipts alone", async () => {
  const scope = await seed(0);
  let replays = 0;
  database().function("count_replay", () => ++replays);
  database().exec(`CREATE TEMP TRIGGER count_replays BEFORE UPDATE OF lexical_status ON memory_projection_receipts
    WHEN NEW.lexical_status='pending' BEGIN SELECT count_replay(); END`);
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  controller.start(); controller.warmForIntent();
  expect(await until(() => (controller as unknown as Internals).ready, 90_000)).toBe(true);
  expect(replays).toBe(0);
  expect(replayOwed()).toBe(false);
  expect(lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id)).toEqual(["kept"]);
}, 120_000);

it("W-REPLAY-RESET the next healthy start leaves receipts covered by an explicit reset alone", async () => {
  const scope = await seed(0);
  const db = database();
  const first = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(first);
  // Give the helper both debts at its first start, after the controller's boot scan for rebuild debt.
  first.start();
  db.exec("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES('memory:rebuild-receipts',0,0,0)");
  noteIndexStop({ fileId: "fixture", seq: 0, kind: "stop" });
  const reset = indexResetDue()!;
  expect(reset).not.toBeNull();
  expect(replayOwed()).toBe(true);

  first.warmForIntent();
  expect(await until(() => (first as unknown as Internals).ready, 90_000)).toBe(true);
  expect(db.prepare("SELECT state FROM index_overrun WHERE reset_id=?").get(reset.resetId)?.state).toBe("complete");
  const indexed = db.prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id='kept'");
  const hits = () => lexicalPage(QUERY, [scope], 10)?.hits.map(hit => hit.id);
  expect(await until(() => indexed.get()?.lexical_status === "indexed" && hits()?.includes("kept") === true, 10_000)).toBe(true);
  await first.stop();

  let replays = 0;
  db.function("count_replay", () => ++replays);
  db.exec(`CREATE TEMP TRIGGER count_replays BEFORE UPDATE OF lexical_status ON memory_projection_receipts
    WHEN OLD.lexical_status='indexed' AND NEW.lexical_status='pending' BEGIN SELECT count_replay(); END`);
  const before = statSync(INDEX_PATH()).ino;
  const next = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(next);
  next.start(); next.warmForIntent();
  expect(await until(() => (next as unknown as Internals).ready, 90_000)).toBe(true);
  expect(replays, "the healthy restart must not requeue an indexed receipt").toBe(0);
  expect(replayOwed()).toBe(false);
  expect(statSync(INDEX_PATH()).ino).toBe(before);
  expect(hits()).toEqual(["kept"]);
}, 210_000);
