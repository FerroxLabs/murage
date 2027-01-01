// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMINDEX-BUSY-109. A healthy memory index is never set aside because another connection held a lock or was running WAL recovery while
// the helper checked it. A damaged one is kept with its logs until the owner removes it (MAIN :25136). Forget reports the copy.
// This includes copies an earlier build left behind. Nothing
// outside the index's own directory, and no other quarantine, is touched. Fixtures in throwaway temp directories only.
import { closeSealed, openTestIndex, put } from "./testing/open-index.ts";
import { chmodSync, copyFileSync, renameSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { holdDatabasesUntilExit } from "../testing/left-open-databases.ts";
import { closeMemoryIndexReader, indexScrubOwed } from "./index-reader.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { MemoryIndex } from "./index.ts";
import { indexDamaged, IndexDamagedError, indexFilesRegular, prepareIndexOpen, quarantineIndex, indexQuarantines } from "./index-quarantine.ts";

const MARKER = "quarantinedorchidwords";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
function fresh(): { root: string; data: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "memindex-busy-")); roots.push(root);
  const data = join(root, "data"); mkdirSync(data);
  return { root, data, path: join(data, "memory-index.db") };
}
const row = (id: string, text: string) => ({ id, version: 1, scopeId: "scope", text, deleted: false });
async function seed(path: string, text = MARKER): Promise<void> { const index = await openTestIndex(path); try { await put(index, [row("kept", text)]); } finally { await closeSealed(index); } }
const quarantines = (dir: string) => readdirSync(dir).filter(name => name.includes(".corrupt-"));
const holding = (dir: string) => readdirSync(dir).filter(name => { const file = join(dir, name); return statSync(file).isFile() && readFileSync(file).includes(Buffer.from(MARKER)); });
const finds = (index: MemoryIndex, text: string) => index.search(text, [{ id: "kept", version: 1 }], null, "unused").hits.map(hit => hit.id);

/** Another connection takes the file's exclusive lock (as a writer or WAL recovery does) and keeps it until told, or for `releaseAfterMs`. */
async function holdLock(path: string, releaseAfterMs?: number): Promise<{ release: () => Promise<void> }> {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.path);
    db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; SELECT count(*) FROM sqlite_schema; COMMIT;");
    const done = () => { db.close(); parentPort.postMessage("released"); parentPort.close(); };
    parentPort.on("message", done);
    if (typeof workerData.releaseAfterMs === "number") setTimeout(done, workerData.releaseAfterMs);
    parentPort.postMessage("locked");`, { eval: true, workerData: { path, releaseAfterMs } });
  const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => { worker.once("message", () => resolve()); worker.once("error", reject); });
  return { release: async () => { worker.postMessage("release"); await exited; } };
}

it("classifies only SQLITE_CORRUPT, SQLITE_NOTADB and a failed check as damage; busy, locked and recovery are not", () => {
  const sqlite = (errcode: number) => Object.assign(new Error("sqlite"), { errcode });
  expect(indexDamaged(new IndexDamagedError("*** in database main ***"))).toBe(true);
  for (const code of [11, 26, 267]) expect(indexDamaged(sqlite(code)), String(code)).toBe(true);
  // SQLITE_BUSY, SQLITE_BUSY_RECOVERY (261, "database is locked" while another connection recovers the WAL), SQLITE_BUSY_SNAPSHOT,
  // SQLITE_LOCKED, SQLITE_IOERR, SQLITE_NOMEM, SQLITE_CANTOPEN, and anything that is not a SQLite error
  for (const code of [5, 261, 517, 6, 262, 10, 7, 14]) expect(indexDamaged(sqlite(code)), String(code)).toBe(false);
  expect(indexDamaged(new Error("database is locked"))).toBe(false);
  expect(indexDamaged(null)).toBe(false);
});

it("waits out another connection's lock during the check and opens the same index, set aside nothing", async () => {
  const { data, path } = fresh();
  await seed(path);
  const lock = await holdLock(path, 400);
  const started = Date.now();
  const index = await openTestIndex(path);
  try {
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(index.rebuilt).toBe(false);
    expect(finds(index, MARKER)).toEqual(["kept"]);
    expect(quarantines(data)).toEqual([]);
  } finally { index.close(); lock.release().catch(() => {}); }
});

it("a lock held past the wait fails the open (the helper's start is retried) and never sets the healthy index aside", async () => {
  const { data, path } = fresh();
  await seed(path);
  const lock = await holdLock(path);
  try {
    let thrown: unknown = null;
    const exited = holdDatabasesUntilExit();
    try { (await openTestIndex(path)).close(); } catch (error) { thrown = error; } finally { exited(); }
    expect(String(thrown)).toBe("Error: MEMORY_INDEX_EXIT 1");
    expect(quarantines(data)).toEqual([]);
    expect(existsSync(path)).toBe(true);
  } finally { await lock.release(); }
  const index = await openTestIndex(path);
  try { expect(index.rebuilt).toBe(false); expect(finds(index, MARKER)).toEqual(["kept"]); } finally { index.close(); }
}, 30_000);

it("a file that is not a database is set aside, rebuilt empty, and the set-aside copy and its log are preserved", async () => {
  const { data, path } = fresh();
  writeFileSync(path, Buffer.concat([Buffer.from("not a sqlite file at all "), Buffer.from(MARKER), Buffer.alloc(8192, 7)]));
  writeFileSync(`${path}-wal`, Buffer.concat([Buffer.from("stale log "), Buffer.from(MARKER)]));
  writeFileSync(`${path}-shm`, Buffer.alloc(32768, 1));
  const index = await MemoryIndex.create(path, { charge: async () => true, reset: { resetId: 1, resets: 1, kind: "open" } });
  try {
    expect(index.rebuilt).toBe(true);
    expect(finds(index, MARKER)).toEqual([]);
    // MAIN :25136(7) keeps the damaged bytes outside the rebuilt index.
    expect(quarantines(data).length).toBeGreaterThan(0);
    expect(holding(data).filter(name => !quarantines(data).includes(name))).toEqual([]);
    expect(holding(data).length).toBe(2);
  } finally { index.close(); }
});

it("an index whose pages are damaged is set aside and rebuilt, and its words survive only in the safety copy", async () => {
  const { data, path } = fresh();
  const index0 = await openTestIndex(path);
  try { await put(index0, Array.from({ length: 400 }, (_, n) => row(`r${n}`, `${MARKER} filler${n} ${"x".repeat(200)}`))); (await index0.sealAndTruncate()).truncated; } finally { index0.close(); }
  expect(existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0).toBe(false);
  const bytes = readFileSync(path), page = bytes.readUInt16BE(16) || 65536;
  // overwrite every page after the schema page with noise, keeping the header valid so the file still opens as SQLite
  for (let at = page; at < bytes.length; at++) bytes[at] = (at * 31) & 0xff;
  for (let at = page * 2; at < bytes.length; at += page * 3) bytes.write(MARKER, at + 64);
  writeFileSync(path, bytes);
  const index = await MemoryIndex.create(path, { charge: async () => true, reset: { resetId: 1, resets: 1, kind: "open" } });
  try {
    expect(index.rebuilt).toBe(true);
    // MAIN :25136(7) keeps the damaged bytes outside the rebuilt index.
    expect(quarantines(data).length).toBeGreaterThan(0);
    expect(holding(data).filter(name => !quarantines(data).includes(name))).toEqual([]);
    expect(holding(data).length).toBeGreaterThan(0);
  } finally { index.close(); }
});

it("a set-aside copy an earlier build left behind survives the next start of a healthy index", async () => {
  const { data, path } = fresh();
  await seed(path, "currentwords");
  for (const name of ["memory-index.db.corrupt-1790000000000", "memory-index.db.corrupt-1790000000000-wal", "memory-index.db.corrupt-1790000000000-shm", "memory-index.db.corrupt-1700000000001"])
    writeFileSync(join(data, name), Buffer.from(`old copy ${MARKER}`));
  const index = await openTestIndex(path);
  try {
    expect(index.rebuilt).toBe(false);
    expect(finds(index, "currentwords")).toEqual(["kept"]);
    // MAIN :25136(7) keeps the damaged bytes outside the rebuilt index.
    expect(quarantines(data).length).toBeGreaterThan(0);
    expect(holding(data).filter(name => !quarantines(data).includes(name))).toEqual([]);
    expect(holding(data).length).toBe(4);
  } finally { index.close(); }
});

it("touches nothing outside the index's directory, nothing nested, no other quarantine, no link and no look-alike name", async () => {
  const { root, data, path } = fresh();
  await seed(path, "currentwords");
  const outside = join(root, "memory-index.db.corrupt-1790000000000"), nested = join(data, "sub", "memory-index.db.corrupt-1790000000001");
  mkdirSync(join(data, "sub"));
  writeFileSync(outside, MARKER); writeFileSync(nested, MARKER);
  const kept = ["messages.db.corrupt-1790000000002", "messages.db.corrupt-1790000000002-wal", "memory-index.db.corrupt-abc", "memory-index.db.corrupt-1790000000003.bak",
    "xmemory-index.db.corrupt-1790000000004", "memory-index.db.corrupt-", "coordination-roots.json.invalid-1790000000005"];
  for (const name of kept) writeFileSync(join(data, name), MARKER);
  mkdirSync(join(data, "memory-index.db.corrupt-1790000000006"));
  writeFileSync(join(data, "memory-index.db.corrupt-1790000000006", "inside"), MARKER);
  let linked = false;
  try { symlinkSync(outside, join(data, "memory-index.db.corrupt-1790000000007")); linked = true; } catch { /* no symlink permission (Windows) */ }
  const index = await openTestIndex(path);
  try {
    expect(index.rebuilt).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe(MARKER);
    expect(readFileSync(nested, "utf8")).toBe(MARKER);
    for (const name of kept) expect(existsSync(join(data, name)), name).toBe(true);
    expect(readFileSync(join(data, "memory-index.db.corrupt-1790000000006", "inside"), "utf8")).toBe(MARKER);
    if (linked) expect(readdirSync(data)).toContain("memory-index.db.corrupt-1790000000007");
  } finally { index.close(); }
  // the sweep reads only the directory it is given an index path in, by that index's own file name
  expect(indexQuarantines(join(data, "other.db"))).toEqual([]);
  expect(existsSync(outside)).toBe(true);
});

it("a set-aside copy is reported on both a read-only and a writable directory", () => {
  const { data, path } = fresh();
  writeFileSync(join(data, "memory-index.db.corrupt-1790000000000"), MARKER);
  chmodSync(data, 0o555);
  let first: ReturnType<typeof indexQuarantines>;
  try { first = indexQuarantines(path); } finally { chmodSync(data, 0o755); }
  expect(first).toEqual(["memory-index.db.corrupt-1790000000000"]);
  expect(indexQuarantines(path)).toEqual(first);
  expect(quarantines(data)).toEqual(first);
  expect(() => indexQuarantines(join(data, "missing", "memory-index.db"))).toThrow(/ENOENT/);
});

it.each(["off", "capture"] as const)("with memory %s and nothing owed (no helper starts), the controller preserves an old set-aside copy at start", async mode => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode(mode);
  const names = ["memory-index.db.corrupt-1790000000000", "memory-index.db.corrupt-1790000000000-wal", "memory-index.db.corrupt-1790000000000-shm"];
  for (const name of names) writeFileSync(join(DATA_DIR, name), MARKER);
  writeFileSync(join(DATA_DIR, "messages.db.corrupt-1790000000001"), MARKER);
  const controller = new MemoryWorkerController({ modelDirectory: join(DATA_DIR, "no-model") });
  try {
    controller.start();
    expect(quarantines(DATA_DIR).sort(), mode).toEqual([...names, "messages.db.corrupt-1790000000001"].sort());
    expect((controller as unknown as { child: unknown }).child).toBeNull();
  } finally { controller.stop().catch(() => {}); closeMemoryIndexReader(); closeDatabase(); }
}, 30_000);

/** A real write-ahead log holding MARKER: copied from a live index while its writes are still in the log (not yet checkpointed). */
async function realWal(): Promise<Buffer> {
  const { path } = fresh();
  const index = await openTestIndex(path);
  try {
    await put(index, [row("kept", MARKER)]);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    return readFileSync(`${path}-wal`);
  } finally { index.close(); }
}
const unsafe = async (make: () => unknown) => { try { await make(); } catch (error) { return String((error as Error).message); } return "no error"; };

it("a log-file rename that fails moves the whole set back (a real WAL stays with its index file) and throws", async () => {
  const { data, path } = fresh();
  await seed(path, "currentwords");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.exec(`CREATE TABLE walrow(text TEXT); INSERT INTO walrow VALUES('${MARKER}')`);
  const live = join(data, "live-copy");
  mkdirSync(live);
  copyFileSync(path, join(live, "memory-index.db")); copyFileSync(`${path}-wal`, join(live, "memory-index.db-wal"));
  db.close();
  const copy = join(live, "memory-index.db"), wal = readFileSync(`${copy}-wal`);
  expect(wal.length).toBeGreaterThan(0);
  mkdirSync(`${copy}.corrupt-123-wal`); // the log's set-aside name is taken: its rename fails after the index file's succeeded
  expect(() => quarantineIndex(copy, 123)).toThrow();
  expect(existsSync(copy)).toBe(true);
  expect(readFileSync(`${copy}-wal`).equals(wal)).toBe(true);
  expect(existsSync(`${copy}.corrupt-123`)).toBe(false);
  // the set is whole again: the index opens with the row its log held
  const index = await openTestIndex(copy);
  try { expect(index.rebuilt).toBe(false); expect(finds(index, "currentwords")).toEqual(["kept"]); } finally { index.close(); }
  const check = new DatabaseSync(copy);
  try { expect(check.prepare("SELECT text FROM walrow").get()?.text).toBe(MARKER); } finally { check.close(); }
});

it("with no index file, a real WAL left at the live name is removed before the fresh index opens, so none of its words come back", async () => {
  const { data, path } = fresh();
  writeFileSync(`${path}-wal`, await realWal());
  writeFileSync(`${path}-shm`, Buffer.alloc(32768, 0));
  const index = await openTestIndex(path);
  try {
    expect(index.rebuilt).toBe(true);
    expect(finds(index, MARKER)).toEqual([]);
    expect(holding(data)).toEqual([]);
  } finally { index.close(); }
});

it("with no index file, a log that cannot be removed fails the start and no fresh index is opened beside it", async () => {
  const { data, path } = fresh();
  writeFileSync(`${path}-wal`, await realWal());
  chmodSync(data, 0o555);
  let message: string;
  try { message = await unsafe(async () => (await openTestIndex(path)).close()); } finally { chmodSync(data, 0o755); }
  // root (or Windows) can unlink in a read-only directory: then the log is removed and the fresh index opens
  if (message === "no error") { expect(holding(data)).toEqual([]); return; }
  expect(existsSync(path)).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it("a log file that is a link is refused (UNSAFE_MEMORY_INDEX), with or without the index file, and its target is untouched", async () => {
  const { root, path } = fresh();
  const target = join(root, "elsewhere");
  writeFileSync(target, MARKER);
  try { symlinkSync(target, `${path}-wal`); } catch { return; /* no symlink permission (Windows) */ }
  expect(await unsafe(async () => (await openTestIndex(path)).close())).toBe("MEMORY_INDEX_EXIT 1");
  expect(existsSync(path)).toBe(false);
  unlinkSync(`${path}-wal`);
  await seed(path, "currentwords");
  // The closed checked-writer fixture may retain an empty SHM; replace only this fixture artifact.
  if (existsSync(`${path}-shm`)) unlinkSync(`${path}-shm`);
  symlinkSync(target, `${path}-shm`);
  expect(await unsafe(async () => (await openTestIndex(path)).close())).toBe("MEMORY_INDEX_EXIT 1");
  expect(readlinkSync(`${path}-shm`)).toBe(target);
  expect(readFileSync(target, "utf8")).toBe(MARKER);
  // setting a damaged index aside refuses a linked log too, and leaves the index file where it was
  expect(await unsafe(() => quarantineIndex(path, 456))).toBe("UNSAFE_MEMORY_INDEX");
  expect(existsSync(path)).toBe(true);
  expect(existsSync(`${path}.corrupt-456`)).toBe(false);
});

it.skipIf(process.platform !== "linux")("a start that throws after the open leaves no connection on the file", async () => {
  const { path } = fresh();
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE index_meta(x)"); // passes the check; the first read of index_meta then fails
  db.close();
  // I3 deliberately leaves SQLite handles open on failure. Exercise the real process
  // exit instead of replacing it with an exception in the long-lived test process.
  const source = `import { MemoryIndex } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    console.log("MEMW_OPEN_STARTED");
    await MemoryIndex.create(process.argv[1], { charge: async () => true }); process.exit(99);`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", source, path], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; child.stdout.on("data", chunk => { stdout += String(chunk); });
  let stderr = ""; child.stderr.on("data", chunk => { stderr += String(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  expect(stdout.trim(), stderr).toBe("MEMW_OPEN_STARTED");
  expect(code, stderr).toBe(1);
  const open = () => readdirSync("/proc/self/fd").filter(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(path); } catch { return false; } });
  expect(open()).toEqual([]);
  const retry = new DatabaseSync(path);
  try { retry.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; SELECT * FROM index_meta; ROLLBACK"); }
  finally { retry.close(); }
}, 30_000);

it("past the check the handle waits for no lock (busy_timeout 0)", async () => {
  const { path } = fresh();
  const index = await openTestIndex(path);
  try { expect(Object.values((index as unknown as { db: DatabaseSync }).db.prepare("PRAGMA busy_timeout").get() ?? {})).toEqual([0]); } finally { index.close(); }
});

/** An index whose last writes (MARKER among them) are still only in its real log, with a -shm beside it. */
async function indexWithLiveWal(): Promise<{ data: string; copy: string }> {
  const { data, path } = fresh();
  await seed(path, "currentwords");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.exec(`CREATE TABLE walrow(text TEXT); INSERT INTO walrow VALUES('${MARKER}')`);
  const live = join(data, "live");
  mkdirSync(live);
  const copy = join(live, "memory-index.db");
  copyFileSync(path, copy); copyFileSync(`${path}-wal`, `${copy}-wal`);
  db.close();
  writeFileSync(`${copy}-shm`, Buffer.alloc(32768, 0));
  return { data: live, copy };
}

it("when a log cannot be put back after a failed set-aside, the index file stays aside and the next start rebuilds without the old words", async () => {
  const { data, copy } = await indexWithLiveWal();
  expect(readFileSync(`${copy}-wal`).includes(Buffer.from(MARKER))).toBe(true);
  // forward: the index file and its -wal move, the -shm fails; back: the -wal fails
  const rename = (from: string, to: string) => {
    if (from === `${copy}-shm` || from === `${copy}.corrupt-789-wal`) throw Object.assign(new Error("EBUSY: held open"), { code: "EBUSY" });
    renameSync(from, to);
  };
  expect(() => quarantineIndex(copy, 789, rename)).toThrow("EBUSY");
  expect(existsSync(copy)).toBe(false);               // not restored without its log
  expect(existsSync(`${copy}.corrupt-789`)).toBe(true);
  const index = await openTestIndex(copy);
  try {
    expect(index.rebuilt).toBe(true);
    expect(finds(index, "currentwords")).toEqual([]);
    expect(holding(data).filter(name => !quarantines(data).includes(name))).toEqual([]);
    expect(quarantines(data)).toContain("memory-index.db.corrupt-789");
  } finally { index.close(); }
});

it("with no index file, a log whose removal fails stops the start before any open (directory writable)", async () => {
  const { path } = fresh();
  writeFileSync(`${path}-wal`, await realWal());
  const refuse = () => { throw Object.assign(new Error("EBUSY: held open"), { code: "EBUSY" }); };
  expect(() => prepareIndexOpen(path, refuse)).toThrow("EBUSY");
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(existsSync(path)).toBe(false);
  // ENOENT (removed by someone else meanwhile) is not a failure
  expect(() => prepareIndexOpen(path, () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); })).not.toThrow();
});

it("an index path that is a link, dangling or not, is refused before the open and nothing is created at its target", async () => {
  const { root, path } = fresh();
  const target = join(root, "outside.db");
  try { symlinkSync(target, path); } catch { return; /* no symlink permission (Windows) */ }
  expect(await unsafe(async () => (await openTestIndex(path)).close())).toBe("MEMORY_INDEX_EXIT 1");
  expect(existsSync(target)).toBe(false);
  expect(indexFilesRegular(path)).toBe(false);
});

it("read-only connections refuse a linked log too: the controller's start-up read leaves the link's target untouched", async () => {
  closeMemoryIndexReader(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  const path = join(DATA_DIR, "memory-index.db");
  await seed(path);
  expect(indexFilesRegular(path)).toBe(true);
  const target = join(fresh().root, "outside-shm");
  writeFileSync(target, Buffer.alloc(64, 9));
  try {
    try { symlinkSync(target, `${path}-shm`); } catch { return; /* no symlink permission (Windows) */ }
    expect(indexFilesRegular(path)).toBe(false);
    expect(indexScrubOwed()).toBeNull(); // unknown: the helper starts, and its constructor refuses the link
    expect(readFileSync(target).equals(Buffer.alloc(64, 9))).toBe(true);
  } finally { closeMemoryIndexReader(); }
});

it("a set-aside copy that cannot be looked at now is reported as left, not taken as gone, and kept once it can be", () => {
  const { data, path } = fresh();
  writeFileSync(join(data, "memory-index.db.corrupt-1790000000000"), MARKER);
  chmodSync(data, 0o444); // the names can be listed but not looked at (no search permission)
  let first: ReturnType<typeof indexQuarantines>;
  try { first = indexQuarantines(path); } finally { chmodSync(data, 0o755); }
  expect(first).toEqual(["memory-index.db.corrupt-1790000000000"]);
  expect(indexQuarantines(path)).toEqual(first);
  expect(quarantines(data)).toEqual(first);
});
