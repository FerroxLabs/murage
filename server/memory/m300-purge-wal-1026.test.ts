// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 r5 D-A, THE PROGRESS RULE, (iii) the step back). Owners: these witnesses and the build =
// q1026-memperf; the page = q1026-m300-design; rulings = MAIN.
// W8: the first 1.0.26 open of a 1.0.25 (v15) file that carries leftover recall views. Base: the 15 -> 16 migration purges the views inside its
// one transaction (over 64 MiB of frames). Here the purge leaves the migration and runs in the open as row chunks, each committed and folded
// under check before the next begins. Counted unit: messages.db-wal bytes, sampled by a thread every few ms from before the open until it
// returned, and read right before each fold (a passed TRUNCATE resets the log, so the size before it is that transaction's frames).
// W15: the step back (memory-downgrade --to 15 / --to 14, installation-recovery-command.ts) folds under check BEFORE any change: with a reader
// holding the log over a purge's frames it fails WAL_CHECKPOINT_INCOMPLETE and the file is unchanged; released, it goes on and the words a
// purge zeroed are gone from messages.db when it returns.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { memoryAgentRoute } from "./routes.ts";
import { MEMORY_OPEN_HOLD_MESSAGE_DISK, memoryOpenHoldMessage } from "./open-set-aside.ts";
import { setReadOnly } from "../read-only-state.ts";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { stepBackMemoryFormatTo15 } from "../installation-memory-downgrade.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import * as viewSchema from "./recall-view-schema.ts";

const MiB = 1024 * 1024, BOUND = 64 * MiB, COMMIT_BOUND = 32 * MiB;
const WORD = "plainlanternmthreehundred";
const VIEW_TABLES = ["memory_recall_views", "memory_recall_contexts", "memory_recall_view_scopes", "memory_recall_view_records", "memory_recall_view_terms",
  "memory_recall_view_pending", "memory_recall_view_jobs", "memory_recall_contains", "memory_recall_thread_readers"] as const;
// present on the fix only (read through the namespace so the base sha still loads this file and fails at the behaviour)
const hooks = viewSchema as unknown as { onRecallPurgeFoldForTest?: (observer?: (event: { at: "before" | "after"; log?: number }) => void) => void };
const file = () => join(DATA_DIR, "messages.db");
const walSize = () => { try { return statSync(file() + "-wal").size; } catch { return 0; } };
const copies = (path: string) => { try { return readFileSync(path).toString("latin1").split(WORD).length - 1; } catch { return 0; } };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => { hooks.onRecallPurgeFoldForTest?.(); vi.restoreAllMocks(); closeDatabase(); });

/** A ready leftover view as 1.0.23/1.0.24 left it (context, scope row, built note, mark done=1 skipped=0) with `rows` term rows whose record ids
 *  are scattered over the key order; every term carries WORD. Written on a 1.0.26 file, which is then closed. */
async function seedLeftoverViews(rows: number): Promise<void> {
  const db = database();
  db.exec("BEGIN");
  db.prepare("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture-view-0','g1',0,0,'building',1,'fixture-digest',0,0)").run();
  db.prepare("INSERT INTO memory_recall_contexts(context_key,view_id,generation) VALUES('fixture-context','fixture-view-0','g1')").run();
  db.prepare("INSERT INTO memory_recall_view_scopes(view_id,generation,scope_id) VALUES('fixture-view-0','g1','fixture-scope')").run();
  db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
    INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version)
    SELECT 'fixture-view-0','g1',printf('t%07d-',n)||?||?,n,printf('fixture-rec-%07d',(n*7919)%?),1 FROM seq`).run(rows, WORD, "x".repeat(200), rows);
  db.exec("UPDATE memory_recall_views SET state='ready'");
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('recall_built_1022:fixture-view-0:g1',1,0,0)").run();
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('recall_views_1022',1,0,0)").run();
  db.exec("COMMIT");
  await closeAll();
}
/** The app stopped: the connection closed and the checkpoint worker gone (an offline step back runs on a stopped app). */
async function closeAll(): Promise<void> { closeDatabase(); await stopWalMaintenance(); }
function readState(): { views: Record<string, number>; mark: unknown; version: number; forgetClock: boolean } {
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const n = (sql: string) => Number(Object.values(db.prepare(sql).get() ?? { x: NaN })[0]);
    return {
      views: Object.fromEntries(VIEW_TABLES.map(table => [table, n(`SELECT count(*) FROM ${table}`)])),
      mark: db.prepare("SELECT done,skipped FROM transcript_index_state WHERE name='recall_views_1022'").get() ?? null,
      version: n("SELECT schema_version FROM memory_meta WHERE id=1"),
      forgetClock: !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_forget_clock'").get(),
    };
  } finally { db.close(); }
}
/** A thread that samples the -wal size every few milliseconds while the server thread is inside the synchronous open. */
function walSampler(path: string): { stop: () => Promise<number> } {
  const shared = new SharedArrayBuffer(16), peak = new Float64Array(shared, 0, 1), flag = new Int32Array(shared, 8, 1);
  const worker = new Worker(`const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
    const peak = new Float64Array(workerData.shared, 0, 1), flag = new Int32Array(workerData.shared, 8, 1);
    while (Atomics.load(flag, 0) === 0) { try { const size = fs.statSync(workerData.path).size; if (size > peak[0]) peak[0] = size; } catch {} Atomics.wait(flag, 0, 0, 5); }
    Atomics.store(flag, 0, 2); Atomics.notify(flag, 0);`, { eval: true, workerData: { shared, path } });
  return { stop: async () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); await new Promise(resolve => worker.once("exit", resolve)); return peak[0]; } };
}

it("W8 first open of a 1.0.25 file with leftover views: the log stays within 64 MiB, each purge commit within 32 MiB, views gone, mark done=1, no word in the file", async () => {
  await seedLeftoverViews(120_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const before = readState();
  expect({ version: before.version, terms: before.views.memory_recall_view_terms > 100_000, word: copies(file()) > 0 }, "fixture: a v15 file whose view pages hold the word")
    .toEqual({ version: 15, terms: true, word: true });
  const folds: Array<{ walBefore: number; log?: number }> = [];
  hooks.onRecallPurgeFoldForTest?.(event => { if (event.at === "before") folds.push({ walBefore: walSize() }); else folds[folds.length - 1]!.log = event.log; });
  const sampler = walSampler(file() + "-wal");
  database();
  const peak = Math.max(await sampler.stop(), walSize(), ...folds.map(fold => fold.walBefore));
  console.info(`W8 peakBytes=${peak} folds=${folds.length} largestCommit=${Math.max(0, ...folds.map(fold => fold.walBefore))}`);
  expect(folds.slice(1).filter(fold => fold.walBefore > COMMIT_BOUND || (fold.log ?? 0) * 4120 > COMMIT_BOUND), "W8 every purge transaction (the log right before each fold after the first; the first fold's log is the migration's, bounded by (s)) within 32 MiB").toEqual([]);
  expect(peak, "W8 (s) peak messages.db-wal from before the open until database() returned").toBeLessThanOrEqual(BOUND);
  const after = readState();
  expect({ views: after.views, mark: after.mark }, "W8 view tables empty, mark done=1 skipped=1")
    .toEqual({ views: Object.fromEntries(VIEW_TABLES.map(table => [table, 0])), mark: { done: 1, skipped: 1 } });
  expect({ main: copies(file()), wal: copies(file() + "-wal") }, "W8 no fixture term word in the messages.db bytes once the open returned").toEqual({ main: 0, wal: 0 });
}, 600_000);

/** A reader in its own process: a read transaction on messages.db, begun now and held until `release`. */
async function holdReader(): Promise<{ release: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get();
    process.stdout.write("held\\n"); process.stdin.on("end", () => { db.exec("COMMIT"); db.close(); process.exit(0); }); process.stdin.resume();`, file()], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); }); child.once("exit", code => reject(new Error(`reader exited ${code}`))); });
  return { release: async () => { const exited = new Promise(resolve => child.once("exit", resolve)); child.stdin!.end(); await exited; } };
}

it("W15 the step back folds under check before any change: a held reader fails --to 15 and --to 14 with nothing changed; released, --to 15 leaves no purged word", async () => {
  await seedLeftoverViews(4_000);
  database(); await closeAll(); // the 1.0.26 open finishes its purge of these views; the file is at 16 with an empty view set
  await seedLeftoverViews(4_000); // views written again (a step back and forward, or an older tool): their words stand in the main file
  const reader = await holdReader();
  // a purge chunk committed behind the reader's snapshot (the state a kill after a chunk's COMMIT and before its fold leaves)
  const writer = new DatabaseSync(file());
  writer.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE; UPDATE memory_recall_views SET state='building'; DELETE FROM memory_recall_contexts; DELETE FROM memory_recall_view_terms; COMMIT");
  writer.close();
  const held = readState();
  expect({ wal: walSize() > 0, word: copies(file()) > 0, version: held.version, forgetClock: held.forgetClock, terms: held.views.memory_recall_view_terms },
    "W15 state: the chunk is in the -wal, its words still in messages.db").toEqual({ wal: true, word: true, version: 16, forgetClock: true, terms: 0 });
  try {
    for (const to of ["15", "14"]) {
      const outcome = await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", to]).then(() => "ok", (error: { code?: string }) => error?.code ?? "error");
      expect(outcome, `W15 --to ${to} while a reader holds the log fails`).toBe("WAL_CHECKPOINT_INCOMPLETE");
      const state = readState();
      expect({ version: state.version, forgetClock: state.forgetClock }, `W15 --to ${to}: nothing changed`).toEqual({ version: 16, forgetClock: true });
    }
  } finally { await reader.release(); }
  const result = await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "15"]);
  expect({ ok: result.ok, format: (result as { memoryFormat?: { to?: number } }).memoryFormat?.to, main: copies(file()) }, "W15b released: ok, format 15, no purged word in messages.db")
    .toEqual({ ok: true, format: 15, main: 0 });
}, 300_000);

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "testing", "m300-purge-child.ts");
type Reached = { point: string; wal: number; terms: number; startTerms: number; wordInMain: number };
/** The real open in a child process, stopped right after a term chunk's COMMIT (testing/m300-purge-child.ts) and killed there by its exact pid.
 *  Returns the child's state at the kill, or how it ended if it never got there. */
async function openKilledAfterChunk(): Promise<{ reached: Reached | null; ended: string }> {
  const env: NodeJS.ProcessEnv = { HOME: DATA_DIR, USERPROFILE: DATA_DIR, MURAGE_DATA_DIR: DATA_DIR, M300_PURGE_CHILD: "1", M300_WORD: WORD, MURAGE_TEST_ENV_SCRUBBED: "1" };
  for (const key of ["PATH", "SystemRoot", "MURAGE_ENGINE_EXCLUSION_PATH"]) if (process.env[key]) env[key] = process.env[key];
  const child = spawn(process.execPath, [CHILD, "kill-chunk"], { windowsHide: true, cwd: join(dirname(CHILD), "..", "..", ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stderr!.on("data", chunk => { err += chunk; });
  const exited = new Promise<string>(resolve => child.once("exit", (code, signal) => resolve(`exit ${code ?? signal}`)));
  const reached = await new Promise<Reached | null>(resolve => {
    child.stdout!.on("data", chunk => { out += chunk; const line = /REACHED (\{.*\})/.exec(out); if (line) resolve(JSON.parse(line[1]!) as Reached); });
    void exited.then(() => resolve(null));
  });
  if (reached) process.kill(child.pid!, "SIGKILL");
  const ended = await exited;
  return { reached, ended: reached ? ended : `${ended} ${out.slice(-300)} ${err.slice(-600)}` };
}
function purgeState(): { building: number; ready: number; contexts: number; built: number; mark: unknown } {
  const db = new DatabaseSync(file(), { readOnly: true });
  try {
    const n = (sql: string) => Number(Object.values(db.prepare(sql).get() ?? { x: NaN })[0]);
    return { building: n("SELECT count(*) FROM memory_recall_views WHERE state='building'"), ready: n("SELECT count(*) FROM memory_recall_views WHERE state='ready'"),
      contexts: n("SELECT count(*) FROM memory_recall_contexts"), built: n("SELECT count(*) FROM transcript_index_state WHERE name LIKE 'recall_built_1022:%'"),
      mark: db.prepare("SELECT done,skipped FROM transcript_index_state WHERE name='recall_views_1022'").get() ?? null };
  } finally { db.close(); }
}

it("W9 a 16 open killed after its first term chunk: every view 'building', no context, no built note, no mark; the next open finishes, done=1", async () => {
  await seedLeftoverViews(20_000);
  const { reached, ended } = await openKilledAfterChunk();
  expect({ reached: reached !== null, ended: reached ? "killed" : ended }, "W9 (o) the 1.0.26 open reached the kill point with no error").toEqual({ reached: true, ended: "killed" });
  const crashed = purgeState();
  expect({ ready: crashed.ready, building: crashed.building > 0, contexts: crashed.contexts, built: crashed.built, mark: crashed.mark },
    "W9 after the kill: every view 'building', no context, no built note, no mark").toEqual({ ready: 0, building: true, contexts: 0, built: 0, mark: null });
  expect({ fewer: reached!.terms < reached!.startTerms, left: reached!.terms > 0 }, "W9 state at the kill: term rows fewer, > 0").toEqual({ fewer: true, left: true });
  const sampler = walSampler(file() + "-wal");
  database();
  const peak = Math.max(await sampler.stop(), walSize());
  expect(peak, "W9 (s) the next open").toBeLessThanOrEqual(BOUND);
  const after = readState();
  expect({ views: after.views, mark: after.mark }, "W9 the next open finished: views empty, done=1")
    .toEqual({ views: Object.fromEntries(VIEW_TABLES.map(table => [table, 0])), mark: { done: 1, skipped: 1 } });
}, 300_000);

it("W12 (a) a first open killed after a term chunk's COMMIT and before its fold: the next open leaves no fixture word in messages.db, done=1", async () => {
  await seedLeftoverViews(20_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const { reached, ended } = await openKilledAfterChunk();
  expect({ reached: reached !== null, ended: reached ? "killed" : ended }, "W12 (a) fixture: the open reached the kill point").toEqual({ reached: true, ended: "killed" });
  expect({ wal: reached!.wal > 0, word: reached!.wordInMain > 0 }, "W12 (a) state at the kill: frames in the -wal, the word still in messages.db").toEqual({ wal: true, word: true });
  database();
  expect({ main: copies(file()), wal: copies(file() + "-wal"), mark: readState().mark }, "W12 (a) after the second open: no fixture word in the messages.db bytes, done=1")
    .toEqual({ main: 0, wal: 0, mark: { done: 1, skipped: 1 } });
}, 300_000);

/** A reader in this process on its own thread (so it can let go while the server thread is blocked inside the open): `begin()` starts a read
 *  transaction on a second read-only connection and returns once it holds; it ends `holdMs` later (Infinity: at `release()`). */
function threadReader(holdMs: number): { begin: () => void; release: () => Promise<void>; held: () => boolean } {
  const shared = new SharedArrayBuffer(8), flag = new Int32Array(shared, 0, 2); // [0] 1 = holds, 2 = let go; [1] 1 = begin asked, 2 = release asked
  const worker = new Worker(`const { workerData } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite");
    const flag = new Int32Array(workerData.shared, 0, 2);
    while (Atomics.load(flag, 1) === 0) Atomics.wait(flag, 1, 0, 1000);
    if (Atomics.load(flag, 1) === 1) {
      const db = new DatabaseSync(workerData.file, { readOnly: true }); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get();
      Atomics.store(flag, 0, 1); Atomics.notify(flag, 0);
      const until = Date.now() + workerData.holdMs;
      while (Atomics.load(flag, 1) === 1 && Date.now() < until) Atomics.wait(flag, 1, 1, Math.max(1, Math.min(1000, until - Date.now())));
      db.exec("COMMIT"); db.close();
    }
    Atomics.store(flag, 0, 2); Atomics.notify(flag, 0);`, { eval: true, workerData: { shared, file: file(), holdMs: Number.isFinite(holdMs) ? holdMs : 2 ** 31 } });
  const exited = new Promise(resolve => worker.once("exit", resolve));
  return {
    begin: () => { Atomics.store(flag, 1, 1); Atomics.notify(flag, 1); while (Atomics.load(flag, 0) === 0) Atomics.wait(flag, 0, 0, 1000); },
    release: async () => { Atomics.store(flag, 1, 2); Atomics.notify(flag, 1); await exited; },
    held: () => Atomics.load(flag, 0) === 1,
  };
}
// the data folder's files, notes, locks and messages.db's own -wal/-shm aside (a copy of messages.db would be another file)
const listing = () => readdirSync(DATA_DIR).filter(name => !/^memory-upgrade|\.json$|-lock$|\.lock$|^messages\.db-(wal|shm)$/.test(name)).sort();
const outcomeOf = (run: () => unknown): string => { try { run(); return "returned"; } catch (error) { return (error as { code?: string })?.code ?? String(error); } };
const noteOf = (): unknown => { try { const note = JSON.parse(readFileSync(join(DATA_DIR, "memory-upgrade-status.json"), "utf8")) as { state?: string; code?: string }; return { state: note.state, code: note.code }; } catch { return null; } };

it("W12 (b) a reader held over (a)'s owed purge: b1 held through the 30 s wait: the open returns, done=0, no copy; b2 let go 5 s in, the open returns, done=1", async () => {
  await seedLeftoverViews(20_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const { reached, ended } = await openKilledAfterChunk();
  expect({ reached: reached !== null, ended: reached ? "killed" : ended }, "W12 (b) fixture: (a)'s file").toEqual({ reached: true, ended: "killed" });
  const before = listing();
  // the reader begins before the final transaction: at the fold after which every view table is empty (fix); the base has no fold seam, so
  // its barrier is before the open (n2)
  const beforeFinal = (reader: ReturnType<typeof threadReader>) => {
    if (!hooks.onRecallPurgeFoldForTest) { reader.begin(); return; }
    let begun = false;
    hooks.onRecallPurgeFoldForTest(event => { if (event.at === "after" && !begun && Object.values(readState().views).every(rows => rows === 0)) { begun = true; reader.begin(); } });
  };
  const b1 = threadReader(Infinity);
  beforeFinal(b1);
  const outcome = outcomeOf(() => database());
  const held = b1.held();
  await b1.release();
  // MAIN-RULING r264 (iii): a file another program holds no longer ends the start; the purge stays owed (was: a throw and a blocked note)
  expect({ outcome, held }, "W12 (b1) while the reader holds, database() returns").toEqual({ outcome: "returned", held: true });
  expect({ blocked: (noteOf() as { state?: string } | null)?.state === "blocked", mark: purgeState().mark, listing: listing() }, "W12 (b1) no blocked note, the mark is not done, the data folder gained no copy")
    .toEqual({ blocked: false, mark: { done: 0, skipped: 1 }, listing: before });
  await closeAll();
  const b2 = threadReader(5_000);
  b2.begin(); // (a)'s purge finished in b1 up to its copy: what is owed now is that checked copy alone
  const second = outcomeOf(() => database());
  await b2.release();
  expect({ second, mark: readState().mark, main: copies(file()), wal: copies(file() + "-wal") }, "W12 (b2) let go 5 s into the wait: the open returns, done=1, no fixture word in the bytes")
    .toEqual({ second: "returned", mark: { done: 1, skipped: 1 }, main: 0, wal: 0 });
}, 300_000);

it("W13 a reader across chunks (begun after the first fold): 13a held 35 s, the open returns within 64 MiB with the purge owed and no purge transaction after the failed fold; 13b let go 5 s in, the open finishes", async () => {
  await seedLeftoverViews(120_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const before = listing();
  const termsNow = () => readState().views.memory_recall_view_terms;
  const run = (reader: ReturnType<typeof threadReader>) => {
    const folds: Array<{ walBefore: number; terms: number; passed: boolean }> = [];
    let begun = false;
    hooks.onRecallPurgeFoldForTest?.(event => {
      if (event.at === "before") { folds.push({ walBefore: walSize(), terms: termsNow(), passed: false }); return; }
      folds[folds.length - 1]!.passed = true;
      if (!begun) { begun = true; reader.begin(); }
    });
    return folds;
  };
  const a = threadReader(35_000), foldsA = run(a), sampler = walSampler(file() + "-wal");
  const outcome = outcomeOf(() => database());
  const peak = Math.max(await sampler.stop(), walSize(), ...foldsA.map(fold => fold.walBefore));
  const termsAtThrow = termsNow();
  const markA = purgeState().mark;
  await a.release(); await closeAll();
  expect(peak, "W13 (13a) peak messages.db-wal from before the open until it returned").toBeLessThanOrEqual(BOUND);
  const failed = foldsA.find(fold => !fold.passed);
  expect({ failedFold: failed !== undefined, termsAtThrow }, "W13 (13a) no purge transaction began after the failed fold (term rows when the open returned = at that fold's start)")
    .toEqual({ failedFold: true, termsAtThrow: failed?.terms });
  // MAIN-RULING r264 (iii): the start goes on and the purge stays owed (was: a throw)
  expect({ outcome, mark: markA }, "W13 (13a) database() returns with the purge owed").toEqual({ outcome: "returned", mark: null });
  expect(listing(), "W13 (13a) the data folder gained no copy of messages.db").toEqual(before);
  const b = threadReader(5_000), foldsB = run(b), samplerB = walSampler(file() + "-wal");
  const second = outcomeOf(() => database());
  const peakB = Math.max(await samplerB.stop(), walSize(), ...foldsB.map(fold => fold.walBefore));
  await b.release();
  expect({ second, peak: peakB <= BOUND, mark: readState().mark, main: copies(file()) }, "W13 (13b) let go 5 s into the wait: the open returns within 64 MiB, done=1, no fixture word")
    .toEqual({ second: "returned", peak: true, mark: { done: 1, skipped: 1 }, main: 0 });
}, 300_000);

/** The real migrating open in a child whose counts thread is held (testing/m300-purge-child.ts counts-hold / counts-throw). The hold is let go
 *  `releaseMs` after the child says it holds (a signal file, never a fixed time inside the child); a child still open at `limitMs` is
 *  noted and then killed by its exact pid. */
async function openWithCountsHeld(scenario: "counts-hold" | "counts-throw", releaseMs: number, limitMs: number): Promise<{ lines: string[]; returned: boolean; ended: string; startedAt: number }> {
  const release = join(dirname(DATA_DIR), `m300-release-${process.pid}`);
  removeTempDirSync(release);
  const env: NodeJS.ProcessEnv = { HOME: DATA_DIR, USERPROFILE: DATA_DIR, MURAGE_DATA_DIR: DATA_DIR, M300_PURGE_CHILD: "1", M300_RELEASE: release, MURAGE_TEST_ENV_SCRUBBED: "1" };
  for (const key of ["PATH", "SystemRoot", "MURAGE_ENGINE_EXCLUSION_PATH"]) if (process.env[key]) env[key] = process.env[key];
  const startedAt = Date.now();
  const child = spawn(process.execPath, [CHILD, scenario], { windowsHide: true, cwd: join(dirname(CHILD), "..", "..", ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "", timer: NodeJS.Timeout | undefined;
  child.stderr!.on("data", chunk => { err += chunk; });
  child.stdout!.on("data", chunk => { out += chunk; if (!timer && /^ENTERED /m.test(out)) timer = setTimeout(() => writeFileSync(release, "go"), releaseMs); });
  const exited = new Promise<string>(resolve => child.once("exit", (code, signal) => resolve(`exit ${code ?? signal}`)));
  const ended = await Promise.race([exited, new Promise<string>(resolve => setTimeout(() => resolve("still open"), limitMs))]);
  const lines = out.split("\n").filter(Boolean), returned = lines.some(line => line.startsWith("OPEN-RETURNED"));
  if (ended === "still open") { process.kill(child.pid!, "SIGKILL"); await exited; }
  if (timer) clearTimeout(timer);
  removeTempDirSync(release);
  return { lines, returned, ended: returned ? ended : `${ended} ${err.slice(-600)}`, startedAt };
}

it("W14 the open's own counts thread: 14a held 35 s inside its read, the open RETURNS, folds start after the read ended, (s), done=1; 14b its first query throws, the open returns within 40 s", async () => {
  await seedLeftoverViews(120_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const a = await openWithCountsHeld("counts-hold", 35_000, 150_000);
  expect({ returned: a.returned, ended: a.returned ? "returned" : a.ended }, "W14 (14a) database() RETURNS (the start is not failed)").toEqual({ returned: true, ended: "returned" });
  const peak = Number(/peak=(\d+)/.exec(a.lines.find(line => line.startsWith("OPEN-RETURNED"))!)?.[1]);
  expect(peak, "W14 (14a) (s) peak messages.db-wal").toBeLessThanOrEqual(BOUND);
  const at = (prefix: string) => a.lines.filter(line => line.startsWith(prefix)).map(line => Number(line.split(" ")[1]));
  const folds = a.lines.filter(line => line.startsWith("FOLD "));
  expect({ entered: at("ENTERED").length, released: at("RELEASED").length, folds: folds.length > 0, claimedBeforeTheDoor: folds.every(line => line.endsWith("entered=1")),
    foldsAfterTheRead: at("FOLD").every(time => time >= at("RELEASED")[0]!) }, "W14 (14a) the thread claimed its read before D-A2 looked, and every fold began after the read was let go")
    .toEqual({ entered: 1, released: 1, folds: true, claimedBeforeTheDoor: true, foldsAfterTheRead: true });
  expect(readState().mark, "W14 (14a) done=1").toEqual({ done: 1, skipped: 1 });
  await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  await seedLeftoverViews(20_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const b = await openWithCountsHeld("counts-throw", 0, 40_000);
  expect({ returned: b.returned, ended: b.returned ? "returned" : b.ended }, "W14 (14b) the child's database() returns within 40 s").toEqual({ returned: true, ended: "returned" });
  expect(readState().mark, "W14 (14b) done=1").toEqual({ done: 1, skipped: 1 });
}, 300_000);

/** Every file of the rescue folders the open made beside the data folder (open-set-aside.ts rescueCopyOnce), with WORD counted in each. */
function rescueCopies(): { folders: number; word: number } {
  const parent = dirname(DATA_DIR), prefix = `${basename(DATA_DIR)}-rescue-`;
  const folders = readdirSync(parent).filter(name => name.startsWith(prefix)).map(name => join(parent, name));
  let word = 0;
  for (const folder of folders) for (const entry of readdirSync(folder, { recursive: true }) as string[]) { const path = join(folder, entry); if (statSync(path).isFile()) word += copies(path); }
  return { folders: folders.length, word };
}
const removeRescues = () => { const parent = dirname(DATA_DIR), prefix = `${basename(DATA_DIR)}-rescue-`; for (const name of readdirSync(parent)) if (name.startsWith(prefix)) removeTempDirSync(join(parent, name)); };

it("W12 (c) a 16 file that owes the purge (done=0) and holds a memory table the validator refuses: memory is set aside only after D-A2 verified, so the rescue copy holds no fixture word", async () => {
  removeRescues();
  try {
    await seedLeftoverViews(20_000);
    const raw = new DatabaseSync(file());
    try {
      raw.exec("UPDATE transcript_index_state SET done=0 WHERE name='recall_views_1022'");
      raw.exec("CREATE TRIGGER memory_fixture_stray AFTER INSERT ON memory_records BEGIN SELECT 1; END;");
    } finally { raw.close(); }
    expect(copies(file()), "W12 (c) fixture: the word stands in messages.db").toBeGreaterThan(0);
    database();
    const rescue = rescueCopies();
    expect(rescue.folders, "W12 (c) fixture: the start set memory aside with a rescue copy").toBeGreaterThan(0);
    expect(rescue.word, "W12 (c) the rescue copy holds no fixture term word").toBe(0);
  } finally { closeDatabase(); removeRescues(); }
}, 300_000);

it("W12 (e) a full disk met by the purge's fold sets memory aside on both paths and the chats open, with no copy made (1.0.27; r264 (iv) ended the start); never taken for a held file or for damage", async () => {
  removeRescues();
  for (const format of [16, 15]) {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    await seedLeftoverViews(50);
    if (format === 15) stepBackMemoryFormatTo15(DATA_DIR);
    // as checkedTruncate (wal-maintenance.ts) reports a fold SQLite refused with SQLITE_FULL: its own code, the disk's error as the cause
    const full = Object.assign(new Error("WAL_CHECKPOINT_INCOMPLETE"), { code: "WAL_CHECKPOINT_INCOMPLETE", cause: Object.assign(new Error("database or disk is full"), { errcode: 13 }) });
    hooks.onRecallPurgeFoldForTest?.(event => { if (event.at === "before") throw full; });
    const outcome = outcomeOf(() => database()), said = memoryOpenHoldMessage();
    hooks.onRecallPurgeFoldForTest?.();
    // 1.0.27 round 2: a bot's own Forget tool is refused with the same words (base ran it against the lists left as they were)
    const tool = await Promise.resolve(memoryAgentRoute("/api/internal/memory/forget", { words: "fixture" }, {} as never, {} as never)).then(() => "ran", (error: { status?: number; message?: string }) => ({ status: error.status, message: error.message }));
    expect({ format, tool }).toEqual({ format, tool: { status: 409, message: MEMORY_OPEN_HOLD_MESSAGE_DISK } });
    await closeAll();
    expect({ format, outcome, said, rescues: rescueCopies().folders, terms: readState().views.memory_recall_view_terms }, "W12 (e) a full disk").toEqual({ format, outcome: "returned", said: MEMORY_OPEN_HOLD_MESSAGE_DISK, rescues: 0, terms: 50 });
  }
}, 300_000);

// Last in this file: the read-only switch (read-only-state.ts) stays on for the rest of the process.
it("W12 (d) a read-only start on (a)'s file, which owes the purge and its checked copy: it opens without memory and makes no copy", async () => {
  await seedLeftoverViews(20_000);
  stepBackMemoryFormatTo15(DATA_DIR);
  const { reached, ended } = await openKilledAfterChunk();
  expect({ reached: reached !== null, ended: reached ? "killed" : ended }, "W12 (d) fixture: the open reached the kill point").toEqual({ reached: true, ended: "killed" });
  setReadOnly({ since: Date.now(), reason: "fixture low disk", freeBytes: 1, needBytes: 2 });
  removeRescues();
  expect({ outcome: outcomeOf(() => database()), said: memoryOpenHoldMessage(), rescues: rescueCopies().folders }, "W12 (d) the read-only start opens the chats and holds memory")
    .toEqual({ outcome: "returned", said: MEMORY_OPEN_HOLD_MESSAGE_DISK, rescues: 0 });
}, 300_000);
